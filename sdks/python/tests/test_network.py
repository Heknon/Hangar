"""The Python SDK against servers that misbehave: one that never answers, one that is busy, a port nobody listens on."""

from __future__ import annotations

import http.server
import json
import threading
import time
import unittest
from collections import Counter

from hangar_sdk import DEFAULT_RETRIES, DEFAULT_TIMEOUT, Hangar, HangarError

hits: Counter[str] = Counter()
stop = threading.Event()


class Misbehaving(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args: object) -> None:
        pass

    def _answer(self) -> None:
        key = f"{self.command} {self.path.split('/')[1]}"
        hits[key] += 1
        length = int(self.headers.get("content-length") or 0)
        if length:
            self.rfile.read(length)
        if self.path.startswith("/hang"):
            stop.wait(10)
            return
        if self.path.startswith("/once") and hits[key] == 1 or self.path.startswith("/always") or self.path.startswith("/later") and hits[key] == 1:
            self._json(503, {"error": {"code": "backend_unavailable", "message": "busy", "retryable": True}}, {"retry-after": "1"} if self.path.startswith("/later") else {})
        elif self.path.startswith("/refuse"):
            self._json(400, {"error": {"code": "invalid_spec", "message": "no", "retryable": False}})
        elif self.path.startswith("/pending"):
            self._json(200, {"envId": "env-1", "name": "web", "state": "pending"})
        else:
            self._json(200, {"id": "alice"})

    def _json(self, status: int, body: object, headers: dict[str, str] | None = None) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_DELETE = _answer  # noqa: N815


class OnABadNetwork(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Misbehaving)
        cls.server.daemon_threads = True
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls) -> None:
        stop.set()
        cls.server.shutdown()
        cls.server.server_close()

    def at(self, prefix: str, **options: object) -> Hangar:
        return Hangar(f"{self.url}/{prefix}", "t", **options)  # type: ignore[arg-type]

    def test_defaults_match_the_other_clients(self) -> None:
        self.assertEqual((DEFAULT_TIMEOUT, DEFAULT_RETRIES), (30.0, 2))
        self.assertEqual(Hangar("http://x").timeout, 30.0)

    def test_retries_a_get_after_a_retryable_5xx(self) -> None:
        self.assertEqual(self.at("once").me()["id"], "alice")
        self.assertEqual(hits["GET once"], 2)

    def test_waits_as_retry_after_says(self) -> None:
        started = time.monotonic()
        self.assertEqual(self.at("later").me()["id"], "alice")
        self.assertGreaterEqual(time.monotonic() - started, 0.95)
        self.assertEqual(hits["GET later"], 2)

    def test_gives_up_after_its_retries(self) -> None:
        with self.assertRaises(HangarError) as caught:
            self.at("always").me()
        self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.retryable), (503, "backend_unavailable", True))
        self.assertEqual(hits["GET always"], 1 + DEFAULT_RETRIES)

    def test_never_sends_a_post_twice_nor_retries_what_cannot_help(self) -> None:
        with self.assertRaises(HangarError):
            self.at("always").environments.pause("web")
        self.assertEqual(hits["POST always"], 1)
        with self.assertRaises(HangarError) as caught:
            self.at("refuse").me()
        self.assertEqual(caught.exception.code, "invalid_spec")
        self.assertEqual(hits["GET refuse"], 1)

    def test_times_out_as_hangar_error_without_trying_again(self) -> None:
        started = time.monotonic()
        with self.assertRaises(HangarError) as caught:
            self.at("hang", timeout=0.3).me()
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.retryable), (0, "timeout", True))
        self.assertEqual(hits["GET hang"], 1)

    def test_unreachable_is_a_hangar_error(self) -> None:
        with self.assertRaises(HangarError) as caught:
            Hangar("http://127.0.0.1:1", "t", retries=0).me()
        self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.retryable), (0, "unreachable", True))
        self.assertIn("could not reach http://127.0.0.1:1/v1/me", caught.exception.message)
        self.assertIsNotNone(caught.exception.__cause__)

    def test_wait_for_runs_out_with_code_timeout(self) -> None:
        with self.assertRaises(HangarError) as caught:
            self.at("pending").environments.wait_for("web", "ready", timeout=0, interval=0.001)
        self.assertEqual((caught.exception.code, caught.exception.message), ("timeout", "web is still pending"))


if __name__ == "__main__":
    unittest.main()
