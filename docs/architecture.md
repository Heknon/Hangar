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
  "assertion": { "issuer": "https://hangar.internal", "jwksUrl": "https://hangar.internal/.well-known/jwks.json" },  // optional
  "hangar": { "url": "https://hangar.internal", "token": "hgv_…" }  // optional: the environment's credential for its forge tokens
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
3. Start the forge credential agent when inputs carry `hangar` (see [Forge credentials](#forge-credentials)); it never fails bootstrap.
4. Clone `repo` at `ref` into `workspaceFolder` unless the disk already has it: with the agent's git helper when it has a token for the repo's host, otherwise with `git` (askpass).
5. `onCreateCommand`, then `postCreateCommand` (first start only; marked in `~/.local/state/hangar/created`).
6. Run the materializer (agent configs, MCP, skills); write `/run/hangar/materialized.json`.
7. `postStartCommand` (every start).
8. Start each requested runtime (and the ones it `requires`), binding `0.0.0.0:<port>` inside the environment.
9. Report `ready` once every runtime's health check passes; keep supervising them.

User steps run as `remoteUser`. When init is not root (restricted platforms), everything runs as the
current user and root-only runtimes such as `sshd` are skipped with a message.

**Status.** Providers read `/run/hangar/bootstrap.json` to map state: `running` → `bootstrapping`
(phase = step), `ready` → `ready`, `failed` → `failed` with the step and last log lines in `message`.
A ready report with any runtime `healthy: false` (one crash-looping after it first came up) is
`ready` with `phase: "degraded"` and a message naming the runtimes and their last log line: the state
stays `ready` so connect keeps working for the healthy ones. Providers read the report while ready too.

**Busy signal.** The idle reaper must not stop an environment while an agent works for a user who has
closed their laptop. Init creates `/run/hangar/activity/` (owned by `remoteUser`) and gives every
runtime `HANGAR_ACTIVITY_FILE=/run/hangar/activity/<runtime>`. A runtime doing work on a user's behalf
touches that file at least every 60 s; init stats the directory every 30 s and records the newest
mtime as `activeAt` in bootstrap.json. Providers report `lastActiveAt` as the later of the container's
start and `activeAt`. Runtimes that never touch the file count only client traffic, as before.

**Persistence.** `workspaceFolder` and the user's home directory live on the environment's disk,
which survives a stop unless the spec sets `lifecycle.persistent: false` (then the disk is wiped on
stop). Persistence is the default because an idle stop must not destroy the workspace or a harness's
state in the home directory (T3 Code's thread database, for one); `/run/hangar` is always fresh.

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
the broker so the idle reaper knows the environment is in use (see the busy signal for work that
continues after the client leaves).

**Gateway verdicts.** Responses the gateway writes itself carry `X-Hangar-Gateway` (exposed to browser
clients through `Access-Control-Expose-Headers`): `token-rejected` on a 401 for a missing, expired,
tampered or mismatched token, and `upstream-unavailable` on a 502 when the runtime's port does not
answer (typically a stopped environment). A client that sees the first connects again for a fresh
token; the second, starts the environment and connects again (a restart can change the upstream, so
old tokens never revive). A response without the header came from the app.

`ssh` endpoints are passed through: providers sign short-lived user certificates with the operator CA.

## Lifecycle, problems and recovery

`lifecycle.idleTimeout` stops an environment and `lifecycle.ttl` deletes it and its disk; both run
from the last activity, so `idleTimeout: 2h, ttl: 14d` means "stopped 2 h after you leave, deleted 14
days after you last used it", and `ttl` must be the longer. There is no cap from creation. Activity is
the later of the broker's own record (gateway traffic, connect, start) and the provider's
`lastActiveAt` (the busy signal). The reaper therefore asks the provider's `status` for each candidate
before acting, persists the newer time, and skips the environment when the provider does not answer:
it never stops or deletes on missing information. Policy can default and cap both durations; the
resolved spec shows the effective values.

Unhealthy environments carry two things. `problem` is provider-neutral and stable: a code from a fixed
list, one human line, and whether retrying plausibly helps. `diagnostics` is the provider's evidence
(Kubernetes: a pod summary, events and container logs; Docker: `docker logs`), filled only while the
environment is unhealthy so healthy status stays small, bounded and with secret values redacted.
Harnesses should branch on `problem.code`, never on messages or diagnostics. The codes:

| Code | Meaning | Retryable |
| --- | --- | --- |
| `out_of_memory` | killed at its memory limit | no (one restart is still tried) |
| `out_of_disk` | ephemeral storage or disk full, or evicted for it | no |
| `evicted` | other node pressure or preemption | yes |
| `node_lost` | the node or Docker daemon went away | yes |
| `insufficient_resources` | cannot be scheduled (cpu, memory, gpu) | yes |
| `image_unavailable` | the image cannot be pulled | no |
| `disk_unavailable` | volume pending or not mountable | yes |
| `admission_denied` | rejected by SCC, PodSecurity or a policy webhook | no |
| `quota_exceeded` | the cluster's ResourceQuota or LimitRange (not Hangar's per-user quota) | no |
| `backend_unavailable` | the cluster API or daemon is unreachable | yes |
| `bootstrap_failed` | a clone, hook or materializer step failed: the user's config | no |
| `runtime_crashed` | a runtime keeps exiting (the environment is `ready`, `degraded`) | yes |
| `environment_crashed` | the main container or init exited unexpectedly | yes |
| `unknown` | nothing more specific applies | no (one restart is tried) |

**Recovery.** The broker records what the user asked for (`desiredState`: running after create and
start, stopped after stop or an idle stop, deleted). Every 15 s it checks environments meant to run;
one that reports `failed`, `stopped`, or `degraded` for over 90 s is restarted (stop then start, with
secrets re-resolved), at 0 s, 30 s, 2 min and 10 min after it was first seen down. Retryable problems
get four attempts, `out_of_memory`, `environment_crashed` and `unknown` at least one, and deterministic
ones (`bootstrap_failed`, `image_unavailable`, `admission_denied`, `quota_exceeded`, `out_of_disk`)
none: the next attempt would fail the same way. Fifteen minutes of healthy `ready` resets the count;
after the last attempt the environment shows `failed` with "gave up". `recovery` on the environment
shows the attempt, and `problem` the cause, while it comes back. Restarts are not user activity, the
reaper leaves an environment alone mid-recovery, and an environment the user stopped is never
recovered. Recovery lives in the broker rather than in providers because only the broker knows intent. A restart
is a provider `stop` then `start`; the kubernetes provider's `start` waits for the old pod to be gone
before creating the new one, so the new pod mounts the disk alone and reads fresh inputs.

## The kubernetes provider

The provider uses plain, namespaced objects only, so anyone who is admin of one namespace (on
OpenShift, anyone who created the project) can run it. There are no CRDs, no controller to install
and no cluster-scoped rights; [`access.ts`](../providers/kubernetes/src/access.ts) lists every verb
it needs, and the broker's provider test checks each one with an access review.

| Object | Name | Lives |
| --- | --- | --- |
| Secret (the **anchor**) | `hangar-<envId>-inputs` | create → delete. Holds inputs.json, the identity, and annotations naming the environment's pod and disk and its desired state (`running`/`stopped`). |
| Pod | `hangar-<envId>`, or a claimed warm pod's own name | start → stop. A bare pod: stop deletes it, start creates a new one. |
| PersistentVolumeClaim | `<pod>-disk` | create → delete, unless `persistent: false` (then an emptyDir). `keepDisk` detaches it instead of deleting it. |
| NetworkPolicy | `hangar-<envId>` | create → delete. Default deny: DNS, the broker, the network profile, and the gateway in. |
| Service | `hangar-<envId>` | first connect → delete. |

**Bare pods, not a controller.** Nothing in the cluster recreates an environment's pod: a pod that is
evicted, finishes or disappears reports `failed` with a retryable problem, and the broker's recovery
(above) starts it again. That is the same path every provider uses, so Kubernetes needs no operator
of its own. Admission rejections (quota, SCC, PodSecurity) are kept on the anchor and explained by
status; an RBAC denial fails the call, since it is the operator's to fix.

**Warm pools.** `warmPools` names templates and a pool size. The provider keeps that many idle pods
per template and pod shape, each with its own disk when the template is persistent, under a pool
NetworkPolicy. A create claims the oldest ready one by relabelling the pod and its disk, a patch that
carries the pod's `resourceVersion` so two creates cannot win the same pod; the environment's own
NetworkPolicy is written first, so the pod is never unselected. Inputs reach a claimed pod through
`exec`. A miss (no ready pod) falls back to a cold pod, and every create tops the pool up. A stopped
warm environment restarts as an ordinary pod on the same disk.

## Storage volumes

`policy.storage` names volumes; a spec picks one with `customizations.hangar.storage` (lockable, like
any template field). Policy resolves the name into `customizations.hangar.volume`, which no layer can
write (policy replaces it): the volume's `scope`, its `key` (the template name for `template`, the
user for `user`), `size`, `access` (`exclusive` = ReadWriteOnce, `shared` = ReadWriteMany) and storage
`class`. Providers only ever see the resolved volume.

On Kubernetes, a `template` or `user` volume is one PersistentVolumeClaim per volume and key
(`hangar-vol-<name>-<hash(key)>`, labelled `hangar.dev/role=volume`); each environment mounts
`envs/<envId>/workspace` and `envs/<envId>/home` from it. Before starting an environment on an
exclusive volume the provider looks for another environment's live pod carrying the claim in
`hangar.dev/volume`, and refuses with `conflict` naming it. Templates on a shared volume never use warm
pools, whose pods bring a disk of their own. Deleting an environment runs a short cleanup pod (the
bundle image, `rm -rf envs/<envId>/`) and keeps the claim: shared volumes outlive their environments,
and operators remove them. `scope: environment` is an ordinary per-environment disk with the volume's
size, class and access. A volume implies persistence, so `lifecycle.persistent: false` with a volume is
`invalid_spec`. Providers whose disks are per environment (docker, ssh, devpod) refuse shared scopes
with `unsupported_field` rather than quietly giving each environment its own disk.

## Snapshots and resume

When policy sets `snapshots.enabled`, every environment keeps a small snapshot of what a fresh disk
cannot rebuild, and a deleted environment can be resumed from it. Policy resolves
`customizations.hangar.snapshots` (`interval`, `maxSize`) into the spec; no layer can set it.

**What a snapshot holds** (a tar.gz, built by the bundle): the paths runtimes declare in their
manifest's `state` (t3-server: `~/.t3`), the session directories of the spec's agent CLIs
(`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.local/share/opencode`), any extra
`customizations.hangar.state` paths, and the repo's uncommitted work as a git bundle: the working tree
committed onto HEAD through a temporary index (the user's index, branches and refs are untouched), plus
every commit not on a remote. Links and devices are skipped; an archive over `maxSize` is not taken.

**When.** On every stop: init stops the runtimes first, so their state is at rest, then uploads within
20 s (providers allow 40 s to stop when snapshots are on). And every `interval` while the environment
saw activity since the last one, so a crash loses little and idle environments cost nothing.

**Where.** The bundle uploads with the environment's own credential (`PUT /v1/environment/snapshot`),
the same one it uses for forge tokens; with snapshots on, every environment gets one. The broker keeps
metadata in its database and archives in `snapshots.store` in broker.yaml: a directory (default
`<dataDir>/snapshots`) or S3 and S3-compatible stores (MinIO, Ceph RGW), signed with SigV4 and keyed
`<prefix><owner-hash>/<envId>/<id>.tar.gz`. Each upload trims the environment to its newest `keep`.
The reaper deletes snapshots older than `retention` of environments that no longer exist. Deleting an
environment leaves its credential able to do one thing, upload the snapshot taken as it shuts down; it
reads no forge tokens.

**Resume.** `POST /v1/environments/{id}:resume` starts a stopped environment. For a deleted one it
creates a new environment with the same template, repo, runtimes, labels and provider, restoring the
newest snapshot (or `{ "snapshot": "<id>" }`); the request is idempotent. `restoreFrom` on create does
the same for any of the user's snapshots. Bootstrap's `restore` step runs on a fresh disk only, after
the clone and before hooks, the materializer and runtimes: state paths still declared are put back,
then the branch is set to the snapshot's commit and the working tree restored, changes left
uncommitted. If the snapshot's base commit is gone from the remote (a force-push), the git bundle is
kept at `~/.local/state/hangar/unrestored-wip.bundle` instead.

## Zones

A zone is capacity an environment requests beyond its own pod, to deploy into, load-test and debug in:
a Kubernetes namespace, a Docker network for compose apps, or whatever a zone plugin builds (VMs, Android
devices). Three layers decide, and none can grant itself more:

| Layer | Says |
| --- | --- |
| Template (`customizations.hangar.zones`) | The ceiling: which kinds, and the most CPU, memory, units (`devices`, `vms`) and zones an environment of this kind may hold. Later layers can only narrow it; a template without zones gives none. Past the ceiling a request is denied, not approved. |
| Policy (`zones`) | Default deny (or `default: allow`, one allow-all rule). Rules match users and templates (globs) and list targets: `dynamic` (a namespace made for the zone), `fixed` (a named, existing namespace, optionally `exclusive`) or `any`. A target may list the `kinds` it covers and the `provider` that builds them. Each target has a quota and a count per environment; each rule a budget across its live zones, `approval` (`none`, `above-quota`, `always`), `approvers`, and an optional `maxLifetime`. |
| The agent | Asks, with a reason, through `hangar-zone` in the environment (the environment credential, `/v1/environment/zones`). |

**Grant or ask.** Within the target's quota, the count, the rule's budget and its lifetime, a request
is granted at once and provisioned. Past them it waits for an approver (the rule's, policy's, or an
admin; not the environment's owner, unless the rule sets `ownerMayApprove`, for agents that should ask
their own human before they grow) for `approvalTimeout`, then expires. Resizes and extensions follow the
same rules: within limits immediately, beyond them for an approver, for exactly that growth. Declaring
`duration` up front gets long work approved before it starts.

**Lifetime.** A zone follows its environment: deleting the environment releases its zones first, and an
environment that is no longer meant to run (stopped by the user or the idle reaper) releases them,
except zones `touch`ed to outlive it for an unattended job. `maxLifetime` is a checkpoint, not a
kill: `agentResponse` before it the zone enters `checkpoint` and the agent must `extend` (granted
within `maxLifetime` from creation, otherwise sent to an approver on the approver's clock,
`approvalResponse`) or release it. Silence from the agent at the deadline, or from the approver past
theirs, releases the zone: nobody is watching it. The broker's reaper runs all of this.

**Apps, and the promise.** A zone holds apps, and the interface is the same on every provider:
`deploy <app>` (create or update), `apps`, `logs <app>`, `remove <app>`, through `hangar-zone`, the
environment's `/v1/environment/zones/{id}/apps` or the owner's `/v1/environments/{env}/zones/{id}/apps`.
Hangar is the only writer in a zone: it applies everything an app deploys and records it, and the
zone's own credentials can read, follow logs, exec and port-forward, but not write. So Hangar knows
every object there is, and removing an app, or releasing the zone, removes exactly those, and nothing
else, in a shared namespace as in one of the zone's own. A redeploy removes what the new manifest no
longer lists. Hangar also holds the zone to its size: before applying an app it adds up every app's
container limits times replicas and refuses one that does not fit (kinds whose size a manifest cannot
state, DaemonSets and autoscalers, are refused). Apps may not bring the zone's access, limits or network
policy (RBAC, quotas, limit ranges, NetworkPolicies), cluster-scoped objects, or another namespace.

**On Kubernetes** (`zones` in the provider config), a zone is a `namespace` and an app is Kubernetes
manifests (YAML; `helm template … | hangar-zone deploy` works). A dynamic zone is a namespace
`hangar-z-<id>` with Pod Security `baseline` (`zones.dynamic: namespace`, which needs a ClusterRole that
creates namespaces and works in them, or `projectrequest`, OpenShift's self-provisioning, which needs
none); a fixed zone uses one of `zones.fixedNamespaces`, where the provider is admin. The zone gets a
ServiceAccount with a read-and-debug Role, a default-deny NetworkPolicy that lets in the zone's own pods
and the environment's pod, and, in the environment's namespace, an extra NetworkPolicy giving the
environment's pod egress to the zone and `zones.apiServerEgress`. Hangar applies objects with
server-side apply (field manager `hangar`), into the zone's namespace, labelled with the zone and app
(pod templates too, so the zone's NetworkPolicy always selects them, and
`app.kubernetes.io/part-of: zone-<id>`, so the OpenShift console groups the zone as one application);
containers without resources get `zones.containerDefaults`. Each app's inventory is a ConfigMap in the
zone, written before anything is applied. A ResourceQuota of the zone's size is a backstop where the
provider may create one; namespace admins may not, so in a fixed namespace the size is Hangar's check
alone. Credentials are a kubeconfig with a TokenRequest token (`tokenTtlSeconds`).

**On Docker and Podman**, a zone is `compose`: a network of its own that the environment's container
joins, and an app is a compose file, brought up as the compose project `<prefix>-z-<id>-<app>` and
brought down with `compose down -v`. Services reach each other, and the environment reaches them, by
name. Compose files are checked first: no published ports, host paths, privileged mode, host
namespaces, capabilities, devices or builds; named volumes only. Each service is capped (default
0.25 CPU and 256 MB), and the sum is held to the zone's size.

Providers without zones say so in `capabilities` (`zoneKinds: []`) and refuse the zone verbs.

**Zone providers, and any environment.** Zones are not tied to the provider that runs the environment.
The broker's candidates for a zone are the environment's own provider, then `zoneProviders` from
`broker.yaml` (plugins that speak only the zone verbs), then the other shared providers that build zones;
the policy target's `provider` picks one by name. So an SSH or Docker environment can have a Kubernetes
namespace, and any environment a VM or a device from a lab. The zone row records which provider built it,
and every later verb (deploy, credentials, release) goes there. `zoneCreate` tells the provider whether
the environment is its own (`env.local`): the Kubernetes provider opens the environment pod's egress to
the zone only then; an environment elsewhere reaches the zone through `zones.apiServer` with its
kubeconfig (`kubectl port-forward` for services). Kinds are open names a provider advertises with
`zoneKindInfo` (whether they hold apps, their units and options); sizes count CPU, memory, pods and named
units, and the template ceiling, target quota and rule budget hold each one. A provider that answers
`zoneCreate` with `provisioning` is followed with `zoneStatus` (on each look and each reaper pass) until
it is ready, failed or gone. Plugin credentials are `{ kind: "env", env, files }`, which `hangar-zone
connect` writes under `~/.hangar/zones/<id>/`. Kinds without apps have no app verbs; releasing gives the
zone back, and that is the promise. Writing one: [zone-plugins.md](zone-plugins.md).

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

## Forge credentials

Users connect forge accounts (the operator's `forges`) in the console, and environments get fresh
tokens for them without anyone signing in inside the environment.

**Connecting.** `POST /v1/forges/{host}/oauth:start` stores a random state and PKCE verifier (hashed
and encrypted, ten minutes, single use) with the user, and sets an HttpOnly cookie on the callback path
that binds the flow to this browser; the forge redirects to `GET /v1/oauth/callback`, which needs both,
exchanges the code, asks the forge who the token belongs to, and redirects to the console. The cookie
stops an attacker from completing their own authorize link in a victim's browser. A personal access
token (`PUT /v1/forges/{host}/token`) is checked against the forge's user API first. Disconnect revokes
an OAuth grant at the forge; a personal token is the user's to revoke.

**Freshness.** A broker loop refreshes OAuth tokens within ten minutes of expiry, single-flight per
account in each replica and under a one-minute lease in the database across replicas (GitLab rotates
refresh tokens, so two concurrent refreshes would revoke each other). A failed refresh is shown as
`error` and audited once; the account stays connected until its token expires.

**Delivery.** At create the broker mints `hgv_…` for the environment, stores only its hash, rotates it
at every start (recovery restarts included) and clears it on delete. It reads one thing:
`GET /v1/environment/forge-tokens`, the owner's unexpired tokens for configured hosts that policy's
`forges.allow` and the spec's `customizations.hangar.forges` (when set) both allow, rate-limited per
environment. Inside, the credential agent fetches at start, every five minutes and two minutes before
the earliest expiry, and atomically rewrites, on tmpfs and private to `remoteUser`: gh's
`/run/hangar/forge/gh/hosts.yml`, glab's `/run/hangar/forge/glab/config.yml`, and the token file
`/opt/hangar/bin/git-credential-hangar` answers `get` from (https only). Runtimes and hooks get
`GH_CONFIG_DIR`, `GLAB_CONFIG_DIR` and git config through `GIT_CONFIG_COUNT` (a helper per host, plus an
include the agent rewrites for hosts connected later); as root, `/etc/gitconfig` includes the same file
and `/etc/profile.d/hangar.sh` exports the directories. `GH_TOKEN` and `GITLAB_TOKEN` are deliberately
not set: they would override a harness's own per-host settings and cover a single host. Nothing goes to
the persistent disk. When the broker is unreachable the agent keeps the last good files, retries with
backoff and notes it in bootstrap.json's `forge`. Cloning (the bootstrap clone and the broker's read of
a repo's devcontainer file) uses the owner's forge account for the repo's host first, then a per-user
credential named by the hostname.

**Network.** Environments must reach `environmentBrokerUrl` (default `publicUrl`). The kubernetes
provider adds `brokerEgress` CIDRs to every environment's NetworkPolicy; for user clusters the broker
adds an IP-literal `environmentBrokerUrl` itself.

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
