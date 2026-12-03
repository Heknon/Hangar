"""The Python SDK's end-to-end story, run by test/sdk.test.ts against a broker on the docker provider.

HANGAR_URL, HANGAR_TOKEN, and HANGAR_HOOK_URL (a receiver the test reads back, checking each delivery's signature).
"""

from __future__ import annotations

import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from hangar_sdk import Hangar  # noqa: E402

hangar = Hangar(os.environ["HANGAR_URL"], os.environ["HANGAR_TOKEN"])
hook = hangar.webhooks.create({"url": os.environ["HANGAR_HOOK_URL"], "events": ["env.ready", "env.paused", "env.resumed", "env.deleted"]})
print("secret", hook["secret"], flush=True)

env = hangar.environments.create({"name": "sdk-py", "template": "default", "runtimes": ["echo"]})
hangar.environments.wait_for(env["envId"], "ready", timeout=300)
result = hangar.environments.run(env["envId"], ["sh", "-c", "echo hello from $(uname -s); echo oops >&2; exit 3"])
print("run", result.exit_code, repr(result.stdout), repr(result.stderr), flush=True)
assert result.exit_code == 3

hangar.environments.pause(env["envId"])
hangar.environments.wait_for(env["envId"], "paused", timeout=120)
hangar.environments.resume(env["envId"])
hangar.environments.wait_for(env["envId"], "ready", timeout=300)
assert hangar.environments.run(env["envId"], ["true"]).exit_code == 0
hangar.environments.delete(env["envId"])

# Every delivery made it (the broker sends each within a second or so).
deadline = time.monotonic() + 60
while time.monotonic() < deadline:
    deliveries = hangar.webhooks.deliveries(hook["id"])
    if {d["type"] for d in deliveries} >= {"env.ready", "env.paused", "env.resumed", "env.deleted"} and all(d["state"] == "delivered" for d in deliveries):
        break
    time.sleep(0.5)
else:
    raise SystemExit(f"deliveries never all arrived: {deliveries}")
print("deliveries", sorted(d["type"] for d in deliveries), flush=True)
