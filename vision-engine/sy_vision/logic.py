"""Directional entry / exit counting, mannequin & stationary-object exclusion, evidence-frame selection.

Rules (per camera):
  * Entry  = a tracked person goes Outside (A) → Threshold (B) → Inside (C), and is seen inside for
             `confirm_frames` frames.  Exit = C → B → A, seen outside for `confirm_frames` frames.
  * Standing, waiting or walking past outside (only A) never counts. Approaching the door and turning
    back (A → B → A) never counts. Dithering on the threshold never double-counts: after an entry the
    same track must first go back outside (a real exit) before another entry can count.
  * A track must have `min_hits` detections (multi-frame validation): a single-frame detection never counts.
  * Mannequins / display figures / posters: they never travel A → B → C, so they can never produce an
    entry or exit. In addition a track that has not moved for `static_sec` is marked STATIC and its
    position is remembered (StaticMemory); a new detection at a remembered static position that does not
    move is static from the start. If a mannequin is moved, the new position is learned after
    `static_sec` and the old one fades after `static_forget_h` hours. A real person standing still is
    never excluded from counting: the moment a static-marked track moves it becomes a normal track again,
    and static marking alone never deletes a crossing that really happened.
  * Exclusion zones (drawn by the admin) drop detections whose foot point is inside them.
Evidence photo:
  * Entry: the best frame while the person is INSIDE (zone C) during the first `evidence_sec` seconds
    after crossing.  Exit: the best frame while still inside / on the threshold in the last
    `evidence_sec` seconds before stepping out.  Score = sharpness × size × confidence × visibility,
    lowered when another person overlaps (obstruction).
Times: the event time is the frame time of the crossing (camera time), never the processing time.
"""
from __future__ import annotations

import hashlib
import math
import time
from dataclasses import dataclass, field

import cv2
import numpy as np

from .detector import Detection
from .tracker import ByteTracker, Track, iou_matrix
from .zones import Zones

DEFAULTS = {
    "min_score": 0.30,
    "track_high": 0.50,
    "track_low": 0.20,
    "min_hits": 3,
    "max_lost_sec": 2.5,
    "zone_min_frames": 1,
    "confirm_frames": 2,
    "require_threshold": False,  # True: a crossing must be seen ON the threshold (B), not just A then C
    "accept_threshold_start": True,  # a track first seen on the threshold and walking inward counts (flagged)
    "static_sec": 45,
    "static_move_frac": 0.15,  # moved less than 15% of its own height = not moving
    "static_forget_h": 6,
    "evidence_sec": 2.0,
}


@dataclass
class Event:
    event_id: str
    camera_id: str
    store: str
    kind: str  # "entry" | "exit"
    event_ts: float  # camera time of the crossing (epoch seconds)
    track_id: int
    confidence: float
    flags: list[str]
    photo_jpeg: bytes | None
    photo_ts: float | None
    box: list[float]
    classification: dict = field(default_factory=dict)


class StaticMemory:
    """Remembered positions of objects that look like people but never move (mannequins, posters)."""

    def __init__(self, forget_h: float):
        self.items: list[dict] = []  # {box: np.ndarray, seen: ts, since: ts}
        self.forget = forget_h * 3600

    def learn(self, box: np.ndarray, ts: float):
        for it in self.items:
            if iou_matrix(it["box"][None], box[None])[0, 0] > 0.5:
                it["box"] = 0.8 * it["box"] + 0.2 * box
                it["seen"] = ts
                return
        self.items.append({"box": box.copy(), "seen": ts, "since": ts})

    def match(self, box: np.ndarray) -> bool:
        return any(iou_matrix(it["box"][None], box[None])[0, 0] > 0.6 for it in self.items)

    def refresh(self, box: np.ndarray, ts: float):
        for it in self.items:
            if iou_matrix(it["box"][None], box[None])[0, 0] > 0.6:
                it["seen"] = ts

    def expire(self, ts: float):
        self.items = [it for it in self.items if ts - it["seen"] < self.forget]

    def to_json(self):
        return [{"box": [round(float(v), 1) for v in it["box"]], "seen": it["seen"], "since": it["since"]} for it in self.items]

    def load(self, data):
        self.items = [{"box": np.array(d["box"], dtype=np.float32), "seen": d["seen"], "since": d.get("since", d["seen"])} for d in data or []]


def sharpness(gray: np.ndarray) -> float:
    if gray.size == 0:
        return 0.0
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def frame_quality(frame: np.ndarray, box: np.ndarray, score: float, others: list[np.ndarray]) -> float:
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = [int(round(v)) for v in box]
    cut = x1 <= 1 or y1 <= 1 or x2 >= w - 2 or y2 >= h - 2  # body cut off by the frame edge
    x1, y1, x2, y2 = max(0, x1), max(0, y1), min(w, x2), min(h, y2)
    crop = frame[y1:y2, x1:x2]
    if crop.size == 0:
        return 0.0
    g = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    sharp = min(1.0, sharpness(g) / 300.0)  # motion blur lowers the Laplacian variance
    bright = float(g.mean()) / 255.0
    light = 1.0 - min(1.0, abs(bright - 0.5) * 1.6)  # too dark or blown out
    size = min(1.0, (y2 - y1) / (0.45 * h))
    occl = 0.0
    if others:
        occl = float(iou_matrix(np.array(others, dtype=np.float32), box[None]).max())
    return (0.15 + 0.85 * sharp) * (0.3 + 0.7 * light) * (0.4 + 0.6 * size) * (0.5 + 0.5 * score) * (1 - occl) * (0.6 if cut else 1.0)


def annotate(frame: np.ndarray, box: np.ndarray, label: str) -> bytes:
    img = frame.copy()
    x1, y1, x2, y2 = [int(round(v)) for v in box]
    cv2.rectangle(img, (x1, y1), (x2, y2), (0, 200, 0), 2)
    cv2.putText(img, label, (x1, max(15, y1 - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 200, 0), 1, cv2.LINE_AA)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return buf.tobytes() if ok else b""


class CameraLogic:
    def __init__(self, cam: dict, fps: float, classifier=None):
        self.cam = cam
        self.cfg = {**DEFAULTS, **(cam.get("tuning") or {})}
        self.camera_id = cam["camera_id"]
        self.store = cam["store"]
        self.zones = Zones(cam)
        self.fps = max(1.0, fps)
        self.tracker = ByteTracker(
            high=self.cfg["track_high"], low=self.cfg["track_low"], min_hits=self.cfg["min_hits"], max_lost=int(self.cfg["max_lost_sec"] * self.fps)
        )
        self.static = StaticMemory(self.cfg["static_forget_h"])
        self.classifier = classifier
        self.pending: list[tuple[float, Track, str]] = []  # (deadline, track, kind) waiting for the evidence window
        self.events_out: list[Event] = []
        self.stats = {"frames": 0, "entries": 0, "exits": 0, "static_tracks": 0, "inside_now": 0}

    # ------------------------------------------------------------------
    def _event_id(self, kind: str, ts: float, tid: int, session: str) -> str:
        return hashlib.sha1(f"{self.camera_id}|{session}|{tid}|{kind}|{int(ts * 1000)}".encode()).hexdigest()[:24]

    def step(self, frame: np.ndarray, ts: float, dets: list[Detection], session: str = "live") -> list[Event]:
        h, w = frame.shape[:2]
        self.zones.bind(w, h)
        self.stats["frames"] += 1
        dets = [d for d in dets if d.score >= self.cfg["track_low"] and not self.zones.excluded(*d.foot)]
        active = self.tracker.update(dets, ts)
        boxes = [t.box for t in self.tracker.tracks if t.lost == 0]
        inside = 0
        for t in self.tracker.tracks:
            if t.lost:
                continue
            m = t.meta
            if not m:
                m.update(seq=[], zone_run=None, run_len=0, origin=t.foot, origin_h=t.box[3] - t.box[1], moved=0.0,
                         static=False, ever_moved=False, last_cross=None, ev=None, ex_best=None, flags=[])
                if self.static.match(t.box):
                    m["static"] = True
                    m["flags"].append("static_position")
            # Movement since the track appeared (in units of the person's own height)
            fx, fy = t.foot
            ox, oy = m["origin"]
            hh = max(10.0, float(m["origin_h"]))
            m["moved"] = max(m["moved"], math.hypot(fx - ox, fy - oy) / hh)
            if m["moved"] > self.cfg["static_move_frac"]:
                m["ever_moved"] = True
                if m["static"]:
                    m["static"] = False  # a still person who starts walking is a person again
            elif not m["ever_moved"] and ts - t.first_ts >= self.cfg["static_sec"]:
                if not m["static"]:
                    self.stats["static_tracks"] += 1
                m["static"] = True
                self.static.learn(t.box, ts)
            if m["static"]:
                self.static.refresh(t.box, ts)
                continue
            if t not in active:
                continue
            z = self.zones.zone_of(fx, fy)
            if z == "C":
                inside += 1
            if self.classifier is not None and z in ("B", "C"):
                self.classifier.observe(t, frame)
            self._zone_step(t, z, ts, frame, boxes, session)
            self._evidence(t, z, ts, frame, boxes)
        self.stats["inside_now"] = inside
        self.static.expire(ts)
        return self._flush(ts, frame, session, force=False)

    # ------------------------------------------------------------------
    def _zone_step(self, t: Track, z: str | None, ts: float, frame, boxes, session):
        m = t.meta
        if z is None:
            return
        if m["zone_run"] == z:
            m["run_len"] += 1
        else:
            m["zone_run"], m["run_len"] = z, 1
            m["run_start"] = ts
        if m["run_len"] < self.cfg["zone_min_frames"]:
            return
        seq = m["seq"]
        if not seq or seq[-1][0] != z:
            seq.append((z, m["run_start"]))
            del seq[:-6]
        zs = [s[0] for s in seq]
        need = self.cfg["confirm_frames"]
        # ---- entry -------------------------------------------------------------
        if z == "C" and m["run_len"] == need and m["last_cross"] != "entry":
            crossed, flags = self._crossed(zs, "A", "C")
            if crossed:
                cross_ts = next(s[1] for s in reversed(seq) if s[0] == "C")
                m["last_cross"] = "entry"
                m["flags"] = sorted(set(m["flags"]) | set(flags))
                m["ev"] = {"kind": "entry", "ts": cross_ts, "best": None, "deadline": ts + self.cfg["evidence_sec"]}
                self.pending.append((ts + self.cfg["evidence_sec"], t, "entry"))
        # ---- exit --------------------------------------------------------------
        if z == "A" and m["run_len"] == need and m["last_cross"] != "exit":
            crossed, flags = self._crossed(zs, "C", "A")
            if crossed:
                cross_ts = next(s[1] for s in reversed(seq) if s[0] == "A")
                m["last_cross"] = "exit"
                m["flags"] = sorted(set(m["flags"]) | set(flags))
                best = m.get("ex_best")
                self._emit(t, "exit", cross_ts, best, session)

    def _crossed(self, zs: list[str], src: str, dst: str) -> tuple[bool, list[str]]:
        """Did the zone sequence (ending in dst) come from src, through the threshold?"""
        if zs[-1] != dst:
            return False, []
        before = zs[:-1]
        if not before:
            return False, []
        # walk back from the end: the zones before dst must be B's and then src
        i = len(before) - 1
        saw_b = False
        while i >= 0 and before[i] == "B":
            saw_b = True
            i -= 1
        if i >= 0 and before[i] == src:
            if self.cfg["require_threshold"] and not saw_b:
                return False, []
            return True, ([] if saw_b else ["skipped_threshold"])
        if i < 0 and saw_b and self.cfg["accept_threshold_start"] and dst == "C":
            # First seen on the threshold (e.g. backlit doorway hid them outside) and walked in.
            return True, ["started_on_threshold"]
        return False, []

    def _evidence(self, t: Track, z: str | None, ts: float, frame, boxes):
        m = t.meta
        others = [b for b in boxes if b is not t.box and not np.array_equal(b, t.box)]
        # Exit photo: keep the best frame of the last few seconds while still inside / on the threshold.
        if z in ("C", "B"):
            q = frame_quality(frame, t.box, t.score, others)
            eb = m.get("ex_best")
            if eb is None or ts - eb["ts"] > self.cfg["evidence_sec"] or q >= eb["q"]:
                m["ex_best"] = {"q": q, "ts": ts, "frame": frame, "box": t.box.copy(), "score": t.score}
        # Entry photo: best frame INSIDE during the evidence window.
        ev = m.get("ev")
        if ev and ev["kind"] == "entry" and z == "C" and ts <= ev["deadline"]:
            q = frame_quality(frame, t.box, t.score, others)
            if ev["best"] is None or q > ev["best"]["q"]:
                ev["best"] = {"q": q, "ts": ts, "frame": frame, "box": t.box.copy(), "score": t.score}

    def _flush(self, ts: float, frame, session: str, force: bool) -> list[Event]:
        keep = []
        for deadline, t, kind in self.pending:
            gone = t not in self.tracker.tracks
            if force or ts >= deadline or gone:
                ev = t.meta.get("ev") or {}
                self._emit(t, kind, ev.get("ts", ts), ev.get("best"), session)
            else:
                keep.append((deadline, t, kind))
        self.pending = keep
        out, self.events_out = self.events_out, []
        return out

    def finish(self, ts: float, session: str = "live") -> list[Event]:
        return self._flush(ts, None, session, force=True)

    def _emit(self, t: Track, kind: str, cross_ts: float, best: dict | None, session: str):
        cls = self.classifier.result(t) if self.classifier is not None else {}
        conf = float(min(1.0, 0.5 + 0.5 * t.score)) * (0.8 if t.meta.get("flags") else 1.0)
        photo = None
        if best is not None:
            label = f"{kind.upper()} #{t.tid}"
            photo = annotate(best["frame"], best["box"], label)
        self.events_out.append(
            Event(
                event_id=self._event_id(kind, cross_ts, t.tid, session),
                camera_id=self.camera_id,
                store=self.store,
                kind=kind,
                event_ts=cross_ts,
                track_id=t.tid,
                confidence=round(conf, 3),
                flags=list(t.meta.get("flags", [])),
                photo_jpeg=photo,
                photo_ts=best["ts"] if best else None,
                box=[round(float(v), 1) for v in (best["box"] if best else t.box)],
                classification=cls,
            )
        )
        self.stats["entries" if kind == "entry" else "exits"] += 1
