"""Checking a webhook delivery came from the broker, and is recent."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from typing import Any

SIGNATURE_HEADER = "X-Hangar-Signature"
DEFAULT_TOLERANCE_SECONDS = 300


class WebhookVerificationError(Exception):
    pass


def sign_webhook(secret: str, body: str | bytes, timestamp: int | None = None) -> str:
    """The signature header for `body`, as the broker makes it (for tests of a receiver)."""
    timestamp = int(time.time()) if timestamp is None else timestamp
    raw = body.encode() if isinstance(body, str) else body
    digest = hmac.new(secret.encode(), f"{timestamp}.".encode() + raw, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


def verify_webhook(secret: str, signature: str | None, body: str | bytes, *, tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS, now: int | None = None) -> dict[str, Any]:
    """Answers the delivery's event once its signature checks out and it is within `tolerance_seconds`.

    `body` is the raw request body, exactly as received. Raises WebhookVerificationError when the signature is
    missing, malformed, wrong, or too old (or too new).
    """
    if not signature:
        raise WebhookVerificationError("no signature header")
    parts = dict(part.strip().split("=", 1) for part in signature.split(",") if "=" in part)
    given = parts.get("v1", "")
    if not re.fullmatch(r"-?[0-9]+", parts.get("t", "")) or not re.fullmatch(r"[0-9a-f]{64}", given):
        raise WebhookVerificationError("a malformed signature header")
    timestamp = int(parts["t"])
    current = int(time.time()) if now is None else now
    if abs(current - timestamp) > tolerance_seconds:
        raise WebhookVerificationError("the signature's timestamp is outside the tolerance: a replay, or a clock far off")
    raw = body.encode() if isinstance(body, str) else body
    expected = hmac.new(secret.encode(), f"{timestamp}.".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, given):
        raise WebhookVerificationError("the signature does not match")
    return json.loads(raw)
