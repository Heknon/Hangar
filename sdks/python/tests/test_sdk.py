"""The Python SDK against a running broker: HANGAR_URL and HANGAR_TOKEN (python.test.ts starts one, with the memory provider)."""

from __future__ import annotations

import asyncio
import http.server
import json
import os
import threading
import unittest

from hangar_sdk import AsyncHangar, Hangar, HangarError, WebhookVerificationError, sign_webhook, verify_webhook
from hangar_sdk import types

URL = os.environ.get("HANGAR_URL", "")
TOKEN = os.environ.get("HANGAR_TOKEN", "")


class Receiver(http.server.BaseHTTPRequestHandler):
    got: list[tuple[str, bytes]] = []

    def do_POST(self) -> None:  # noqa: N802
        body = self.rfile.read(int(self.headers["content-length"]))
        Receiver.got.append((self.headers["x-hangar-signature"], body))
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args: object) -> None:
        pass


@unittest.skipUnless(URL, "needs HANGAR_URL")
class AgainstABroker(unittest.TestCase):
    hangar: Hangar

    @classmethod
    def setUpClass(cls) -> None:
        cls.hangar = Hangar(URL + "/", TOKEN)
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()

    def test_environments(self) -> None:
        h = self.hangar
        self.assertEqual(h.me()["id"], "alice")
        made = h.environments.create({"name": "py-one", "template": "default"})
        self.assertTrue(made["envId"].startswith("env-"))
        h.environments.create({"name": "py-two", "template": "default"})
        self.assertEqual(h.environments.wait_for("py-one", "ready", interval=0.02)["state"], "ready")
        page = h.environments.list(limit=1)
        self.assertEqual(len(page["items"]), 1)
        self.assertIn("nextCursor", page)
        self.assertEqual(sorted(env["name"] for env in h.environments.all(limit=1)), ["py-one", "py-two"])
        self.assertEqual(h.environments.rename("py-two", "py-renamed")["name"], "py-renamed")
        h.environments.pause("py-one")
        h.environments.wait_for("py-one", "paused", interval=0.02)
        h.environments.resume("py-one")
        h.environments.wait_for("py-one", "ready", interval=0.02)
        self.assertEqual(h.environments.delete("py-renamed")["name"], "py-renamed")
        self.assertEqual(h.call("getEnvironment", {"env": made["envId"]})["name"], "py-one")

    def test_errors(self) -> None:
        with self.assertRaises(HangarError) as caught:
            self.hangar.environments.get("nowhere")
        self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.retryable), (404, "not_found", False))
        self.assertTrue(caught.exception.request_id)
        with self.assertRaises(HangarError) as caught:
            Hangar(URL, "not-a-token-0123456789").me()
        self.assertEqual((caught.exception.status, caught.exception.code), (401, "unauthorized"))

    def test_urls(self) -> None:
        h = self.hangar
        self.assertEqual(h.url("getEnvironment", {"env": "alice/web"}), f"{URL}/v1/environments/alice%2Fweb")
        self.assertEqual(h.url("listEnvironments", query={"state": "ready", "label": ["a=1", "b=2"], "all": True}), f"{URL}/v1/environments?state=ready&label=a%3D1&label=b%3D2&all=true")
        with self.assertRaises(TypeError):
            h.url("getEnvironment")

    def test_webhooks(self) -> None:
        h = self.hangar
        url = f"http://127.0.0.1:{self.server.server_address[1]}/hook"
        hook: types.WebhookCreated = h.webhooks.create({"url": url, "events": ["env.ready"], "description": "python"})
        self.assertTrue(hook["secret"].startswith("whsec_"))
        self.assertIn(hook["id"], [each["id"] for each in h.webhooks.list()])
        delivery = h.webhooks.test(hook["id"])
        self.assertEqual((delivery["state"], delivery["statusCode"], delivery["type"]), ("delivered", 204, "webhook.test"))
        signature, body = Receiver.got[-1]
        event = verify_webhook(hook["secret"], signature, body)
        self.assertEqual((event["type"], event["owner"]), ("webhook.test", "alice"))
        with self.assertRaises(WebhookVerificationError):
            verify_webhook("whsec_wrong", signature, body)
        self.assertFalse(h.webhooks.update(hook["id"], {"enabled": False})["enabled"])
        self.assertNotEqual(h.webhooks.rotate(hook["id"])["secret"], hook["secret"])
        self.assertEqual(h.webhooks.deliveries(hook["id"])[0]["id"], delivery["id"])
        h.webhooks.delete(hook["id"])
        with self.assertRaises(HangarError) as caught:
            h.webhooks.get(hook["id"])
        self.assertEqual(caught.exception.status, 404)

    def test_async(self) -> None:
        async def go() -> list[str]:
            client = AsyncHangar(URL, TOKEN)
            me = await client.me()
            names = [env["name"] async for env in client.environments.all(limit=1)]
            return [me["id"], *names]

        result = asyncio.run(go())
        self.assertEqual(result[0], "alice")


class Signatures(unittest.TestCase):
    def test_window_and_malformed(self) -> None:
        body = json.dumps({"id": "evt-1", "type": "env.ready", "createdAt": "2026-12-01T00:00:00Z", "owner": "alice", "data": {}})
        now = 1_800_000_000
        signature = sign_webhook("whsec_k", body, now)
        self.assertEqual(verify_webhook("whsec_k", signature, body, now=now + 299)["id"], "evt-1")
        for bad, why in [((signature, body, now + 301), "outside the tolerance"), ((signature, body + " ", now), "does not match"), (("v1=abc", body, now), "malformed"), ((None, body, now), "no signature")]:
            with self.assertRaisesRegex(WebhookVerificationError, why):
                verify_webhook("whsec_k", bad[0], bad[1], now=bad[2])

    def test_two_signatures_after_a_rotation(self) -> None:
        body = json.dumps({"id": "evt-2", "type": "env.ready", "createdAt": "2026-12-01T00:00:00Z", "owner": "alice", "data": {}})
        now = 1_800_000_000
        new, old = sign_webhook("whsec_new", body, now), sign_webhook("whsec_old", body, now)
        both = f"{new},{old.split(',')[1]}"
        for secret in ("whsec_new", "whsec_old"):
            self.assertEqual(verify_webhook(secret, both, body, now=now)["id"], "evt-2")
        with self.assertRaisesRegex(WebhookVerificationError, "does not match"):
            verify_webhook("whsec_other", both, body, now=now)


if __name__ == "__main__":
    unittest.main()
