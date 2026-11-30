"""Object Tracking Engine — ByteTrack-style two-stage association (own implementation, MIT-compatible).

High-confidence detections are matched first, then low-confidence ones re-attach existing tracks
(this keeps a person tracked through brief occlusion / backlight at the door). Lost tracks are kept
for `max_lost` frames so a person hidden for a moment keeps the same temporary ID (no double count).
Tracking IDs are temporary, per camera, and never an employee identity.
"""
from __future__ import annotations

import itertools
from dataclasses import dataclass, field

import numpy as np

from .detector import Detection


def iou_matrix(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if not len(a) or not len(b):
        return np.zeros((len(a), len(b)), dtype=np.float32)
    x1 = np.maximum(a[:, None, 0], b[None, :, 0])
    y1 = np.maximum(a[:, None, 1], b[None, :, 1])
    x2 = np.minimum(a[:, None, 2], b[None, :, 2])
    y2 = np.minimum(a[:, None, 3], b[None, :, 3])
    inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
    aa = (a[:, 2] - a[:, 0]) * (a[:, 3] - a[:, 1])
    bb = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    return inter / (aa[:, None] + bb[None, :] - inter + 1e-9)


def greedy_match(cost: np.ndarray, max_cost: float):
    """Greedy assignment on a cost matrix (small matrices at a shop door: exact Hungarian not needed)."""
    pairs, used_r, used_c = [], set(), set()
    if cost.size:
        for flat in np.argsort(cost, axis=None):
            r, c = divmod(int(flat), cost.shape[1])
            if cost[r, c] > max_cost:
                break
            if r in used_r or c in used_c:
                continue
            pairs.append((r, c))
            used_r.add(r)
            used_c.add(c)
    return pairs, [r for r in range(cost.shape[0]) if r not in used_r], [c for c in range(cost.shape[1]) if c not in used_c]


_ids = itertools.count(1)


@dataclass
class Track:
    tid: int
    box: np.ndarray  # tlbr
    score: float
    first_ts: float
    last_ts: float
    vel: np.ndarray = field(default_factory=lambda: np.zeros(4, dtype=np.float32))
    hits: int = 1
    lost: int = 0
    # Filled by the logic layer
    meta: dict = field(default_factory=dict)

    @property
    def foot(self) -> tuple[float, float]:
        return (float(self.box[0] + self.box[2]) / 2.0, float(self.box[3]))

    def predict(self) -> np.ndarray:
        return self.box + self.vel


class ByteTracker:
    def __init__(self, high: float = 0.5, low: float = 0.2, match_iou: float = 0.25, max_lost: int = 25, min_hits: int = 3):
        self.high, self.low, self.match_iou, self.max_lost, self.min_hits = high, low, match_iou, max_lost, min_hits
        self.tracks: list[Track] = []
        self.removed: list[Track] = []

    def update(self, dets: list[Detection], ts: float) -> list[Track]:
        hi = [d for d in dets if d.score >= self.high]
        lo = [d for d in dets if self.low <= d.score < self.high]
        preds = np.array([t.predict() for t in self.tracks], dtype=np.float32).reshape(-1, 4)

        def assoc(track_idx: list[int], ds: list[Detection]):
            if not track_idx or not ds:
                return [], track_idx, list(range(len(ds)))
            iou = iou_matrix(preds[track_idx], np.array([d.as_tlbr() for d in ds]))
            pairs, ur, uc = greedy_match(1 - iou, 1 - self.match_iou)
            return [(track_idx[r], c) for r, c in pairs], [track_idx[r] for r in ur], uc

        all_idx = list(range(len(self.tracks)))
        m1, rest, unmatched_hi = assoc(all_idx, hi)
        m2, rest, _ = assoc(rest, lo)
        for ti, di in m1:
            self._apply(self.tracks[ti], hi[di], ts)
        for ti, di in m2:
            self._apply(self.tracks[ti], lo[di], ts)
        for ti in rest:
            t = self.tracks[ti]
            t.lost += 1
            t.box = t.predict()
            t.vel *= 0.7
        for di in unmatched_hi:
            d = hi[di]
            self.tracks.append(Track(next(_ids), d.as_tlbr(), d.score, ts, ts))
        alive, gone = [], []
        for t in self.tracks:
            (gone if t.lost > self.max_lost else alive).append(t)
        self.tracks = alive
        self.removed = gone
        return [t for t in self.tracks if t.lost == 0 and t.hits >= self.min_hits]

    @staticmethod
    def _apply(t: Track, d: Detection, ts: float):
        nb = d.as_tlbr()
        t.vel = 0.6 * t.vel + 0.4 * (nb - t.box) / max(1, t.lost + 1)
        t.box = nb
        t.score = d.score
        t.last_ts = ts
        t.hits += 1
        t.lost = 0
