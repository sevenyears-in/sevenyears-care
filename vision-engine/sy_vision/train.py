"""Local Learning and Calibration Engine — controlled retraining from VERIFIED corrections only.

  python -m sy_vision.train --settings settings.json [--deploy]

1. Downloads the photos a manager has verified in Care (labels: staff, store_manager, customer,
   mannequin / non_human are excluded from this model — they are handled by tracking).
2. Builds the feature set (colour histograms of upper body + legs, uniform.features).
3. Quality checks: at least 15 verified photos per label, no unlabelled / unverified items.
4. Splits into training / validation / test BY DAY AND CAMERA (a group), so near-identical frames of the
   same moment can never be in both training and test.
5. Trains a small logistic-regression model (numpy, no paid service, no GPU).
6. Evaluates on the held-out test group and compares with the deployed model on the same photos.
7. Only with --deploy, and only if it is at least as good, uploads it to Care as the new version.
   The previous version stays in Care for rollback (Settings → Cameras → Model versions).
Predictions are never used as labels; nothing is learned from unverified data.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from collections import Counter

import cv2
import numpy as np

from .care import CareClient
from .uniform import LearnedModel, body_parts, features

LABELS = ["staff", "store_manager", "customer"]


def softmax(z):
    z = z - z.max(1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(1, keepdims=True)


def fit(X, y, k, l2=1e-2, lr=0.3, iters=800):
    mu, sd = X.mean(0), X.std(0) + 1e-6
    Xn = (X - mu) / sd
    W = np.zeros((X.shape[1], k), np.float32)
    b = np.zeros(k, np.float32)
    Y = np.eye(k)[y]
    w = 1.0 / np.bincount(y, minlength=k)[y]  # balance classes
    w = w / w.mean()
    for _ in range(iters):
        P = softmax(Xn @ W + b)
        G = (P - Y) * w[:, None]
        W -= lr * (Xn.T @ G / len(X) + l2 * W)
        b -= lr * G.mean(0)
    return W, b, mu, sd


def evaluate(pred_fn, X, y):
    if not len(X):
        return None
    p = np.array([pred_fn(x) for x in X])
    acc = float((p == y).mean())
    per = {LABELS[k]: round(float((p[y == k] == k).mean()), 3) for k in range(len(LABELS)) if (y == k).any()}
    return {"accuracy": round(acc, 3), "per_label": per, "n": int(len(X))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--settings", default="settings.json")
    ap.add_argument("--deploy", action="store_true")
    a = ap.parse_args()
    st = json.load(open(a.settings))
    care = CareClient(st["care_url"], st["engine_key"], timeout=60)
    data = care.get_json("/api/vision/training")
    rows = []
    for ex in data.get("examples", []):
        if ex.get("label") not in LABELS or not ex.get("verified"):
            continue
        try:
            img = cv2.imdecode(np.frombuffer(care.download(ex["url"]), np.uint8), cv2.IMREAD_COLOR)
        except Exception:
            continue
        box = np.array(ex["box"], np.float32) if ex.get("box") else np.array([0, 0, img.shape[1], img.shape[0]], np.float32)
        t, l = body_parts(img, box)
        if t is None or not t.size or not l.size:
            continue
        rows.append((features(t, l), LABELS.index(ex["label"]), f'{ex.get("camera_id")}|{str(ex.get("event_at", ""))[:10]}'))
    cnt = Counter(LABELS[r[1]] for r in rows)
    print("verified examples:", dict(cnt))
    short = [lab for lab in LABELS if cnt[lab] < 15]
    if short:
        raise SystemExit(f"Not enough verified photos for: {', '.join(short)} (need 15 each). Nothing changed.")
    groups = sorted({r[2] for r in rows})
    rng = np.random.default_rng(7)
    rng.shuffle(groups)
    n = len(groups)
    test_g = set(groups[: max(1, n // 5)])
    val_g = set(groups[max(1, n // 5) : max(2, 2 * n // 5)])
    pick = lambda gs: (np.array([r[0] for r in rows if r[2] in gs]), np.array([r[1] for r in rows if r[2] in gs]))  # noqa: E731
    Xtr, ytr = pick(set(groups) - test_g - val_g)
    Xva, yva = pick(val_g)
    Xte, yte = pick(test_g)
    best = None
    for l2 in (1e-3, 1e-2, 1e-1):
        W, b, mu, sd = fit(Xtr, ytr, len(LABELS), l2=l2)
        f = lambda x: int(np.argmax(((x - mu) / sd) @ W + b))  # noqa: E731
        v = evaluate(f, Xva, yva) or {"accuracy": 0}
        if not best or v["accuracy"] > best[0]:
            best = (v["accuracy"], W, b, mu, sd, l2)
    _, W, b, mu, sd, l2 = best
    new = lambda x: int(np.argmax(((x - mu) / sd) @ W + b))  # noqa: E731
    new_res = evaluate(new, Xte, yte)
    cur_res = None
    if data.get("current"):
        path = "/tmp/sy-current-model.json"
        json.dump(data["current"], open(path, "w"))
        cur = LearnedModel(path)
        cur_res = evaluate(lambda x: LABELS.index(max(cur.predict(x).items(), key=lambda kv: kv[1])[0]), Xte, yte)
    print("new model on held-out test:", new_res)
    print("current model on the same test:", cur_res)
    version = time.strftime("uniform-%Y%m%d-%H%M")
    model = {"version": version, "labels": LABELS, "W": W.tolist(), "b": b.tolist(), "mu": mu.tolist(), "sd": sd.tolist(),
             "l2": l2, "trained_on": int(len(Xtr)), "test": new_res, "baseline": cur_res}
    out = os.path.join(os.path.dirname(os.path.abspath(a.settings)), "state", f"{version}.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    json.dump(model, open(out, "w"))
    print("saved", out)
    if a.deploy:
        if cur_res and new_res["accuracy"] < cur_res["accuracy"]:
            raise SystemExit("The new model is worse than the deployed one on the test photos — NOT deployed.")
        ok, err = care.post("/api/vision/model", {"model": model})
        print("deployed" if ok else f"deploy failed: {err}")


if __name__ == "__main__":
    main()
