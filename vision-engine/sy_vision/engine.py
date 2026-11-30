"""Seven Years local vision engine — main process.

Runs on a PC that can reach the stores' VIGI recorders (RTSP). For every entrance camera configured
in Care (Settings → Cameras) it reads the stream, detects and tracks people, counts directional
entries / exits, classifies staff / customers, picks evidence photos, and sends the events to Care.
No external AI service is used; nothing here costs money per photo.

Start:  python -m sy_vision.engine --settings settings.json
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import logging
import os
import platform
import signal
import threading
import time
import traceback

import cv2
import numpy as np

from .care import CareClient
from .detector import PersonDetector
from .logic import CameraLogic
from .outbox import Outbox
from .stream import CameraStream
from .uniform import Classifier

VERSION = "1.0.0"
log = logging.getLogger("sy-vision")


def roi_px(roi, w, h):
    if not roi:
        return None
    x1, y1, x2, y2 = roi
    return (int(x1 * w), int(y1 * h), int(x2 * w), int(y2 * h))


class CameraWorker:
    def __init__(self, cam: dict, local: dict, det: PersonDetector, outbox: Outbox, state_dir: str, uniform_cfg: dict, refs_dir: str, model_path: str):
        self.cam, self.local, self.det, self.outbox = cam, local, det, outbox
        self.fps = float(cam.get("fps") or 4)
        self.stream = CameraStream(local["stream_url"], cam["camera_id"]).start()
        self.hires = CameraStream(local["evidence_url"], cam["camera_id"] + "-hd", buffer_fps=2).start() if local.get("evidence_url") else None
        self.logic = CameraLogic(cam, self.fps, Classifier(uniform_cfg, refs_dir, model_path))
        self.state_path = os.path.join(state_dir, f"static-{cam['camera_id']}.json")
        try:
            self.logic.static.load(json.load(open(self.state_path)))
        except Exception:
            pass
        self.last_proc: float | None = None
        self.last_event: float | None = None
        self.detect_ms = 0.0
        self.error: str | None = None
        self.snapshot_needed = True
        self._stop = threading.Event()
        self._prev_small = None
        self._quiet = 0
        self.thread = threading.Thread(target=self._run, name=f"cam-{cam['camera_id']}", daemon=True)
        self.thread.start()

    def stop(self):
        self._stop.set()
        self.stream.stop()
        if self.hires:
            self.hires.stop()
        try:
            for ev in self.logic.finish(time.time()):
                self.outbox.add(ev)
        except Exception:
            pass

    def _motion(self, frame, roi) -> bool:
        x = frame if roi is None else frame[roi[1] : roi[3], roi[0] : roi[2]]
        small = cv2.cvtColor(cv2.resize(x, (96, 54)), cv2.COLOR_BGR2GRAY)
        small = cv2.GaussianBlur(small, (5, 5), 0)
        moving = True
        if self._prev_small is not None:
            moving = float((cv2.absdiff(small, self._prev_small) > 18).mean()) > 0.004
        self._prev_small = small
        return moving

    def _run(self):
        gap = 1.0 / self.fps
        last_ts = 0.0
        saved = time.time()
        while not self._stop.is_set():
            t0 = time.time()
            try:
                frame, ts = self.stream.latest()
                if frame is None or ts == last_ts:
                    self._stop.wait(0.05)
                    continue
                last_ts = ts
                h, w = frame.shape[:2]
                roi = roi_px(self.cam.get("roi"), w, h)
                active = any(t.lost == 0 for t in self.logic.tracker.tracks)
                # Motion gating: skip the detector when nothing moves and nobody is being tracked.
                # (A detection pass still runs every 10 s so a person standing still is never lost.)
                if self._motion(frame, roi) or active or self._quiet >= int(10 * self.fps):
                    d0 = time.time()
                    dets = self.det.detect(frame, roi)
                    self.detect_ms = 0.8 * self.detect_ms + 0.2 * (time.time() - d0) * 1000
                    self._quiet = 0
                else:
                    dets = []
                    self._quiet += 1
                for ev in self.logic.step(frame, ts, dets):
                    ev.source = "live"
                    if self.hires is not None and ev.photo_ts:
                        self._upgrade_photo(ev)
                    if self.outbox.add(ev):
                        self.last_event = ev.event_ts
                        log.info("%s %s %s at %s (%s)", self.cam["store"], self.cam["camera_id"], ev.kind,
                                 time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ev.event_ts)), ev.classification.get("category"))
                self.last_proc = time.time()
                self.error = None
                if time.time() - saved > 300:
                    json.dump(self.logic.static.to_json(), open(self.state_path, "w"))
                    saved = time.time()
            except Exception as e:
                self.error = f"{type(e).__name__}: {e}"
                log.error("camera %s: %s", self.cam["camera_id"], traceback.format_exc())
                self._stop.wait(2)
            self._stop.wait(max(0.0, gap - (time.time() - t0)))

    def _upgrade_photo(self, ev):
        """Replace the sub-stream evidence photo with the high-resolution frame of the same moment."""
        hd, hts = self.hires.nearest(ev.photo_ts)
        sub, _ = self.stream.latest()
        if hd is None or sub is None or abs(hts - ev.photo_ts) > 0.6:
            return
        sx, sy = hd.shape[1] / sub.shape[1], hd.shape[0] / sub.shape[0]
        x1, y1, x2, y2 = ev.box
        img = hd.copy()
        cv2.rectangle(img, (int(x1 * sx), int(y1 * sy)), (int(x2 * sx), int(y2 * sy)), (0, 200, 0), 3)
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
        if ok:
            ev.photo_jpeg = buf.tobytes()

    def status(self) -> dict:
        now = time.time()
        s = self.stream
        if s.state != "connected" or not s.last_frame_ts or now - s.last_frame_ts > 30:
            state = "camera_disconnected" if s.state in ("disconnected", "reconnecting", "starting") else "stream_stalled"
        elif self.error or not self.last_proc or now - self.last_proc > 60:
            state = "counting_unavailable"
        else:
            state = "ok"
        snap = None
        if self.snapshot_needed:
            frame, _ = s.latest()
            if frame is not None:
                k = 960 / frame.shape[1]
                ok, buf = cv2.imencode(".jpg", cv2.resize(frame, None, fx=k, fy=k) if k < 1 else frame, [cv2.IMWRITE_JPEG_QUALITY, 75])
                if ok:
                    snap = base64.b64encode(buf.tobytes()).decode()
                    self.snapshot_needed = False
        return {
            "camera_id": self.cam["camera_id"],
            "store": self.cam["store"],
            "state": state,
            "stream_state": s.state,
            "last_frame_at": s.last_frame_ts,
            "last_processed_at": self.last_proc,
            "last_event_at": self.last_event,
            "reconnects": s.reconnects,
            "error": self.error or s.last_error,
            "detect_ms": round(self.detect_ms, 1),
            "inside_now": self.logic.stats["inside_now"],
            "static_objects": self.logic.static.to_json(),
            "frame_size": None if s.latest()[0] is None else list(s.latest()[0].shape[1::-1]),
            "snapshot_b64": snap,
        }


class Engine:
    def __init__(self, settings_path: str):
        self.settings_path = settings_path
        self.settings = json.load(open(settings_path))
        base = os.path.dirname(os.path.abspath(settings_path))
        self.state_dir = os.path.join(base, self.settings.get("state_dir", "state"))
        os.makedirs(self.state_dir, exist_ok=True)
        self.care = CareClient(self.settings["care_url"], self.settings["engine_key"]) if self.settings.get("care_url") else None
        self.outbox = Outbox(os.path.join(self.state_dir, "outbox.sqlite"), self.care)
        model = self.settings.get("model", "models/yolox_s.onnx")
        self.det = PersonDetector(os.path.join(base, model) if not os.path.isabs(model) else model, threads=int(self.settings.get("threads", 0)), min_score=0.2)
        self.workers: dict[str, CameraWorker] = {}
        self.cfg_hash: dict[str, str] = {}
        self.config: dict = {}
        self._stop = threading.Event()

    # ---- configuration from Care (cached for offline start) --------------------------------------
    def load_config(self):
        cache = os.path.join(self.state_dir, "config.json")
        try:
            cfg = self.care.get_json("/api/vision/config")
            json.dump(cfg, open(cache, "w"))
        except Exception as e:
            log.warning("config from Care unavailable (%s); using the cached copy", e)
            cfg = json.load(open(cache)) if os.path.exists(cache) else {"cameras": []}
        self.config = cfg
        refs = os.path.join(self.state_dir, "logo_refs")
        os.makedirs(refs, exist_ok=True)
        for r in cfg.get("logo_refs", []):
            p = os.path.join(refs, r["name"])
            if not os.path.exists(p):
                try:
                    open(p, "wb").write(self.care.download(r["url"]))
                except Exception as e:
                    log.warning("logo reference %s: %s", r["name"], e)
        m = cfg.get("model")
        self.model_path = os.path.join(self.state_dir, "uniform-model.json")
        if m and m.get("json"):
            json.dump(m["json"], open(self.model_path, "w"))
        return cfg

    def sync_workers(self):
        cams = {c["camera_id"]: c for c in self.config.get("cameras", []) if c.get("enabled", True)}
        local = self.settings.get("cameras", {})
        for cid in list(self.workers):
            h = hashlib.sha1(json.dumps([cams.get(cid), local.get(cid), self.config.get("uniform"), self.config.get("model", {}).get("version")], sort_keys=True).encode()).hexdigest()
            if cid not in cams or cid not in local or h != self.cfg_hash.get(cid):
                log.info("camera %s: configuration changed / removed — restarting", cid)
                self.workers.pop(cid).stop()
        for cid, cam in cams.items():
            if cid in self.workers:
                continue
            if cid not in local or not local[cid].get("stream_url"):
                continue
            self.workers[cid] = CameraWorker(cam, local[cid], self.det, self.outbox, self.state_dir, self.config.get("uniform") or {},
                                             os.path.join(self.state_dir, "logo_refs"), self.model_path)
            self.cfg_hash[cid] = hashlib.sha1(json.dumps([cam, local[cid], self.config.get("uniform"), self.config.get("model", {}).get("version")], sort_keys=True).encode()).hexdigest()
            log.info("camera %s (%s): started", cid, cam["store"])

    def health(self, with_snapshots: bool) -> dict:
        if with_snapshots:
            for w in self.workers.values():
                w.snapshot_needed = True
        cpu = mem = None
        try:
            import psutil  # optional

            cpu, mem = psutil.cpu_percent(), psutil.virtual_memory().percent
        except Exception:
            pass
        configured = [c["camera_id"] for c in self.config.get("cameras", []) if c.get("enabled", True)]
        missing = [c for c in configured if c not in self.workers]
        return {
            "engine_version": VERSION,
            "host": platform.node(),
            "at": time.time(),
            "cpu_percent": cpu,
            "memory_percent": mem,
            "outbox_backlog": self.outbox.backlog(),
            "outbox_error": self.outbox.last_error,
            "cameras": [w.status() for w in self.workers.values()],
            "not_configured_here": missing,
        }

    def run(self):
        threading.Thread(target=self.outbox.run, name="outbox", daemon=True).start()
        last_cfg = last_health = last_snap = 0.0
        while not self._stop.is_set():
            now = time.time()
            try:
                if now - last_cfg > 300:
                    self.load_config()
                    self.sync_workers()
                    last_cfg = now
                # Watchdog: restart a camera whose processing thread died.
                for cid, w in list(self.workers.items()):
                    if not w.thread.is_alive():
                        log.error("camera %s worker stopped — restarting", cid)
                        self.workers.pop(cid).stop()
                        self.cfg_hash.pop(cid, None)
                        self.sync_workers()
                if self.care and now - last_health > 60:
                    snaps = now - last_snap > 600 or (self.config.get("snapshot_request") or 0) > last_snap
                    ok, err = self.care.post("/api/vision/health", self.health(snaps))
                    if snaps and ok:
                        last_snap = now
                    if not ok:
                        log.warning("health not delivered: %s", err)
                    last_health = now
            except Exception:
                log.error("engine loop: %s", traceback.format_exc())
            self._stop.wait(5)
        for w in self.workers.values():
            w.stop()

    def stop(self, *_):
        self._stop.set()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--settings", default="settings.json")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.StreamHandler(), logging.FileHandler(os.path.join(os.path.dirname(os.path.abspath(a.settings)), "sy-vision.log"))])
    e = Engine(a.settings)
    signal.signal(signal.SIGINT, e.stop)
    signal.signal(signal.SIGTERM, e.stop)
    log.info("Seven Years vision engine %s starting", VERSION)
    e.run()


if __name__ == "__main__":
    main()
