"""Zones of an entrance camera, in normalised image coordinates (0..1, so they survive a change of
stream resolution). Zone A = outside the store, B = entrance threshold, C = inside the store.
A person's position is their foot point (bottom-centre of the box), i.e. where they stand."""
from __future__ import annotations

import cv2
import numpy as np


class Poly:
    def __init__(self, pts: list[list[float]] | None):
        self.norm = np.array(pts or [], dtype=np.float32).reshape(-1, 2)
        self._px: np.ndarray | None = None
        self._wh: tuple[int, int] | None = None

    def bind(self, w: int, h: int):
        if self._wh != (w, h):
            self._px = (self.norm * np.array([w, h], dtype=np.float32)).astype(np.float32).reshape(-1, 1, 2)
            self._wh = (w, h)
        return self

    def __bool__(self):
        return len(self.norm) >= 3

    def contains(self, x: float, y: float) -> bool:
        if not self or self._px is None:
            return False
        return cv2.pointPolygonTest(self._px, (float(x), float(y)), False) >= 0


class Zones:
    def __init__(self, cfg: dict):
        self.A = Poly(cfg.get("zone_outside"))
        self.B = Poly(cfg.get("zone_threshold"))
        self.C = Poly(cfg.get("zone_inside"))
        self.excl = [Poly(p) for p in cfg.get("exclusions", []) or []]
        self.valid = bool(self.A) and bool(self.C)

    def bind(self, w: int, h: int):
        for p in (self.A, self.B, self.C, *self.excl):
            p.bind(w, h)
        return self

    def zone_of(self, x: float, y: float) -> str | None:
        # Threshold first: zones may overlap slightly at their edges.
        if self.B.contains(x, y):
            return "B"
        if self.C.contains(x, y):
            return "C"
        if self.A.contains(x, y):
            return "A"
        return None

    def excluded(self, x: float, y: float) -> bool:
        return any(p.contains(x, y) for p in self.excl)
