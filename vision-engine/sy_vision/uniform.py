"""Staff Uniform, Logo and Customer Classification Engines (local, no external AI).

Per tracked person, while they are on the threshold / inside, up to `max_samples` crops are taken and
combined (multi-frame voting). Signals:
  1. Colour: share of BLACK pixels on the upper body and on the legs; share of MAROON on the upper body.
     Thresholds are configurable per store (lighting differs) and are relative to the frame's brightness.
  2. Logo / rotated "7": ORB feature matching against the reference logo images uploaded in Care
     (only meaningful on high-resolution evidence frames; at sub-stream resolution it rarely fires).
  3. Learned model: a small classifier trained ONLY on photos a manager has verified (train.py), using
     colour-histogram features of upper body + legs. It is versioned; a new version is used only after it
     beats the current one on held-out test photos.
Decision (never forced):
  * Maroon upper body + (logo OR learned model agrees)                → store_manager
  * Black upper body + black legs + (logo OR learned model agrees)    → staff
  * Uniform colours alone, no second indicator                        → unclassified (flag: possible_staff)
  * Night / infra-red (no colour in the picture)                      → unclassified (flag: no_colour)
  * Clearly non-uniform colours                                       → customer (adult / child / unknown age)
  Gender is NOT guessed from appearance: staff are reported as "staff" (gender: unknown).
  Child: box height well below the learned adult height at that floor position (HeightModel), otherwise
  age is "unknown". These are footfall categories, never an individual's identity.
"""
from __future__ import annotations

import json
import os
from collections import defaultdict

import cv2
import numpy as np

UNIFORM_DEFAULTS = {
    "black_v_max": 70,  # HSV value at or below = black (scaled by frame brightness)
    "black_s_max": 110,
    "maroon_h": [[0, 8], [160, 180]],
    "maroon_s_min": 70,
    "maroon_v": [35, 170],
    "torso_black_min": 0.55,
    "legs_black_min": 0.45,
    "torso_maroon_min": 0.40,
    "customer_max_uniform": 0.25,  # below this share of uniform colour = clearly not a uniform
    "max_samples": 12,
    "child_ratio": 0.70,
}


def body_parts(frame: np.ndarray, box: np.ndarray):
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = [int(round(v)) for v in box]
    x1, y1, x2, y2 = max(0, x1), max(0, y1), min(w, x2), min(h, y2)
    bh, bw = y2 - y1, x2 - x1
    if bh < 24 or bw < 8:
        return None, None
    cx1, cx2 = x1 + int(bw * 0.22), x2 - int(bw * 0.22)
    torso = frame[y1 + int(bh * 0.18) : y1 + int(bh * 0.48), cx1:cx2]
    legs = frame[y1 + int(bh * 0.58) : y1 + int(bh * 0.90), cx1:cx2]
    return torso, legs


def is_colourless(frame: np.ndarray) -> bool:
    small = cv2.resize(frame, (64, 36))
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    return float(hsv[..., 1].mean()) < 12  # IR night mode: grey picture


def colour_fracs(img: np.ndarray, cfg: dict, frame_v: float) -> dict:
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    H, S, V = hsv[..., 0].astype(int), hsv[..., 1].astype(int), hsv[..., 2].astype(int)
    # Brighter scenes need a higher "black" cut-off and darker scenes a lower one.
    vmax = cfg["black_v_max"] * float(np.clip(frame_v / 110.0, 0.7, 1.5))
    black = (V <= vmax) & (S <= cfg["black_s_max"])
    hm = np.zeros_like(black)
    for lo, hi in cfg["maroon_h"]:
        hm |= (H >= lo) & (H <= hi)
    maroon = hm & (S >= cfg["maroon_s_min"]) & (V >= cfg["maroon_v"][0]) & (V <= cfg["maroon_v"][1])
    n = max(1, black.size)
    return {"black": float(black.sum()) / n, "maroon": float(maroon.sum()) / n}


def features(torso: np.ndarray, legs: np.ndarray) -> np.ndarray:
    """Colour-histogram feature vector (HS histograms of upper body and legs + V stats). 72 values."""
    out = []
    for part in (torso, legs):
        hsv = cv2.cvtColor(part, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1], None, [8, 4], [0, 180, 0, 256]).flatten()
        hist /= hist.sum() + 1e-9
        v = hsv[..., 2].astype(np.float32) / 255.0
        out.extend(hist.tolist() + [float(v.mean()), float(v.std()), float((v < 0.27).mean()), float((v > 0.8).mean())])
    return np.array(out, dtype=np.float32)


class LogoMatcher:
    def __init__(self, ref_dir: str | None):
        self.orb = cv2.ORB_create(nfeatures=600)
        self.bf = cv2.BFMatcher(cv2.NORM_HAMMING)
        self.refs = []
        if ref_dir and os.path.isdir(ref_dir):
            for f in sorted(os.listdir(ref_dir)):
                img = cv2.imread(os.path.join(ref_dir, f), cv2.IMREAD_GRAYSCALE)
                if img is None:
                    continue
                kp, des = self.orb.detectAndCompute(img, None)
                if des is not None and len(kp) >= 15:
                    self.refs.append((f, kp, des))

    def match(self, crop_bgr: np.ndarray) -> float:
        """0..1 — how strongly any reference logo / '7' appears in the crop (RANSAC-verified)."""
        if not self.refs or crop_bgr is None or crop_bgr.size == 0 or min(crop_bgr.shape[:2]) < 40:
            return 0.0
        g = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        kp, des = self.orb.detectAndCompute(g, None)
        if des is None or len(kp) < 10:
            return 0.0
        best = 0.0
        for _, rkp, rdes in self.refs:
            pairs = self.bf.knnMatch(rdes, des, k=2)
            good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
            if len(good) < 10:
                continue
            src = np.float32([rkp[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
            dst = np.float32([kp[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
            _, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
            inl = int(mask.sum()) if mask is not None else 0
            best = max(best, min(1.0, inl / 25.0))
        return best


class LearnedModel:
    """Multinomial logistic regression on features() — trained by train.py on verified photos only."""

    def __init__(self, path: str | None):
        self.version = None
        self.W = None
        if path and os.path.exists(path):
            d = json.load(open(path))
            self.version = d["version"]
            self.labels = d["labels"]
            self.W = np.array(d["W"], dtype=np.float32)
            self.b = np.array(d["b"], dtype=np.float32)
            self.mu = np.array(d["mu"], dtype=np.float32)
            self.sd = np.array(d["sd"], dtype=np.float32)

    def predict(self, f: np.ndarray) -> dict[str, float]:
        if self.W is None:
            return {}
        z = ((f - self.mu) / self.sd) @ self.W + self.b
        z = np.exp(z - z.max())
        p = z / z.sum()
        return {lab: float(v) for lab, v in zip(self.labels, p)}


class HeightModel:
    """Learns how tall an adult looks at each floor position (perspective), from tracked people."""

    def __init__(self):
        self.samples: list[tuple[float, float]] = []
        self.fit = None

    def add(self, foot_y: float, h: float):
        self.samples.append((foot_y, h))
        if len(self.samples) > 4000:
            self.samples = self.samples[-3000:]
        if len(self.samples) >= 200 and len(self.samples) % 50 == 0:
            ys = np.array(self.samples)
            # robust: 70th percentile height per band (adults dominate), then a straight line
            bands = defaultdict(list)
            for y, hh in ys:
                bands[int(y // 40)].append(hh)
            pts = [(k * 40 + 20, float(np.percentile(v, 70))) for k, v in bands.items() if len(v) >= 15]
            if len(pts) >= 2:
                a, b = np.polyfit([p[0] for p in pts], [p[1] for p in pts], 1)
                self.fit = (float(a), float(b))

    def expected(self, foot_y: float) -> float | None:
        if not self.fit:
            return None
        return self.fit[0] * foot_y + self.fit[1]


class Classifier:
    def __init__(self, cfg: dict | None = None, logo_dir: str | None = None, model_path: str | None = None):
        self.cfg = {**UNIFORM_DEFAULTS, **(cfg or {})}
        self.logo = LogoMatcher(logo_dir)
        self.model = LearnedModel(model_path)
        self.heights = HeightModel()

    def observe(self, t, frame: np.ndarray, hires: np.ndarray | None = None, hires_box: np.ndarray | None = None):
        m = t.meta.setdefault("cls", {"n": 0, "black_t": [], "black_l": [], "maroon_t": [], "feat": [], "logo": 0.0, "grey": 0, "h": []})
        m["n"] += 1
        if len(m["black_t"]) >= self.cfg["max_samples"] or m["n"] % 2:
            return
        torso, legs = body_parts(frame, t.box)
        if torso is None or torso.size == 0 or legs.size == 0:
            return
        if is_colourless(frame):
            m["grey"] += 1
        fv = float(cv2.cvtColor(cv2.resize(frame, (64, 36)), cv2.COLOR_BGR2HSV)[..., 2].mean())
        ct, cl = colour_fracs(torso, self.cfg, fv), colour_fracs(legs, self.cfg, fv)
        m["black_t"].append(ct["black"])
        m["black_l"].append(cl["black"])
        m["maroon_t"].append(ct["maroon"])
        m["feat"].append(features(torso, legs))
        foot_y, hh = float(t.box[3]), float(t.box[3] - t.box[1])
        m["h"].append((foot_y, hh))
        self.heights.add(foot_y, hh)
        src, box = (hires, hires_box) if hires is not None else (frame, t.box)
        x1, y1, x2, y2 = [int(round(v)) for v in box]
        crop = src[max(0, y1) : max(0, y2), max(0, x1) : max(0, x2)]
        m["logo"] = max(m["logo"], self.logo.match(crop))

    def result(self, t) -> dict:
        m = t.meta.get("cls")
        if not m or not m["black_t"]:
            return {"category": "unclassified", "confidence": 0.0, "flags": ["not_enough_view"]}
        bt, bl, mt = (float(np.median(m[k])) for k in ("black_t", "black_l", "maroon_t"))
        flags: list[str] = []
        grey = m["grey"] >= max(1, len(m["black_t"]) // 2)
        learned = self.model.predict(np.mean(m["feat"], axis=0)) if m["feat"] else {}
        top = max(learned.items(), key=lambda kv: kv[1]) if learned else (None, 0.0)
        logo = m["logo"] >= 0.5
        signals = {"torso_black": round(bt, 2), "legs_black": round(bl, 2), "torso_maroon": round(mt, 2), "logo": round(m["logo"], 2),
                   "model": self.model.version, "model_top": top[0], "model_p": round(top[1], 2), "samples": len(m["black_t"])}
        # age group from height
        age = "unknown"
        hs = [hh / e for (y, hh) in m["h"] if (e := self.heights.expected(y))]
        if hs:
            r = float(np.median(hs))
            age = "child" if r < self.cfg["child_ratio"] else "adult" if r > 0.85 else "unknown"
        if grey:
            # Black vs maroon cannot be told apart in an infra-red picture.
            flags.append("no_colour")
            if bt >= self.cfg["torso_black_min"] and (logo or (top[0] in ("staff", "store_manager") and top[1] >= 0.8)):
                return {"category": "staff_unknown_role", "confidence": round(max(m["logo"], top[1]) * 0.8, 2), "age": age, "flags": flags, "signals": signals}
            return {"category": "unclassified", "confidence": 0.0, "age": age, "flags": flags, "signals": signals}
        model_says = lambda lab: top[0] == lab and top[1] >= 0.75  # noqa: E731
        if mt >= self.cfg["torso_maroon_min"]:
            if logo or model_says("store_manager"):
                return {"category": "store_manager", "confidence": round(0.6 + 0.4 * max(m["logo"], top[1]), 2), "age": "adult", "flags": flags, "signals": signals}
            flags.append("possible_manager")
            return {"category": "unclassified", "confidence": round(mt, 2), "age": age, "flags": flags, "signals": signals}
        if bt >= self.cfg["torso_black_min"]:
            if logo or model_says("staff"):
                return {"category": "staff", "gender": "unknown", "confidence": round(0.6 + 0.4 * max(m["logo"], top[1]), 2), "age": "adult", "flags": flags, "signals": signals}
            if model_says("customer"):
                flags.append("black_clothes_customer")
                return {"category": "customer", "confidence": round(top[1], 2), "age": age, "flags": flags, "signals": signals}
            flags.append("possible_staff")
            return {"category": "unclassified", "confidence": round(bt, 2), "age": age, "flags": flags, "signals": signals}
        if bt <= self.cfg["customer_max_uniform"] and mt <= self.cfg["customer_max_uniform"]:
            return {"category": "customer", "confidence": round(1 - max(bt, mt), 2), "age": age, "flags": flags, "signals": signals}
        flags.append("partly_dark_clothes")
        cat = "customer" if model_says("customer") else "unclassified"
        return {"category": cat, "confidence": round(top[1], 2) if cat == "customer" else 0.4, "age": age, "flags": flags, "signals": signals}
