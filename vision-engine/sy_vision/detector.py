"""Human Detection Engine — YOLOX (Apache-2.0) person detector on ONNX Runtime (MIT), CPU.

Model weights: Megvii YOLOX official release (Apache-2.0, commercial use permitted).
Only COCO class 0 ("person") is kept. A COCO person detector will ALSO fire on mannequins and
posters — that is expected; mannequins are removed later by tracking, stationary-object memory,
zone sequencing and exclusion zones (see logic.py), never by this module alone.
"""
from __future__ import annotations

import os
import threading
from dataclasses import dataclass

import cv2
import numpy as np
import onnxruntime as ort


@dataclass
class Detection:
    x1: float
    y1: float
    x2: float
    y2: float
    score: float

    @property
    def foot(self) -> tuple[float, float]:
        """Bottom-centre of the box: where the person stands on the floor (used for zones)."""
        return ((self.x1 + self.x2) / 2.0, self.y2)

    @property
    def h(self) -> float:
        return self.y2 - self.y1

    @property
    def w(self) -> float:
        return self.x2 - self.x1

    def as_tlbr(self) -> np.ndarray:
        return np.array([self.x1, self.y1, self.x2, self.y2], dtype=np.float32)


def _nms(boxes: np.ndarray, scores: np.ndarray, thr: float) -> list[int]:
    order = scores.argsort()[::-1]
    keep: list[int] = []
    areas = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
    while order.size:
        i = int(order[0])
        keep.append(i)
        xx1 = np.maximum(boxes[i, 0], boxes[order[1:], 0])
        yy1 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx2 = np.minimum(boxes[i, 2], boxes[order[1:], 2])
        yy2 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        inter = np.maximum(0, xx2 - xx1) * np.maximum(0, yy2 - yy1)
        iou = inter / (areas[i] + areas[order[1:]] - inter + 1e-9)
        order = order[1:][iou <= thr]
    return keep


class PersonDetector:
    """Thread-safe (one shared session, guarded) YOLOX person detector."""

    def __init__(self, model_path: str, threads: int = 0, min_score: float = 0.30):
        so = ort.SessionOptions()
        if threads:
            so.intra_op_num_threads = threads
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers = ["CPUExecutionProvider"]
        # OpenVINO execution provider is used automatically when installed (Intel CPUs, faster).
        if "OpenVINOExecutionProvider" in ort.get_available_providers() and os.environ.get("SYV_OPENVINO", "1") == "1":
            providers = ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
        self.sess = ort.InferenceSession(model_path, so, providers=providers)
        inp = self.sess.get_inputs()[0]
        self.input_name = inp.name
        self.size = int(inp.shape[2])
        self.min_score = min_score
        self._lock = threading.Lock()
        self._grids, self._strides = self._make_grids(self.size)

    @staticmethod
    def _make_grids(size: int):
        grids, strides = [], []
        for s in (8, 16, 32):
            n = size // s
            xv, yv = np.meshgrid(np.arange(n), np.arange(n))
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((n * n, 1), s))
        return np.concatenate(grids, 0).astype(np.float32), np.concatenate(strides, 0).astype(np.float32)

    def _preprocess(self, img: np.ndarray):
        h, w = img.shape[:2]
        r = min(self.size / h, self.size / w)
        resized = cv2.resize(img, (int(w * r), int(h * r)), interpolation=cv2.INTER_LINEAR)
        pad = np.full((self.size, self.size, 3), 114, dtype=np.uint8)
        pad[: resized.shape[0], : resized.shape[1]] = resized
        blob = pad.transpose(2, 0, 1)[None].astype(np.float32)
        return blob, r

    def detect(self, img_bgr: np.ndarray, roi: tuple[int, int, int, int] | None = None, nms_thr: float = 0.45) -> list[Detection]:
        """Detect people. `roi` = (x1, y1, x2, y2) crop (entrance region) to save CPU; boxes are
        returned in full-frame coordinates."""
        ox = oy = 0
        if roi:
            x1, y1, x2, y2 = roi
            img_bgr = img_bgr[y1:y2, x1:x2]
            ox, oy = x1, y1
        blob, r = self._preprocess(img_bgr)
        with self._lock:
            out = self.sess.run(None, {self.input_name: blob})[0][0]
        out[:, :2] = (out[:, :2] + self._grids) * self._strides
        out[:, 2:4] = np.exp(out[:, 2:4]) * self._strides
        scores = out[:, 4] * out[:, 5]  # objectness × person class
        m = scores >= self.min_score
        if not m.any():
            return []
        b = out[m, :4]
        s = scores[m]
        boxes = np.empty_like(b)
        boxes[:, 0] = (b[:, 0] - b[:, 2] / 2) / r + ox
        boxes[:, 1] = (b[:, 1] - b[:, 3] / 2) / r + oy
        boxes[:, 2] = (b[:, 0] + b[:, 2] / 2) / r + ox
        boxes[:, 3] = (b[:, 1] + b[:, 3] / 2) / r + oy
        keep = _nms(boxes, s, nms_thr)
        return [Detection(*map(float, boxes[i]), float(s[i])) for i in keep]
