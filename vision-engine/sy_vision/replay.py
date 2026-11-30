"""Process recorded footage: recovery of missing counts, and accuracy testing.

  python -m sy_vision.replay --video clip.mp4 --start "2026-11-28 15:30:00" --camera PERAMBRA-9 \
      [--config state/config.json] [--send --settings settings.json] [--photos out/] [--truth truth.csv]

* --start is the India time of the first frame of the clip (shown on the recording). Every event gets
  the time it happened in the footage — never the time it was processed — so late processing can
  never move an event to another day.
* Without --send nothing is sent (dry run): events are printed and photos saved for checking.
* With --send, events go through the same outbox as live events, marked source = "recovery". Event ids
  are derived from the clip, so processing the same clip twice never duplicates a count.
* --truth: a CSV of manually verified crossings (time,kind[,category]) → accuracy report.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import os
import sys
import time

import cv2

from .detector import PersonDetector
from .logic import CameraLogic
from .uniform import Classifier

IST = dt.timezone(dt.timedelta(hours=5, minutes=30))


def parse_ist(s: str) -> float:
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=IST).timestamp()


def fmt(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts, IST).strftime("%Y-%m-%d %H:%M:%S")


def run(video: str, start: float, cam: dict, det: PersonDetector, fps: float, classifier=None, photos: str | None = None, progress=True):
    cap = cv2.VideoCapture(video)
    if not cap.isOpened():
        raise SystemExit(f"Cannot open {video}")
    vfps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    step = max(1, int(round(vfps / fps)))
    logic = CameraLogic(cam, vfps / step, classifier)
    session = "replay:" + os.path.basename(video)
    events, i, t0 = [], 0, time.time()
    while True:
        ok = cap.grab()
        if not ok:
            break
        if i % step == 0:
            ok, frame = cap.retrieve()
            if not ok:
                break
            pos = cap.get(cv2.CAP_PROP_POS_MSEC)
            # Footage time: the stream's own timestamps when it has them (RTSP playback), else frame count.
            ts = start + (pos / 1000.0 if pos and pos > 0 else i / vfps)
            h, w = frame.shape[:2]
            roi = cam.get("roi")
            roi = (int(roi[0] * w), int(roi[1] * h), int(roi[2] * w), int(roi[3] * h)) if roi else None
            for ev in logic.step(frame, ts, det.detect(frame, roi), session):
                events.append(ev)
        i += 1
        if progress and i % int(vfps * 60) == 0:
            print(f"  … {i / vfps / 60:.0f} min of footage processed ({time.time() - t0:.0f}s)", file=sys.stderr)
    events += logic.finish(start + i / vfps, session)
    if photos:
        os.makedirs(photos, exist_ok=True)
        for ev in events:
            if ev.photo_jpeg:
                open(os.path.join(photos, f"{fmt(ev.event_ts).replace(':', '').replace(' ', '_')}-{ev.kind}-{ev.track_id}.jpg"), "wb").write(ev.photo_jpeg)
    return events, logic, {"frames": i, "seconds": i / vfps, "processing_s": time.time() - t0}


def accuracy(events, truth_csv: str, tol: float = 4.0) -> dict:
    truth = []
    for row in csv.DictReader(open(truth_csv)):
        truth.append({"ts": parse_ist(row["time"]), "kind": row["kind"].strip().lower()})
    out = {}
    for kind in ("entry", "exit"):
        T = sorted(t["ts"] for t in truth if t["kind"] == kind)
        P = sorted(e.event_ts for e in events if e.kind == kind)
        used, tp = set(), 0
        for p in P:
            best = min((j for j in range(len(T)) if j not in used and abs(T[j] - p) <= tol), key=lambda j: abs(T[j] - p), default=None)
            if best is not None:
                used.add(best)
                tp += 1
        out[kind] = {
            "manual": len(T),
            "engine": len(P),
            "matched": tp,
            "missed": len(T) - tp,
            "false": len(P) - tp,
            "precision": round(tp / len(P), 3) if P else None,
            "recall": round(tp / len(T), 3) if T else None,
            "count_accuracy": round(1 - abs(len(P) - len(T)) / len(T), 3) if T else None,
        }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--start", required=True, help='India time of the first frame, "YYYY-MM-DD HH:MM:SS"')
    ap.add_argument("--camera", required=True)
    ap.add_argument("--config", default="state/config.json")
    ap.add_argument("--model", default="models/yolox_s.onnx")
    ap.add_argument("--fps", type=float, default=0)
    ap.add_argument("--photos")
    ap.add_argument("--truth")
    ap.add_argument("--send", action="store_true")
    ap.add_argument("--settings", default="settings.json")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    cam = next((c for c in cfg["cameras"] if c["camera_id"] == a.camera), None)
    if not cam:
        raise SystemExit(f"camera {a.camera} not in {a.config}")
    det = PersonDetector(a.model, min_score=0.2)
    events, logic, info = run(a.video, parse_ist(a.start), cam, det, a.fps or float(cam.get("fps") or 4), Classifier(cfg.get("uniform")), a.photos)
    print(json.dumps({**info, "entries": sum(e.kind == "entry" for e in events), "exits": sum(e.kind == "exit" for e in events),
                      "static_objects_learned": len(logic.static.items)}, indent=1))
    for e in events:
        print(fmt(e.event_ts), e.kind, f"track {e.track_id}", e.classification.get("category"), ",".join(e.flags))
    if a.truth:
        print(json.dumps({"camera": a.camera, "accuracy": accuracy(events, a.truth)}, indent=1))
    if a.send:
        from .care import CareClient
        from .outbox import Outbox

        st = json.load(open(a.settings))
        ob = Outbox(os.path.join(os.path.dirname(os.path.abspath(a.settings)), st.get("state_dir", "state"), "outbox.sqlite"), CareClient(st["care_url"], st["engine_key"]))
        n = 0
        for e in events:
            e.source = "recovery"
            n += ob.add(e)
        while ob.send_once(50):
            pass
        print(f"{n} new event(s) queued; backlog now {ob.backlog()}")


if __name__ == "__main__":
    main()
