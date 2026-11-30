"""Real-picture test: the Perambra entrance at night (28 Nov 2026, 23:55) with the mannequin by the door.
The detector DOES see the mannequin as a person (score ≈ 0.84) — the counting logic must still produce
no entry / exit and must learn it as a static object. Needs models/yolox_s.onnx (install.ps1)."""
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from sy_vision.detector import PersonDetector  # noqa: E402
from sy_vision.logic import CameraLogic  # noqa: E402

CAM = {
    "camera_id": "PERAMBRA-9",
    "store": "PERAMBRA",
    "zone_outside": [[0.37, 0.05], [0.72, 0.05], [0.72, 0.38], [0.37, 0.38]],
    "zone_threshold": [[0.35, 0.38], [0.72, 0.38], [0.72, 0.47], [0.35, 0.47]],
    "zone_inside": [[0.25, 0.47], [0.80, 0.47], [0.80, 0.85], [0.25, 0.85]],
}


def test_mannequin_night():
    model = os.path.join(ROOT, "models", "yolox_s.onnx")
    if not os.path.exists(model):
        print("SKIP (model not downloaded)")
        return
    img = cv2.resize(cv2.imread(os.path.join(ROOT, "tests", "perambra_night_mannequin.png")), (800, 604))
    det = PersonDetector(model, min_score=0.2)
    d0 = det.detect(img)
    assert any(d.score > 0.7 for d in d0), "expected the mannequin to be detected as a person-shape"
    logic = CameraLogic(CAM, 2.0)
    rng = np.random.default_rng(1)
    events = []
    for i in range(2 * 90):  # 90 s at 2 frames/s, with sensor noise
        f = np.clip(img.astype(np.int16) + rng.integers(-6, 7, img.shape), 0, 255).astype(np.uint8)
        events += logic.step(f, 1_796_000_000 + i / 2.0, det.detect(f))
    events += logic.finish(1_796_000_090)
    assert events == [], f"mannequin produced {len(events)} event(s)"
    assert len(logic.static.items) >= 1


if __name__ == "__main__":
    test_mannequin_night()
    print("PASS test_mannequin_night")
