"""A Hangar webhook receiver in Python, with nothing but the standard library.

    HANGAR_WEBHOOK_SECRET=whsec_... PORT=8000 python3 examples/webhooks/verify.py

Every delivery is signed: X-Hangar-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, keyed with
the webhook's secret. Check it against the raw body before parsing, and refuse one older than five minutes (a
replay). With the Python SDK, `hangar_sdk.verify_webhook` does the same.
"""

import hashlib
import hmac
import http.server
import json
import os
import re
import time

TOLERANCE_SECONDS = 300


def verify(secret: str, header: str | None, body: bytes, now: int | None = None) -> tuple[bool, dict | str]:
    """(True, event) if the signature is the webhook's and recent; otherwise (False, why not)."""
    parts = dict(part.split("=", 1) for part in (header or "").split(",") if "=" in part)
    if not re.fullmatch(r"-?[0-9]+", parts.get("t", "")) or not re.fullmatch(r"[0-9a-f]{64}", parts.get("v1", "")):
        return False, "malformed signature"
    timestamp = int(parts["t"])
    if abs((int(time.time()) if now is None else now) - timestamp) > TOLERANCE_SECONDS:
        return False, "too old"
    expected = hmac.new(secret.encode(), f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, parts["v1"]):
        return False, "bad signature"
    return True, json.loads(body)


class Receiver(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        ok, result = verify(os.environ.get("HANGAR_WEBHOOK_SECRET", ""), self.headers.get("x-hangar-signature"), body)
        # Answer fast: a 2xx is all the broker needs; do slow work after.
        print(f"event {result['type']} {result['id']}" if ok else f"refused: {result}", flush=True)
        self.send_response(204 if ok else 401)
        self.end_headers()

    def log_message(self, *args: object) -> None:
        pass


if __name__ == "__main__":
    server = http.server.HTTPServer(("127.0.0.1", int(os.environ.get("PORT", "8000"))), Receiver)
    print("listening", flush=True)
    server.serve_forever()
