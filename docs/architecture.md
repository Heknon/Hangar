# Architecture

This page records the contracts between Hangar's components: what each one may assume about the
others. The wire types live in [`packages/protocol`](../packages/protocol/src); this page explains
the parts types cannot carry.

```
harness ──Hangar protocol──▶ broker ──provider protocol──▶ provider ──▶ environment
   │                           │ mints JWT                                ▲
   └──────── ws ─────────▶ gateway ──────── proxies to the runtime port ──┘
```

## Packages

| Path | Role |
| --- | --- |
| `packages/protocol` | Zod schemas for every wire message. No runtime logic beyond `HangarError`. |
| `packages/core` | JSONC parsing, the four-layer resolver, `specHash`, policy checks, secret resolution. |
| `packages/provider-kit` | CLI and HTTP transports, provider clients, the conformance suite. |
| `packages/bundle` | What runs inside an environment: `hangar-init`, bootstrap, the materializer, runtime manifests, and the bundle build. |
| `providers/*` | One package per backend: `memory`, `docker`, `ssh`, `kubernetes`, `devpod`. |
| `apps/broker` | The Hangar API, accounts, template catalog, user-defined providers, policy, audit log, idle reaper, the gateway, and serving the web console. |
| `apps/cli` | The `hangar` command, including `mirror` and `import`. |

## Resolution

The broker resolves a request into one spec before any provider sees it: operator defaults, then the
template, then the repo's devcontainer file, then per-user overrides, then the request's own fields
(repo and runtimes). Locked fields are checked against the template layer; policy runs on the result.
Providers receive only the resolved spec and its `specHash`.

Lifecycle hooks from several layers are merged into the devcontainer object form with keys like
`1-template` and `2-repo`. The devcontainer spec runs object-form commands in parallel; Hangar's
bootstrap runs them **in key order**, because a template's hook must finish before the repo's.

## The bundle contract (provider ↔ environment)

A provider that runs images unchanged makes the bundle available at `/opt/hangar` (read-only) and
mounts a tmpfs at `/run/hangar`. It then runs `/opt/hangar/bin/hangar-init` as the container's
entrypoint, as root when the backend allows it.

```
/opt/hangar/
  bin/node              Node runtime (the image does not need one)
  bin/hangar-init       POSIX sh: exec "$HANGAR_HOME/bin/node" "$HANGAR_HOME/lib/init.mjs" "$@"
  lib/*.mjs             bundled init, bootstrap and materializer
  runtimes/<name>/runtime.json   RuntimeManifest, plus that runtime's files
  agents/               agent CLIs, when the bundle was built with them
```

**Inputs.** `hangar-init` waits for `/run/hangar/inputs.json` (or the path in `HANGAR_INPUTS`):

```jsonc
{
  "envId": "env-7f3a",
  "owner": "alice",
  "spec": { /* resolved spec */ },
  "runtimes": [{ "name": "t3-server", "version": ">=0.0.40" }],
  "secrets": { "llm-key": "…" },           // values; written to /run/hangar/secrets/<name> mode 0400
  "git": { "username": "oauth2", "secret": "gitlab-token" },  // optional: which secret clones the repo
  "assertion": { "issuer": "https://hangar.internal", "jwksUrl": "https://hangar.internal/.well-known/jwks.json" }  // optional
}
```

On Docker the provider writes it with `docker exec -i <c> sh -c 'umask 077; cat > /run/hangar/inputs.json'`
after the container starts; on Kubernetes it is a mounted Secret. Init deletes `secrets` from the file
after writing them out, so on Docker the only copies are the per-secret files on tmpfs. On Kubernetes
the inputs file is a read-only Secret mount, so init leaves it in place and the Secret object (in
etcd) remains the platform's copy; protect it with RBAC and etcd encryption like any other Secret.

**Steps**, each recorded in `/run/hangar/bootstrap.json` (`BootstrapReport`) with logs under `/run/hangar/logs/`:

1. Write secrets to `/run/hangar/secrets/<name>` and export env vars that reference them.
2. Ensure `remoteUser` exists (append to `/etc/passwd` if needed) and owns the persistent paths.
3. Clone `repo` at `ref` into `workspaceFolder` unless the disk already has it.
4. `onCreateCommand`, then `postCreateCommand` (first start only; marked in `~/.local/state/hangar/created`).
5. Run the materializer (agent configs, MCP, skills); write `/run/hangar/materialized.json`.
6. `postStartCommand` (every start).
7. Start each requested runtime (and the ones it `requires`), binding `0.0.0.0:<port>` inside the environment.
8. Report `ready` once every runtime's health check passes; keep supervising them.

User steps run as `remoteUser`. When init is not root (restricted platforms), everything runs as the
current user and root-only runtimes such as `sshd` are skipped with a message.

**Status.** Providers read `/run/hangar/bootstrap.json` to map state: `running` → `bootstrapping`
(phase = step), `ready` → `ready`, `failed` → `failed` with the step and last log lines in `message`.

**Persistence.** `workspaceFolder` and the user's home directory live on the environment's disk.
A stopped persistent environment restarts with them intact; `/run/hangar` is always fresh.

## Connect, the gateway and tokens

Providers return endpoints that only the broker's network can reach (a published localhost port,
a pod IP). The broker never hands those to a harness. For each `ws` endpoint it mints a short-lived
ES256 JWT:

| Claim | Value |
| --- | --- |
| `iss` | the broker's public URL |
| `aud` | the envId |
| `sub` | the user |
| `exp` | now + 15 minutes |
| `upstream` | the provider's endpoint URL |
| `runtime` | the runtime name |

and returns a gateway URL with that token. The gateway is stateless: it verifies the JWT against the
broker's JWKS (`/.well-known/jwks.json`) and proxies HTTP and WebSocket traffic to `upstream`.

**Routing.** With `gatewayHostSuffix` set, URLs are `https://<envId>--<runtime>.<suffix>/` and the path
passes through unchanged. This is the form harnesses should use: T3 Code's client, for one, always
connects to `/ws` at the origin's root, so it cannot live under a path prefix. Without a host suffix,
URLs are `https://<gateway>/e/<envId>/<runtime>/` and the prefix is stripped. envIds never contain
`--`, so the host split is unambiguous.

**Tokens.** The gateway accepts `Authorization: Bearer`, `X-Hangar-Token`, `?hangar_token=` (then sets
an HttpOnly cookie and strips the parameter) and that cookie, and uses the first one that verifies.
A harness whose app needs its own `Authorization` header sends the Hangar token another way; the
app's header then passes through untouched.

**Identity upstream.** The gateway strips any client-sent `X-Hangar-*` headers, then sets
`X-Hangar-Assertion: <the verified JWT>` and `X-Hangar-User: <sub>`. The broker hands the environment
its issuer and JWKS URL (`assertion` in create/start, then in inputs), so an app inside can verify
the assertion itself and trust the gateway's user without a shared secret. It reports activity to
the broker so the idle reaper knows the environment is in use.

`ssh` endpoints are passed through: providers sign short-lived user certificates with the operator CA.

## Broker state, accounts and tokens

All broker state lives in Postgres. Migrations are ordered code in `apps/broker`, each applied once in
its own transaction under an advisory lock, so replicas can start together. Secret values at rest
(user credentials, cluster logins, the ES256 signing key) are AES-256-GCM encrypted with one key that
every replica must share (`encryptionKey`); a key-check row makes a wrong key fail at startup instead
of at the first decrypt. The signing key is in the database so every replica's tokens verify against
the same JWKS.

Sign-in methods combine: static tokens (CI, a bootstrap admin), OIDC, and LDAP passwords. A user is
their id, whichever method produced it, and owns environments, providers and templates by that id.
Every API call takes a bearer token, never a cookie, which is why `corsOrigins: ["*"]` stays safe. The
token's shape picks the verifier: `hgs_` sessions and `hgr_` personal API tokens (random 32 bytes,
stored only as SHA-256), JWTs for OIDC, anything else for static tokens.

LDAP sign-in binds as the service account, requires exactly one entry for the escaped username, binds
as that entry, then checks groups. Every wrong credential returns the same error after the same
minimum delay. Failed attempts are rate-limited per username and client address in memory, so each
replica counts its own; behind a proxy the address is the proxy's. Sessions last a fixed 12 hours and
are not refreshed; the admin flag is captured at sign-in.

## User-defined providers

Users may register their own Kubernetes or OpenShift clusters (`userProviders.enabled`). The broker
runs the kubernetes provider in-process for each one, with the user's credentials. An environment
records the provider's scope, owner and name, and every later verb routes by that record, so someone
an environment is shared with reaches the owner's cluster. A provider cannot be deleted while it still
has environments.

The broker connects to URLs users type in, so: API servers must be `https://` and TLS verification
cannot be skipped unless the operator sets `allowInsecureTls`; kubeconfigs may not reference local
files (a `tokenFile` would send the broker's own service account token to the user's server); exec
plugins are not supported. Users can still point the broker at internal HTTPS endpoints; filter the
broker's egress if that matters. The connection test uses access reviews, so it needs no rights beyond
what the provider itself uses.

Endpoints on a user cluster are cluster-internal service addresses, so the gateway that proxies to
them must be able to reach that cluster's services (typically a gateway running inside it).
Egress for each policy network profile on user clusters comes from `userProviders.networkProfiles`.

## Templates and the public catalog

A bare template name means the caller's own template, then a shared one of that name; `author/name`
means the caller's own or a public one. User templates reach the resolver as `author/name`, so they
never collide with names the operator keys warm pools on. Environments store the resolved spec, so
editing, unpublishing or deleting a template never changes existing environments.
