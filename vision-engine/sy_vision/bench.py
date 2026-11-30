"""Measures detection speed on THIS PC with real frames from each configured camera, so production
settings (model, frames per second) are chosen from measurements, not guesses.

  .venv\\Scripts\\python -m sy_vision.bench --settings settings.json
"""
from __future__ import annotations

import argparse
import json
import os
import time

import cv2

from .detector import PersonDetector


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--settings", default="settings.json")
    ap.add_argument("--frames", type=int, default=20)
    a = ap.parse_args()
    st = json.load(open(a.settings))
    base = os.path.dirname(os.path.abspath(a.settings))
    frames = []
    for cid, c in st.get("cameras", {}).items():
        cap = cv2.VideoCapture(c["stream_url"], cv2.CAP_FFMPEG)
        ok, f = cap.read()
        print(f"{cid}: {'connected, ' + str(f.shape[1]) + 'x' + str(f.shape[0]) if ok else 'NOT reachable'}")
        if ok:
            frames.append(f)
        cap.release()
    if not frames:
        raise SystemExit("No camera reachable — check the stream_url addresses / passwords / port forwarding.")
    for model in ("models/yolox_tiny.onnx", "models/yolox_s.onnx"):
        p = os.path.join(base, model)
        if not os.path.exists(p):
            continue
        d = PersonDetector(p, min_score=0.25)
        d.detect(frames[0])
        t = time.time()
        n = 0
        for i in range(a.frames):
            d.detect(frames[i % len(frames)])
            n += 1
        ms = (time.time() - t) / n * 1000
        cams = len(st.get("cameras", {}))
        print(f"{model}: {ms:.0f} ms per frame → about {1000 / ms:.1f} frames/s in total; "
              f"with {cams} camera(s) up to {1000 / ms / max(1, cams):.1f} frames/s each (motion gating saves more when the door is quiet)")


if __name__ == "__main__":
    main()
