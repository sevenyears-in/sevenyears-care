"""Persistent event queue (SQLite) with idempotent delivery to Seven Years Care.

Every event is written to disk BEFORE it is sent. A sender thread delivers the oldest unsent events;
Care ignores an event_id it already has, so a retry after a network failure or a restart never
creates a duplicate. Events survive power cuts / restarts and are delivered when the link is back.
"""
from __future__ import annotations

import base64
import json
import sqlite3
import threading
import time

from .care import CareClient


class Outbox:
    def __init__(self, path: str, care: CareClient | None):
        self.path, self.care = path, care
        self._lock = threading.Lock()
        with self._db() as db:
            db.execute(
                "create table if not exists events (id text primary key, payload text not null, photo blob, created real not null,"
                " sent real, attempts int not null default 0, last_error text)"
            )
            db.execute("create index if not exists events_unsent on events(sent, created)")
        self.last_ok: float | None = None
        self.last_error: str | None = None
        self._stop = threading.Event()

    def _db(self):
        db = sqlite3.connect(self.path, timeout=30)
        db.execute("pragma journal_mode=wal")
        return db

    def add(self, ev) -> bool:
        payload = {
            "event_id": ev.event_id,
            "camera_id": ev.camera_id,
            "store": ev.store,
            "kind": ev.kind,
            "event_at": ev.event_ts,
            "processed_at": time.time(),
            "photo_at": ev.photo_ts,
            "track_id": ev.track_id,
            "confidence": ev.confidence,
            "flags": ev.flags,
            "box": ev.box,
            "classification": ev.classification,
            "source": getattr(ev, "source", "live"),
        }
        with self._lock, self._db() as db:
            cur = db.execute(
                "insert or ignore into events (id, payload, photo, created) values (?, ?, ?, ?)",
                (ev.event_id, json.dumps(payload), ev.photo_jpeg, time.time()),
            )
            return cur.rowcount == 1

    def backlog(self) -> int:
        with self._db() as db:
            return int(db.execute("select count(*) from events where sent is null").fetchone()[0])

    def send_once(self, limit: int = 20) -> int:
        if not self.care:
            return 0
        with self._db() as db:
            rows = db.execute("select id, payload, photo from events where sent is null order by created limit ?", (limit,)).fetchall()
        sent = 0
        for eid, payload, photo in rows:
            body = json.loads(payload)
            if photo:
                body["photo_b64"] = base64.b64encode(photo).decode()
            ok, err = self.care.post("/api/vision/events", body)
            with self._lock, self._db() as db:
                if ok:
                    db.execute("update events set sent = ?, photo = null where id = ?", (time.time(), eid))
                    sent += 1
                    self.last_ok = time.time()
                else:
                    db.execute("update events set attempts = attempts + 1, last_error = ? where id = ?", (err[:300], eid))
                    self.last_error = err
            if not ok:
                break
        return sent

    def cleanup(self, keep_days: int = 14):
        with self._lock, self._db() as db:
            db.execute("delete from events where sent is not null and sent < ?", (time.time() - keep_days * 86400,))

    def run(self):
        n = 0
        while not self._stop.is_set():
            try:
                if not self.send_once():
                    self._stop.wait(3)
                n += 1
                if n % 1000 == 0:
                    self.cleanup()
            except Exception as e:  # never let the sender die
                self.last_error = str(e)
                self._stop.wait(10)

    def stop(self):
        self._stop.set()
