# SDKs

Hangar has a TypeScript client and a Python client. Both are generated from the API document the broker serves at `/v1/openapi.json`, so every operation in the [API reference](/docs/api/) is available in both, by its operation ID. A few common operations also have named methods.

Neither client is on a package registry yet. Install them from a checkout of the repository.

## TypeScript

The TypeScript client is `@hangar/sdk` in `packages/sdk`. It is TypeScript source with no dependencies. Bun runs it as it is; Node needs a TypeScript loader.

```sh
bun add /path/to/Hangar/packages/sdk
```

Create a client with your broker's URL and an API token from `hangar token create`:

```ts
import { Hangar } from "@hangar/sdk";

const hangar = new Hangar({ url: "https://hangar.example.com", token: process.env.HANGAR_TOKEN });

const env = await hangar.environments.create({ name: "ci-42", template: "ci", repo: { url: "https://github.com/acme/api", ref: "main" } });
await hangar.environments.waitFor(env.envId, "ready");

const result = await hangar.environments.run(env.envId, ["bun", "test"]);
console.log(result.exitCode, result.stdout);

await hangar.environments.delete(env.envId);
```

`run` waits for the command to end and gives back its exit code, stdout and stderr. To read output as it comes, use `runStream`, which yields each chunk and then the exit.

Any operation in the API document is `call(operationId, { params, query, body })`, typed from the generated code:

```ts
const report = await hangar.call("costReport", { query: { month: "2026-11" } });
```

The named methods are:

| Namespace | Methods |
| --- | --- |
| `environments` | `list`, `all`, `create`, `get`, `rename`, `delete`, `pause`, `resume`, `fork`, `snapshot`, `snapshots`, `restore`, `share`, `unshare`, `run`, `runStream`, `waitFor`, `preview`, `ports`, `closePort`, `shareLink` |
| `webhooks` | `list`, `create`, `get`, `update`, `delete`, `test`, `rotate`, `deliveries`, `redeliver` |
| `zones` | `list`, `release`, `requests` |
| top level | `me`, `call`, `stream`, `url` |

## Python

The Python client is `hangar-sdk` in `sdks/python`. It needs Python 3.11 or later and uses only the standard library.

```sh
pip install /path/to/Hangar/sdks/python
```

```python
import os
from hangar_sdk import Hangar

hangar = Hangar("https://hangar.example.com", token=os.environ["HANGAR_TOKEN"])

env = hangar.environments.create({"name": "ci-42", "template": "ci", "repo": {"url": "https://github.com/acme/api", "ref": "main"}})
hangar.environments.wait_for(env["envId"], "ready")

result = hangar.environments.run(env["envId"], ["pytest", "-q"])
print(result.exit_code, result.stdout)

hangar.environments.delete(env["envId"])
```

The methods have the same names in snake case: `wait_for`, `run_stream`, `close_port`, `share_link`. `AsyncHangar` has the same methods as coroutines, for asyncio code:

```python
from hangar_sdk import AsyncHangar

async def main():
    hangar = AsyncHangar("https://hangar.example.com", token=os.environ["HANGAR_TOKEN"])
    me = await hangar.me()
```

Any operation is `call(operation_id, params=..., query=..., body=...)`.

## Errors and retries

Both clients raise `HangarError` when the broker answers with an error. It carries the broker's `code` (such as `not_found` or `forbidden`), the HTTP `status`, whether retrying may help, and the request ID the broker logged, which is what to quote in a bug report.

A request that cannot reach the broker has status 0 and code `unreachable` or `timeout`. Each attempt waits 30 seconds by default. GET, HEAD, PUT and DELETE are retried twice on a connection failure, a retryable error or a 5xx, after 250 ms and then 500 ms, or after the broker's `Retry-After`. POST and PATCH are never retried, so a create never happens twice. Change both with the client's options: `timeoutMs` and `retries` in TypeScript, `timeout` and `retries` in Python.

To make a create safe to retry yourself, send a `requestId`: the broker answers a repeated create with the same `requestId` with the environment it already made.

## Webhook signatures

Both clients verify webhook deliveries: `verifyWebhook` in TypeScript and `verify_webhook` in Python. [Webhooks](webhooks.md) shows how.

## Terraform

`sdks/terraform` is a Terraform provider for environments, templates, providers, shares, tokens, webhooks, orgs and users, built on the same API document. Build it with Go from the checkout.
