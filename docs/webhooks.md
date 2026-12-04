# Webhooks

A webhook sends Hangar's events to a URL of yours as signed HTTP POSTs: when an environment is ready, paused or deleted, when a zone is requested or approved, when a budget passes a threshold. Use them to post to chat, update a dashboard or start the next step of a pipeline.

## Add a webhook

```sh
hangar webhook add https://hooks.example.com/hangar --events env.ready,env.failed,budget.warning
```

Hangar prints the webhook's secret once. Store it where your receiver can read it; you need it to check signatures. An org's admins add a webhook for the org's events with `--org <slug>`.

Send a test delivery to check your receiver:

```sh
hangar webhook test <webhook>
```

The console has the same under **Webhooks**, with each webhook's recent deliveries.

## Events

| Event | When |
| --- | --- |
| `env.ready` | An environment is ready to connect to. |
| `env.paused` | It paused. The payload says at which level. |
| `env.resumed` | It resumed. |
| `env.archived` | It was archived to a light snapshot. |
| `env.failed` | It failed. |
| `env.deleted` | It was deleted. The payload says why. |
| `env.snapshot` | A named snapshot was saved. |
| `env.forked` | It was forked. |
| `env.moved` | It moved to another provider. |
| `network.path_changed` | The path between two environments in a network changed. |
| `zone.requested` | A zone was requested and waits for an approver. |
| `zone.approved` | A zone was approved. |
| `zone.released` | A zone was released. |
| `budget.warning` | A budget passed one of its thresholds. |
| `budget.exceeded` | A budget passed 100%. |
| `storage.warning` | Snapshot storage passed 80% of its quota. |

## The payload

Every delivery is a JSON object:

```json
{
  "id": "evt-3f9a1c0b7d2e4a65",
  "type": "env.ready",
  "createdAt": "2026-11-20T09:14:02.118Z",
  "owner": "ada",
  "data": {
    "environment": { "envId": "env-7f3k2q", "name": "my-app", "owner": "ada", "state": "ready", "provider": "docker" }
  }
}
```

`org` is there too when the event is about an org's environment. Environment events carry the environment's ID, name, owner, state and provider, never its spec or secrets; zone events add the zone's ID. A test delivery has the type `webhook.test`. `id` is the same on every retry of an event, so keep the IDs you handled and drop a repeat: a delivery can arrive more than once.

## Check the signature

Every delivery carries an `X-Hangar-Signature` header:

```text
X-Hangar-Signature: t=1763630042,v1=5f2b9c...
```

`t` is when it was signed, in Unix seconds. `v1` is the hex HMAC-SHA256 of `<t>.<raw body>`, keyed with the webhook's secret. To accept a delivery:

1. Compute the HMAC over the raw body, before you parse it.
2. Compare it with each `v1` in the header, in constant time. After you rotate the secret there are two `v1` values for 24 hours, new first; one match is enough.
3. Refuse a delivery whose `t` is more than five minutes from now, so a captured request cannot be replayed.

The SDKs do all three:

```ts
import { verifyWebhook } from "@hangar/sdk";

const event = verifyWebhook({ secret: process.env.HANGAR_WEBHOOK_SECRET!, signature: request.headers.get("x-hangar-signature"), body: await request.text() });
```

```python
from hangar_sdk import verify_webhook

event = verify_webhook(os.environ["HANGAR_WEBHOOK_SECRET"], request.headers.get("X-Hangar-Signature"), request.body)
```

Both raise an error when the signature does not match or is too old. The repository has complete receivers with nothing but the standard library in TypeScript, Python and Go, in `examples/webhooks`.

Answer with any 2xx status as soon as the signature checks out, and do slow work afterwards. Hangar reads only the status code.

## Retries and failures

A delivery that gets anything but a 2xx, or no answer in time, is retried after 30 seconds, then after twice as long each time up to six hours, for 14 attempts in all. A webhook's deliveries go one at a time and in order, so a slow receiver delays only its own events.

After three events in a row fail every attempt, Hangar pauses the webhook and says why in the console. Enable it again once your receiver works. See what happened to each delivery, and send one again:

```sh
hangar webhook deliveries <webhook>
hangar webhook redeliver <webhook> <delivery>
```

## Rotate the secret

```sh
hangar webhook rotate <webhook>
```

The old secret keeps signing beside the new one for 24 hours, so you can update your receiver without refusing a delivery.

## Limits

You can have 25 webhooks, one per URL. Hangar sends only to public addresses unless the operator allows private ones (`webhooks.allowPrivate` in `broker.yaml`), and it does not follow redirects.
