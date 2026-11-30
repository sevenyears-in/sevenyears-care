"""Connection to Seven Years Care (the existing application). Internal REST API, shared engine key."""
from __future__ import annotations

import json
import urllib.error
import urllib.request


class CareClient:
    def __init__(self, base_url: str, key: str, timeout: float = 20):
        self.base = base_url.rstrip("/")
        self.key = key
        self.timeout = timeout

    def _req(self, method: str, path: str, body: dict | None = None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("x-vision-key", self.key)
        req.add_header("content-type", "application/json")
        req.add_header("user-agent", "sy-vision/1.0")
        return urllib.request.urlopen(req, timeout=self.timeout)

    def post(self, path: str, body: dict) -> tuple[bool, str]:
        try:
            with self._req("POST", path, body) as r:
                return 200 <= r.status < 300, ""
        except urllib.error.HTTPError as e:
            if e.code == 409:  # already received
                return True, ""
            return False, f"HTTP {e.code}: {e.read()[:200]!r}"
        except Exception as e:
            return False, str(e)

    def get_json(self, path: str):
        with self._req("GET", path) as r:
            return json.loads(r.read().decode())

    def download(self, url: str) -> bytes:
        with urllib.request.urlopen(url, timeout=self.timeout) as r:
            return r.read()
