"""Camera Stream Management Engine — RTSP reader with automatic reconnection.

A background thread reads the stream continuously (so frames never queue up and go stale) and keeps
only the newest frame plus a short ring buffer. Each frame is stamped with the wall-clock time it was
received (the PC clock must be kept in sync — Windows Internet Time). For recorded footage (recovery),
see replay.py, which stamps frames from the recording's own start time instead.
"""
from __future__ import annotations

import collections
import os
import threading
import time

import cv2

os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp|stimeout;8000000|timeout;8000000")


class CameraStream:
    def __init__(self, url: str, name: str = "", buffer_sec: float = 4.0, buffer_fps: float = 4.0):
        self.url, self.name = url, name
        self.state = "starting"  # starting | connected | reconnecting | disconnected
        self.last_frame_ts: float | None = None
        self.connected_since: float | None = None
        self.reconnects = 0
        self.last_error: str | None = None
        self._latest = None
        self._latest_ts = 0.0
        self._ring: collections.deque = collections.deque(maxlen=max(2, int(buffer_sec * buffer_fps)))
        self._ring_gap = 1.0 / buffer_fps
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._run, name=f"stream-{name}", daemon=True)

    def start(self):
        self._t.start()
        return self

    def stop(self):
        self._stop.set()

    def latest(self):
        with self._lock:
            return self._latest, self._latest_ts

    def nearest(self, ts: float):
        """Ring-buffer frame closest to ts (for high-resolution evidence)."""
        with self._lock:
            if not self._ring:
                return None, None
            f = min(self._ring, key=lambda x: abs(x[1] - ts))
            return f[0], f[1]

    def _run(self):
        backoff = 2.0
        while not self._stop.is_set():
            cap = cv2.VideoCapture(self.url, cv2.CAP_FFMPEG)
            if not cap.isOpened():
                self.state = "disconnected" if self.reconnects > 3 else "reconnecting"
                self.last_error = "cannot open stream"
                self.reconnects += 1
                self._stop.wait(backoff)
                backoff = min(60.0, backoff * 1.7)
                continue
            self.state = "connected"
            self.connected_since = time.time()
            backoff = 2.0
            fails = 0
            last_ring = 0.0
            while not self._stop.is_set():
                ok, frame = cap.read()
                now = time.time()
                if not ok or frame is None:
                    fails += 1
                    if fails >= 25:
                        self.last_error = "stream stopped sending frames"
                        break
                    time.sleep(0.05)
                    continue
                fails = 0
                with self._lock:
                    self._latest, self._latest_ts = frame, now
                    if now - last_ring >= self._ring_gap:
                        self._ring.append((frame, now))
                        last_ring = now
                self.last_frame_ts = now
            cap.release()
            if not self._stop.is_set():
                self.state = "reconnecting"
                self.reconnects += 1
                self._stop.wait(backoff)
