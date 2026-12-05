# Architecture

This page records the contracts between Islet's components: what each one may assume about the
others. The wire types live in [`packages/protocol`](../packages/protocol/src); this page explains
the parts types cannot carry.

```
harness ──Islet protocol──▶ broker ──provider protocol──▶ provider ──▶ environment
   │                           │ mints JWT                                ▲
   └──────── ws ─────────▶ gateway ──────── proxies to the runtime port ──┘
```

## Packages

| Path | Role |
| --- | --- |
| `packages/protocol` | Zod schemas for every wire message. No runtime logic beyond `IsletError`. |
| `packages/core` | JSONC parsing, the four-layer resolver, `specHash`, policy checks, secret resolution, and the control runtime's framing and client. |
| `packages/provider-kit` | CLI and HTTP transports, provider clients, the conformance suite. |
| `packages/pricing` | Price sheets (the bundled one and the live interface), estimates for a spec and its pause levels, and the ledger's arithmetic. See [Cost](#cost). |
| `packages/telemetry` | The one logger, the scrubber that decides what leaves (secrets and personal data), tracing, metrics, and the leak-test fixtures. See [Observability](#observability). |
| `packages/bundle` | What runs inside an environment: init (`islet environment boot`), bootstrap, the materializer, the control runtime (`islet environment control`), `islet package` and `islet zone`, runtime manifests, and the bundle build (which compiles the slim CLI into the bundle's one program). |
| `providers/*` | One package per backend: `memory`, `docker`, `ssh`, `kubernetes`, `devpod`. |
| `apps/broker` | The Islet API, accounts, template catalog, user-defined providers, policy, audit log, idle reaper, the gateway, and serving the web console. |
| `packages/sdk` | `@islet/sdk`, the TypeScript SDK: generated types and operations, a hand-written layer, and webhook verification. See [The API document and the SDKs](#the-api-document-and-the-sdks). |
| `sdks/python`, `sdks/terraform` | The Python SDK (`islet-sdk`, standard library only) and the `islet/islet` Terraform provider (Go). |
| `examples/webhooks` | Webhook receivers in TypeScript, Python and Go that check the signature, run by its test against a broker. |
| `apps/site` | The docs (`/docs`) and cloud mode's landing page (`/`), built to static files beside the console. See [The public site and the docs](#the-public-site-and-the-docs). |
| `apps/cli` | The one `islet` binary: the command tree and its registry, `server start` (broker and gateway), `gateway start`, `provider serve <kind>`, `airgap`, and its builds (one executable per platform, and the slim one the bundle ships). See [The CLI](#the-cli). |

Everything runs on Bun (see [Runtime](#runtime-bun)).

## Resolution

The broker resolves a request into one spec before any provider sees it: operator defaults, then the
template, then the repo's devcontainer file, then per-user overrides, then the request's own fields
(repo and runtimes). Locked fields are checked against the template layer; policy runs on the result.
Providers receive only the resolved spec and its `specHash`. `customizations.islet.runtimes` unions across
the layers, except that the request's list replaces it (a console's picker turns a template's runtime off);
see [Runtimes](#runtimes).

Lifecycle hooks from several layers are merged into the devcontainer object form with keys like
`1-template` and `2-repo`. The devcontainer spec runs object-form commands in parallel; Islet's
bootstrap runs them **in key order**, because a template's hook must finish before the repo's.

## Runtimes

A runtime is a process the bundle supervises in the environment, described by
`/opt/islet/runtimes/<name>/runtime.json` (`RuntimeManifest`: kind, port, start command, `root`, health,
`requires`, snapshot `state`, and `always`). The built-in ones:

| Runtime | Kind, port | Root | Components it ships | Notes |
| --- | --- | --- | --- | --- |
| `control` | ws, 7022 | no | none | `always`: in every environment, first; `connect` lists it only when asked for by name (islet shell, run, ssh). `islet environment control` serves it (next.md section 3) |
| `agents` | none | no | node and the agent CLIs | the default set; MCP, skills and instructions are materialized for them |
| `t3-server` | ws, 3773 | no | t3 (and the agents') | opt-in; requires agents |
| `code-server` | ws, 13337 | no | code-server (carries its own Node) | opt-in; VS Code at `<envId>--code-server.<suffix>`, opened on the workspace, `--auth none` behind the gateway |
| `sshd` | ssh, 2222 | yes | none (the image's OpenSSH) | skipped with a reason where the entrypoint is not root |
| `echo` | ws, 8080 | no | none | tests; hidden from consoles |

**Choosing.** `chosenRuntimes` (core) gives `control` first, then the resolved spec's runtimes, or the
default set when no layer names any: `agents`, narrowed to what the broker offers and policy allows (control
alone when that leaves nothing).

An empty list means one thing per layer. In a template, a repo's config or a spec given whole,
`customizations.islet.runtimes: []` is a choice: control alone. In a create request, `runtimes: []` (or
none) makes no choice: the template and repo decide, and the default set runs if they don't. A request asks
for control alone with `runtimes: ["control"]` (`islet new --runtime control`), and any list it gives
replaces what the template and repo chose. A runtime named by two layers must meet both version ranges, joined (`>=0.1 >=0.2`), and the
broker checks every range against what it offers with the rules bootstrap uses (core's `satisfies`). The broker sends that list to the provider, so the provider publishes control's port like any
runtime's, and stores it as the environment's `runtimes`. Bootstrap also starts every `always` runtime when a
provider called directly does not name it, and the docker provider publishes control's port regardless.
A name the broker does not offer is refused with the ones it does (`invalid_spec`, path `runtimes`).
Policy's `runtimes.allow` never applies to control.

**What the broker offers.** Its config's `runtimes`, else the runtimes in `bundleManifest` (the built
bundle's `manifest.json`, which lists each runtime's kind, version, description, `root`, `requires` and
`size`: the bytes of its own components, so t3-server's leaves out the agents it requires), else a
built-in list. A hand-written list that leaves out `root`, `always` or `hidden` gets the built-in runtimes'
values by name (sshd needs root). `hello` passes them on, marking `always`,
`default` and `root`, for consoles' pickers.

**Root.** Capabilities say whether the entrypoint is root (`root`, absent meaning yes; Kubernetes
restricted says no). `unmetFields` reports a runtime the broker marks `root` (sshd) where it is not, so
`specs:check` shows it and a create is refused before the provider is asked. Where a provider cannot know,
bootstrap skips it: bootstrap.json's `skipped` and the ready message say why (`it needs root, and this
environment's entrypoint runs as uid 1000`).

**What runs.** A ready environment's status carries `running` (each started runtime, its kind and health)
and `skipped`, from bootstrap.json, through every provider; the console lists them. `connect` lists every
started runtime except the `always` ones.

**Upgrade notes (phase 2d).** A create that names no runtime now runs `agents`, where it ran none before;
the broker falls back to what it offers and policy allows (control alone when that leaves nothing). T3 Code
is no longer started unless a template or the create asks for it. Every environment runs control, so the
docker provider refuses Docker's host network for every environment (it published no ports for ws runtimes
before, and control needs one); map such a profile to a bridge network.


## The bundle contract (provider ↔ environment)

A provider that runs images unchanged makes the bundle available at `/opt/islet` (read-only) and
mounts a tmpfs at `/run/islet`. It then runs `/opt/islet/bin/islet environment boot` as the
container's entrypoint, as root when the backend allows it.

```
/opt/islet/
  bin/islet            POSIX sh: runs `lib/islet` with its arguments; as PID 1 with `environment boot`, it
                        stays in front of init to reap orphans and forward signals
  bin/git-credential-islet         POSIX sh
  lib/islet            POSIX sh: runs platform/linux-<x64|arm64>/islet for this machine (uname -m), after
                        checking for glibc's loader and moving BUN_OPTIONS, BUN_BE_BUN and NODE_OPTIONS aside
  platform/<p>/islet   the slim build of the islet CLI (no server, gateway, provider or airgap): init
                        (`environment boot`), bootstrap, the materializer, `package`, `zone`, the echo
                        runtime (`environment echo`) and the user commands, compiled with bun build
                        --compile: no Node or Bun in the image (about 110 MB each)
  lib/components.sh     detects components in the image and copies the missing ones (below)
  runtimes/<name>/runtime.json   RuntimeManifest, plus that runtime's files
  tools/bin/            gh and glab (image builds)
  components.json       name, version, digest, size, bins and detection rule of each component
  components/<name>/    node, t3, claude-code, codex, opencode, python, uv, code-server
  source.txt            a digest of the sources it was built from (tests refuse a stale bundle with it)
```

**Core and components.** The core (the program, about 105 MB, plus a few MB) is what every environment
needs. The program reads no `.env` or `bunfig.toml` from where it runs, and lib/islet starts it without
the image's `BUN_OPTIONS`, `BUN_BE_BUN` and `NODE_OPTIONS` (a preload, or Bun itself instead of init), which
it hands back as `ISLET_IMAGE_<name>` for the program to put back for the hooks, runtimes and shells it
starts. x64 is Bun's baseline build, so CPUs without AVX2 run it. The program needs glibc 2.17 or later
(`libc`, `libpthread`, `libdl`, `libm`); lib/islet says so when the loader is missing (musl images, such
as Alpine, are not supported yet). The bundle tree (`bundleDir`) carries both programs; the bundle image is
one image per platform under one tag (linux/amd64 and linux/arm64, built with `docker buildx`; a Docker
without buildx or the containerd image store builds its own platform's, and `--platform` picks one), each
with its own program only, so Kubernetes and Docker's volume copy one program, and nothing asks `uname` while
copying (it lies under emulation). The components are linux-x64 builds, so the arm64 image carries the
core alone (no components, no gh or glab) and an arm64 environment takes its tools from its image; the arm64
image has been built and inspected but not run on arm64 hardware. Everything else is a component: Node (for the agent CLIs), T3 Code's self-contained linux-x64 server, each agent CLI (npm installs, one directory
each), CPython (python-build-standalone `install_only`, with `python`, `pip` and `venv`) and uv (static
musl). All are on by default and recorded in `manifest.json` with the core's and each component's size.
`--agents` narrows the agents, `--no-agents` drops them and Node with them, `--no-python` drops python and uv. T3 Code
comes from one of three sources, recorded with the archive's sha256: `--t3-archive <t3-<v>-linux-x64.tar.gz>`
(a prebuilt archive, e.g. an air-gapped mirror; checked against a `SHA256SUMS` beside it when there is
one), `--t3-from <checkout>` (runs that checkout's own `build-cli-archive.ts`), or `--t3 <npm range>`
(default `latest`: the GitHub release's archive, checked against its `SHA256SUMS`). `--no-t3` leaves the
runtime out; the broker's `runtimes` must then not list it (with `bundleManifest` it does not).
`--code-server` adds code-server's pinned standalone release (about 740 MB: it carries its own Node 24, built
for glibc 2.28) and the code-server runtime; it is off by default, as its manifest is then left out.
Every build records `source` in `manifest.json` and `source.txt`: a digest of the files the program is
compiled from, as Bun's bundler resolves them from `apps/cli/src/environment-bin.ts` (repository files by
content, dependencies by their resolved path, which names the version), plus the runtimes and the build that
lays the bundle out; and the options it was built with. Tests that run
`packages/bundle/dist` compare it with the tree and name the runtimes they need, failing with the command
that rebuilds it. For a bundle image they check the one Docker holds, and say nothing was checked when the
image was imported into a cluster alone.

**Image first, bundle as fallback.** A plain `debian:bookworm-slim` must work, but an image built with
everything it needs should not get a second copy of it. An environment needs python and uv always.
A runtime's components ship only when it is requested: t3 with t3-server, code-server with code-server, the
agent CLIs with the agents runtime (which t3-server requires), narrowed by `customizations.islet.agents`, and
node with any agent CLI (they run on it). Islet's own program needs none of them.
Kubernetes copies nothing else into the pod (requested runtimes are part of the pod shape, so a warm pool
serves one runtime set); Docker hides the rest of the mounted bundle behind empty mounts. Bootstrap's `components` step runs `components.sh detect` as `remoteUser`, with the login
shell's PATH added to the container's and the bundle's own dirs left out, and takes the image's copy when
its `--version` fits the component's range: node `>=22.18`, python `>=3.10`,
t3 the runtime request's version or else the bundle's, anything else at any version. Otherwise it takes
the bundle's. The choice per component (`source: image | bundle | missing`, version, path) is in
bootstrap.json's `components`, which `islet package doctor` prints. PATH is the image's own dirs first, then the bundle bins it lacks, then
`tools/bin` and the core's `bin` (`islet package`); t3 and code-server stay off PATH (their runtimes get `ISLET_T3` and `ISLET_CODE_SERVER`). An image copy at an incompatible version
stays first on PATH for the user's shell (it is their image) while init and the runtimes use the bundle's
by absolute path; the component's `note` says so. A template can force one side with
`customizations.islet.tools: { python: "bundle" }` (the bundle's goes ahead of the image's on PATH) or
`"image"` (the image's at any version); the field merges per key across layers and policy ignores it.
Python needs nothing at runtime: uv finds whichever `python3` is on PATH, and pip and uv read
`islet package`'s configs through the same env vars as an image's own.

**What each provider delivers.** Docker bind-mounts `bundleDir` read-only, or copies `bundleImage` into
a volume once per host per image id; either way nothing is copied per environment and only detection and
PATH apply. Kubernetes copies into an emptyDir for every pod, so it copies only what is missing: the
`islet-probe` init container runs `components.sh detect` in the environment's own image, with the main
container's securityContext, user and env, and writes `/mnt/islet/.image`; `islet-bundle` then copies
the core and only the components that probe did not find at a compatible version (or that `tools` forces
to the bundle), and logs which. An image with everything gets the core only. The script is part of the
pod shape hash, so changing it rolls new pod templates; `bundleCopyCommand` still replaces the copy, and a
bundle without `components.txt` is copied whole. An image without `/bin/sh` fails at the probe with that
reason (phase `bundle`): init, hooks and the readiness probe need a shell anyway. The ssh provider
runs Docker on each host with the same `bundleDir` or `bundleImage`, so the Docker rule applies; devpod
installs the bundle as a Dev Container Feature at image build, so there is nothing to copy at start.

**Inputs.** init (`islet environment boot`) waits for `/run/islet/inputs.json` (or the path in `ISLET_INPUTS`):

```jsonc
{
  "envId": "env-7f3a",
  "owner": "alice",
  "spec": { /* resolved spec */ },
  "runtimes": [{ "name": "t3-server", "version": ">=0.0.40" }],
  "secrets": { "llm-key": "…" },           // values; written to /run/islet/secrets/<name> mode 0400
  "git": { "username": "oauth2", "secret": "gitlab-token" },  // optional: which secret clones the repo
  "assertion": { "issuer": "https://islet.internal", "jwksUrl": "https://islet.internal/.well-known/jwks.json" },  // optional
  "islet": { "url": "https://islet.internal", "token": "islv_…" },  // optional: the environment's credential for its forge and Artifactory tokens
  "telemetry": { "traceparent": "00-…-…-01", "otlpEndpoint": "http://otel.internal:4318" }  // optional: the trace bootstrap continues, and where it sends spans
}
```

On Docker the provider writes it with `docker exec -i <c> sh -c 'umask 077; cat > /run/islet/inputs.json'`
after the container starts; on Kubernetes it is a mounted Secret. Init deletes `secrets` from the file
after writing them out, so on Docker the only copies are the per-secret files on tmpfs. On Kubernetes
the inputs file is a read-only Secret mount, so init leaves it in place and the Secret object (in
etcd) remains the platform's copy; protect it with RBAC and etcd encryption like any other Secret.

**Steps**, each recorded in `/run/islet/bootstrap.json` (`BootstrapReport`) with logs under `/run/islet/logs/`:

1. Write secrets to `/run/islet/secrets/<name>` and export env vars that reference them.
2. Ensure `remoteUser` exists (append to `/etc/passwd` if needed) and owns the persistent paths.
3. Components: take each tool from the image when it is compatible, else from the bundle (above); write `components`.
4. Packages: trust the operator's CA, write the OS-package sudo rule when policy allows it, and islet package's config (see [Artifactory](#artifactory-and-package-sources)).
5. Start the credential agent when inputs carry `islet` (see [Forge credentials](#forge-credentials)); it never fails bootstrap. Then write every package manager's config.
6. Clone `repo` at `ref` into `workspaceFolder` unless the disk already has it: with the agent's git helper when it has a token for the repo's host, otherwise with `git` (askpass).
7. `onCreateCommand`, then `postCreateCommand` (first start only; marked in `~/.local/state/islet/created`).
8. Run the materializer (agent configs, MCP, skills, instructions); write `/run/islet/materialized.json`.
9. `postStartCommand` (every start).
10. Start control, then each requested runtime (and the ones it `requires`), binding `0.0.0.0:<port>` inside the environment.
11. Report `ready` once every runtime's health check passes; keep supervising them.

Each step's own output (and the commands it runs) goes to its step log, plain text for a person to read
through bootstrap.json and status. init's own lines on stdout are `islet: …` sentences for the person whose
environment it is (docker logs, kubectl logs, provider diagnostics): every value the environment was given
is redacted from them, and nothing else is scrubbed, since they never leave the environment. A failing
runtime's or command's output stays in the step log and the report; it is never part of init's lines or spans.

With `telemetry` in inputs, init loads the OpenTelemetry SDK and runs every step as a `bootstrap <step>` span
under the inputs' traceparent (on a later boot of the same container, a new trace linked to it), and records
`islet_bootstrap_step_duration_seconds` once. Both go only to `telemetry.otlpEndpoint`: OTEL_* variables in
the image are the user's, removed from init's own process before the SDK starts (hooks and runtimes still get
them), and the sampler, headers and timeouts are Islet's. Spans are flushed once bootstrap ends and at stop,
each time for at most a second, so an unreachable collector never delays a boot or a stop. Without the field
nothing is loaded and nothing is sent. The endpoint must be reachable from inside environments: on
Kubernetes, add it to the provider's `brokerEgress` (the broker adds an IP-literal endpoint itself for user
clusters); on Docker, an environment on a `none` network cannot reach it.

User steps run as `remoteUser`. When init is not root (restricted platforms), everything runs as the
current user and root-only runtimes such as `sshd` are skipped, recorded in bootstrap.json's `skipped` with the
reason.

**Status.** Providers read `/run/islet/bootstrap.json` to map state: `running` → `bootstrapping`
(phase = step), `ready` → `ready`, `failed` → `failed` with the step and last log lines in `message`.
A ready report with any runtime `healthy: false` (one crash-looping after it first came up) is
`ready` with `phase: "degraded"` and a message naming the runtimes and their last log line: the state
stays `ready` so connect keeps working for the healthy ones. Providers read the report while ready too.

**Busy signal.** The idle reaper must not pause an environment while an agent works for a user who has
closed their laptop. Init creates `/run/islet/activity/` (owned by `remoteUser`) and gives every
runtime `ISLET_ACTIVITY_FILE=/run/islet/activity/<runtime>`. A runtime doing work on a user's behalf
touches that file at least every 60 s; init stats the directory every 30 s and records the newest
mtime as `activeAt` in bootstrap.json. Providers report `lastActiveAt` as the later of the container's
start and `activeAt`. Runtimes that never touch the file count only client traffic, as before.

**Persistence.** `workspaceFolder` and the user's home directory live on the environment's disk,
which survives a pause unless the spec sets `lifecycle.persistent: false` (then the disk is wiped on
pause). Persistence is the default because an idle pause must not destroy the workspace or a harness's
state in the home directory (T3 Code's thread database, for one); `/run/islet` is always fresh.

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
| `gw` | only for a registered gateway (below): its id |

and returns a gateway URL with that token. The gateway is stateless: it verifies the JWT against the
broker's JWKS (`/.well-known/jwks.json`) and proxies HTTP and WebSocket traffic to `upstream`.

**Routing.** With `gatewayHostSuffix` set, URLs are `https://<envId>--<runtime>.<suffix>/` and the path
passes through unchanged. This is the form harnesses should use: T3 Code's client, for one, always
connects to `/ws` at the origin's root, so it cannot live under a path prefix. Without a host suffix,
URLs are `https://<gateway>/e/<envId>/<runtime>/` and the prefix is stripped. envIds never contain
`--`, so the host split is unambiguous. With a suffix, the path form stays for programs only: it takes a token
in `Authorization` or `X-Islet-Token`, never the query or a cookie, so no browser opens a page there (see
"Cookies across origins"); the broker hands out host URLs, and dials the path form itself (`gatewayInternalUrl`).

**Tokens.** The gateway accepts `Authorization: Bearer`, `X-Islet-Token`, `?islet_token=` (then sets
an HttpOnly cookie and strips the parameter) and that cookie, and uses the first one that verifies.
A harness whose app needs its own `Authorization` header sends the Islet token another way; the
app's header then passes through untouched.

**Identity upstream.** The gateway strips any client-sent `X-Islet-*` headers, then sets
`X-Islet-Assertion: <the verified JWT>` and `X-Islet-User: <sub>`. The broker hands the environment
its issuer and JWKS URL (`assertion` in create/start, then in inputs; the JWKS is on
`environmentBrokerUrl`, which environments can reach, while the issuer stays `publicUrl`), so an app
inside can verify the assertion itself and trust the gateway's user without a shared secret. Init
passes them to runtimes as `ISLET_ENV_ID`, `ISLET_OWNER`, `ISLET_ASSERTION_ISSUER` and
`ISLET_ASSERTION_JWKS_URL`; T3 Code's `POST /api/auth/islet` checks the assertion's issuer,
audience (envId) and subject (owner) against them and returns a one-time pairing credential. It reports activity to
the broker so the idle reaper knows the environment is in use (see the busy signal for work that
continues after the client leaves).

**Gateway verdicts.** Responses the gateway writes itself carry `X-Islet-Gateway` (exposed to browser
clients through `Access-Control-Expose-Headers`): `token-rejected` on a 401 for a missing, expired,
tampered or mismatched token, and `upstream-unavailable` on a 502 when the runtime's port does not
answer (typically a paused environment). A client that sees the first connects again for a fresh
token; the second, resumes the environment and connects again (a restart can change the upstream, so
old tokens never revive). A preview adds `port-unavailable` (502: the environment answers, nothing listens on
the port). A response without the header came from the app: the gateway strips one an app sends.

**Cookies across origins.** A browser sends the gateway's cookie with any request to its route, including ones
a page on another origin makes it send (a form post, a fetch with credentials, a WebSocket, which CORS never
covers). A request that only the cookie lets in is refused (403) when its `Origin` is another host's and it
changes something: any method but GET, HEAD and OPTIONS, and every upgrade. The `Origin` is compared with the
`Host` the browser sent (which a page cannot choose), never with a client's `X-Forwarded-Host`. Without a host
suffix, where every route is at a path of the gateway's origin, the configured public host (`gatewayUrl`, for a
proxy in front that rewrites `Host`) counts too. With one it never does: the public host is the same site as
every runtime's hostname, and were any page served there (any environment's runtime, opened with its owner's
token), it could change every route with a visitor's cookie; so none is (see "Routing"). Previews of one environment may
call each other (`<envId>--p3000` and `<envId>--p8080`). A token sent in a header or the query is the page's
own to use and is never checked this way. The gateway answers CORS preflights itself, with credentials only for
a request this check could let through with the cookie (a read from anywhere, a change from the route's own
site); any other origin gets CORS without credentials, enough for a page that sends its own token. Every value of a cookie named `islet_token` is tried, so one set for
the whole host suffix by a page on a sibling host cannot shadow the gateway's.

`ssh` endpoints are passed through: providers sign short-lived user certificates with the operator CA.

**Bring your own gateway.** Someone whose cluster the operator's gateway cannot reach runs a gateway of
their own: `POST /v1/gateways {url, hostSuffix?, org?}` registers it to them (or to an org, by its admins)
and answers once with an `islw_` token (stored as SHA-256) and the command to run,
`ISLET_GATEWAY_TOKEN=… islet gateway start --broker <publicUrl>`. That gateway asks
`GET /v1/gateway/self` who it is, trusts the broker's JWKS and issuer like any gateway, and reports
activity with its token; the broker counts that activity only for environments of providers attached
to it. A user provider names it in `gateway`: the user's own gateways, or an org's they are an owner or
admin of (a plain member's is refused as not there). Once its owner is no longer an admin of that org,
connect through it answers `backend_unavailable`, and leaving the org detaches it; deleting a gateway
detaches it from whatever it served, without telling its owners whose providers those were. Connect
then returns URLs on it (its `url` and `hostSuffix`) and puts its id in the token as `gw`: a registered
gateway accepts only tokens with its own id, and the operator's gateway refuses every token that has
one, so a token handed to one person's gateway opens nothing elsewhere. `:run` dials it too. Previews of
such an environment go through it as well (`:connect p<port>` and every port's `url`), and it takes no
share links: they are redeemed with the gateway secret, which only the operator's gateways hold, so making
a port open to links, making a link and redeeming one are refused for it.
Before connect uses it, `POST /v1/gateways/{id}:check` must work: the broker sends a token it signed
(audience `islet-gateway-check`, which is never an envId, with `gw` and a nonce) to
`<url>/.islet/check`; the gateway verifies it and answers with the nonce keyed by its own token's hash,
which only it and the broker know. Until a check has worked, and after one fails, connect answers
`backend_unavailable` and names the gateway and what to do. Since anyone may register a URL, the check is
no way into the broker's network (`outbound.ts`): a registered URL is an address and a path (no query,
fragment or credentials); the check resolves it and refuses loopback, link-local, private and other
reserved ranges (IPv4 carried in IPv6 included: compatible, mapped and translated) unless broker.yaml's `gateways.allowPrivate` names their CIDR,
connects to the address it checked (no second lookup to rebind), follows no redirect, and reads at most
64 KB. Every failure reads the same to the caller; the broker's log says which by gateway id. The broker's
own dials to a registered gateway (`:run`, its WebSocket form, and the rename pushed to a running
environment) follow the same rule each time, not only at the check: the name is resolved and checked
again, and the dial goes to that address, so a name pointed elsewhere after a check reaches nothing;
whatever answers there, or does not, the caller reads one message. The kubernetes provider's network policy
admits ingress from `userProviders.gateway`, so a cluster behind its own gateway sets that selector to
match it.

## The control runtime

`islet shell`, `islet run` and `islet ssh` work on every provider through one runtime that every
environment has: `control` ([`packages/bundle/src/control`](../packages/bundle/src/control)), port 7022.
The broker adds it to the runtimes of every create (the environment's record keeps what was asked for),
so each provider publishes its port like any other runtime's and the gateway proxies it: no provider
change. Bootstrap starts it first, as `remoteUser` (never root, so it works under OpenShift's restricted
SCC and with an assigned uid that has no passwd entry), whatever else was requested. `:connect` leaves it
out unless asked for it by name (`{ "runtime": "control" }`).

**Who may connect.** The port takes only connections that carry the gateway's assertion
(`X-Islet-Assertion`, which the gateway sets after verifying the client's token): an ES256 JWT the broker
signed, issued by it, for this envId and for runtime `control`. The broker hands environments its public
keys with the assertion settings (`assertion.keys`, then `ISLET_ASSERTION_KEYS`), so the runtime verifies
without reaching the broker; a key it does not have is looked up at the JWKS URL. A token may be scoped by
its `control` claim: `run` opens only runs (the broker's `:run` route mints these), `context` only sets the
name (the broker's rename push), `port` only a tcp channel to the port its runtime names (a preview's token,
whose runtime is `p<port>` instead of `control`); without it, run, shell and tcp; any other value is refused, as is a token
without `exp`. Anything else on the port gets 401, and the runtime's log says so without the token. A
process inside the environment that reaches the port gets no more than a token holder would: it runs as the
same user, so it could start that shell itself.

**Sharing an environment shares its account.** Everyone with the `user` or `admin` role on an environment
runs as its one Linux user. A session id reattaches only for the `sub` that opened it, but that is all:
any of them can read and write another's shell through `/proc` and the PTY, kill its processes, and read
everything on the disk, the owner's secrets included. Share an environment only with people you would give
your login on it to. (next.md section 17 records the question of shares without the control runtime.)

**Protocol.** One WebSocket per session. The first message is a text frame with a JSON `ControlOpen`
(`@islet/protocol`), so nothing the user runs is in a URL:

| `type` | Fields | Opens |
| --- | --- | --- |
| `run` | `argv`, `cwd?` (relative to the workspace), `env?`, `tty: false`, `timeout?` (s) | one command in its own session and process group |
| `shell` | `tty: true`, `cols`, `rows`, `session?`, `offset?` | a login shell on a PTY, or the one `session` names |
| `tcp` | `port` | a byte stream to `127.0.0.1:<port>` (never 7022 itself) |
| `context` | `name`, `version?` | writes `/run/islet/control/name` unless it has a later `version`, then exits (broker only) |

Every later message is a binary frame: one byte of channel, then the payload.

| Byte | Channel | Way | Payload |
| --- | --- | --- | --- |
| 0 | control | to client | JSON: `{ type: "opened", session?, offset?, truncated?, reattachSeconds? }`, `{ type: "error", code, message }`, or `{ type: "dropped", from, offset }` (a shell's client fell behind the ring buffer: that output is gone) |
| 1 | stdin | to runtime | bytes for the process, the terminal or the port; empty closes stdin (a tcp half-close) |
| 2 | stdout | to client | the process's stdout, the terminal's output, or bytes from the port |
| 3 | stderr | to client | the process's stderr (run only; a terminal has one stream) |
| 4 | resize | to runtime | cols, rows: two big-endian uint16 |
| 5 | signal | to runtime | a name: `INT`, `TERM`, `HUP`, `KILL`, `QUIT`, `TSTP`, `CONT`, `WINCH`, `USR1`, `USR2`; to the process group |
| 6 | exit | to client, last | JSON `{ code, signal?, timedOut? }` (a signal as 128 + n); the runtime then closes |

A refusal is an `error` message and a close (4003 for a token that may not open it, 4008 for a limit, 4001
for a shell another client took over). **run** ends with the command, its exit code last; a client that goes
away hangs it up (SIGHUP to the group, SIGKILL 5 s later), and a `timeout` sends SIGTERM, then SIGKILL 5 s
later, and says `timedOut`. **shell** starts the user's login shell (`$SHELL`, else its passwd entry, else
bash or sh) through `setsid -c`, since Bun's terminal does not make the PTY the controlling terminal (without
`setsid` in the image the shell has no job control, and the runtime's log says so). Its output goes through
a 256 KiB ring buffer addressed by byte offset: `opened` says the offset the stream continues from, the client
counts what it receives, and reattaching with `session` and that `offset` within 10 minutes gets the rest and
the same shell (`truncated` when part of it has left the buffer); a shell nobody comes back to is hung up. A
shell that ends while away keeps its exit for the reattach. **tcp** ends when either side closes.

**Limits.** At most 16 shells (attached or waiting), 32 runs, 64 tcp channels and 32 connections that have not
opened anything yet (which get 10 s), and of those at most 8 shells, 16 runs and 32 tcp channels per user;
frames up to 1 MiB; output queued for a slow client pauses its source past 1 MiB. A shell's output cannot be
paused (Bun's terminal has no way to), so it lives only in the ring buffer, and a client that falls further
behind is sent `dropped`, which `islet shell` shows. Input a process or port does not read closes the session
past 8 MiB. A shell's terminal does not say how much input it holds and a WebSocket server cannot stop
reading, so a shell's bound is 64 MiB of input it answered with no output at all (not even the echo; the
terminal's beep at a full line does not count), counted for the shell across every client and reattach: past
it the client is let go and the shell stays, and `islet shell` says the input since was not delivered and
reattaches; past it a second time without output in between, the shell is ended with a line saying so. When
the terminal has ISIG on, its interrupt and suspend keys (read from its settings, Ctrl-C and Ctrl-Z by
default) never count, and behind a backlog they go at once to the terminal's foreground process group as
SIGINT and SIGTSTP, as the terminal would; with ISIG off (a raw-mode program) they are bytes like any other.
The runtime signals only a shell that has not exited, whose process still leads the session it started
(`/proc/<pid>/stat`), and a foreground group in that session, so a reused pid is never signalled (Bun has no
pidfd to hold). So no client can make the runtime hold more than a bounded amount per session (64 MiB for a
shell, a few MiB otherwise).

**Activity.** While a command runs, a shell has a client or a tcp channel moved bytes in the last minute, the
runtime touches `ISLET_ACTIVITY_FILE` every 30 s (and when a session opens), so the busy signal keeps the
idle reaper away even when no bytes cross the gateway; the gateway also counts the bytes it carries as client
traffic.

**The broker's `:run`.** `POST /v1/environments/{id}:run` with `{ argv, cwd?, env?, timeout? }` is
authenticated, resolved and authorized like every environment route, then the broker dials the gateway with a
`run`-scoped token: the response is `application/x-ndjson`, one `RunEvent` per line (`{ channel: "stdout" |
"stderr", data: <base64> }`, then `{ channel: "exit", code, … }`), with stdin closed. Upgraded to a
WebSocket, the same route joins the client to the control runtime through the gateway, so it can send stdin
and signals; it still may only run. A failure before the command starts is an ordinary error response
(a paused environment names `islet resume`; one created before it had a control runtime names how to
recreate it). The streamed output goes no faster than the caller reads it: the broker reads the control
runtime with a WebSocket it can pause, pauses while the response is full, and resumes on drain, so TCP
backpressure reaches the runtime and the command; past 8 MiB queued anyway it hangs the command up and ends
with an error line. The broker dials the gateway at `gatewayInternalUrl` when set (path form), else at
`gatewayUrl`: with host routing a broker often cannot resolve `<envId>--control.<suffix>`. A run that never
connected is put down to what the broker reached: an answer marked `X-Islet-Gateway` is the gateway's
(`upstream-unavailable`: the control runtime did not answer; `token-rejected`: the gateway's keys are not the
broker's), one marked `X-Islet-Control` the runtime's (`assertion-rejected`: the keys it was started with do
not hold the broker's current one; `busy`), and anything else, an unmarked answer from an ingress in front of
the gateway, a refused or reset connection or a TLS failure, is "could not reach the gateway" with the
`gatewayInternalUrl` hint. A key mismatch is the instance's: a 503 naming the keys, never a 401 that would send
the CLI to sign in again. Its log line for a run that ended without an exit carries the code only.

**Telemetry.** Nothing a session carries is telemetry: not the command, its directory or variables, what is
typed, the output, the bytes of a tcp channel, nor a shell's session id. The runtime's own log names only its
refusals; the broker's `:run` scopes the command's words as the request's personal data, so an error that
repeats one (a refused directory) is scrubbed; the gateway sees only frames. The leak test drives all of it
(run, a refused run, the WebSocket, a shell and a tcp channel through the gateway process).

**ssh.** `islet ssh <env> --stdio` is an OpenSSH `ProxyCommand` over the tcp channel to port 2222, the sshd
runtime's (`--port` for another). `islet ssh setup <env>` installs the user's public key in
`~/.ssh/authorized_keys` inside, through a run that also says which user to log in as, and writes a `Host
islet-<name>` block (`islet-<owner>-<name>` for someone else's environment) first in `~/.ssh/config`, keyed
by envId so it replaces its own earlier one (a rename too), with that ProxyCommand, a `HostKeyAlias` of the
envId and its own known-hosts file; a block an earlier version keyed by name, for the same envId, goes too.
`--server` is still taken as the old name of `--instance` (with a line on stderr), so a block that used it
keeps working until setup rewrites it. `islet ssh <env>` uses a provider's own ssh address when this machine
reaches it (the ssh provider's certificate endpoint), else the same tunnel. An ssh address is used on the
caller's machine, and its `proxyCommand` is a command run there and its `jump` a host logged in through: the
broker hands one that has either only to the operator's providers' callers or to the owner of the user
provider it came from; anyone else it is shared with gets a note in `:connect`'s `notes` instead, which
`islet ssh` prints and the console's Connect dialog shows, and the tunnel. sshd looks the user up in passwd, so an assigned uid without an entry can
use shell, run and tcp, but not ssh.

**Renames.** A rename is pushed into a running environment at once (a `context` session): commands and login
shells started after it see the new `ISLET_ENV_NAME` (the profile reads `/run/islet/control/name`). The
broker pushes the name the row has after its rename with the row's `rename_version`, which the rename's own
update sets to `greatest(rename_version + 1, now in microseconds)`: it only grows, across broker restarts,
replicas and clocks set back, and stays near the clock so a database restored to an older state still pushes
forward. The runtime ignores a push older than the last, so renames close together end on the last name. One
that is not running, or does not answer in 5 s, gets it at its next start as before.

**Older environments.** One created before every environment had a control runtime has no endpoint for it
where the provider publishes only the ports it was created with (docker, ssh); a pause and resume does not
change that, and a new create (archiving and resuming, or a new environment) does. On kubernetes, endpoints
come from the bootstrap report, so a pod started with a bundle that has the runtime offers it. Warm pools
are not affected: a pool's shape hash is taken from the spec and the provider's config, not the runtimes.

**ssh's user name.** The user `islet ssh` logs in as comes from inside the environment, so it must be a
POSIX user name (or nothing is written and ssh does not run); ssh gets it as `-l <user>` with `--` before the
host, and the envId and name from the broker and a provider's direct address are checked the same way.

## Ports and previews

next.md section 4. A port of an environment is **exposed** (`POST /v1/environments/{id}/ports` with `{ port,
protocol: "http", visibility }`, `islet port preview`, the console's Ports), and then previewed through the
gateway at the reserved runtime name `p<port>`: `https://<envId>--p3000.<gatewayHostSuffix>/`, or
`<gateway>/e/<envId>/p3000/` on a gateway without a host suffix (one with a suffix serves previews at their
hostnames only, never at a path of its shared origin). Runtime manifests may not take such a name, and port 7022
(control's own) cannot be exposed. Exposing an exposed port again changes its visibility only when the request
gives one. `devcontainer.json`'s `forwardPorts` (numbers, `"3000"`, `"localhost:3000"`) is exposed privately on
every provider whenever an environment is provisioned (create, recreate, the resume of a deleted one) and taken
out of the spec providers get, so no provider publishes them on a host of its own or refuses the field. An entry
Islet cannot preview (another host's `"db:5432"`, an object, 7022) is refused at create (`unsupported_field` at
`forwardPorts.<i>`). Exposed ports and share links are rows of their own (migrations 18 and 19; 18 also exposes
the `forwardPorts` of environments made before it), removed with the environment.

**Transport.** A preview is the control runtime's `tcp` channel, not a second protocol. Its token says runtime
`p<port>`, `control: "port"`, and upstream the control runtime's address; the gateway takes only such a token on
a preview route, opens one channel per HTTP request or WebSocket with it, and speaks HTTP over the channel. The
control runtime lets that token open a tcp channel to that port and nothing else (not another port, a run or a
shell), and the channel only ever reaches `127.0.0.1`, so a preview reaches its own port of its own environment.
The gateway never falls back to a socket of its own (the request's hostname cannot resolve) and never reuses a
channel for another request. The app sees `Host: localhost:<port>`, as dev servers expect, and the visitor's
address in `X-Forwarded-Host`. Previews carry WebSocket upgrades (Vite's HMR, say) like any request.

**Who gets in.** `private` (the default): the gateway's normal token and cookie, so whoever may connect to the
environment (the user role up, and `envs:run` for an API token: a viewer sees its ports and opens none); the broker mints the token from `:connect` with `{ runtime: "p3000" }` for an exposed port of a
running environment. A browser that opens a private preview's URL without a token is sent to the console's
`/open/<envId>/p<port>?path=…`, which mints one for whoever is signed in and goes back, so the URL is a lasting
address (it never sends anyone to an address outside the runtime's). The app gets `X-Islet-User` and the
assertion. `link`: also anyone with a share link (`POST …/ports/{port}/links` with `{ expiresIn }`, default 1h,
at most policy's `ports.linkMaxTtl`, 24h by default; `ports.links: false` turns them off). Its URL carries a secret
(`?islet_link=isll_…`, kept only as a hash) that the gateway turns into an HttpOnly cookie on the preview's own
origin and redeems with the broker (`POST /v1/internal/preview-links`, the gateway secret) for a 5-minute token
the visitor never holds; it asks again every 30 s, so revoking the links (`DELETE …/links`), making the port
private or closing it (`DELETE …/ports/{port}`) takes effect within that, for open connections too: a link
visitor's WebSocket or streamed response is checked again on the same clock and cut when the link no longer
opens it, or when it expires. That check fails open: while the broker does not answer, connections already
open stay open (a new visit gets in only on an answer the gateway already holds, at most 30 s old), and once it answers again those
whose link no longer opens them are cut on the next check. A link lasts only while its maker may make links:
when a share or an org role change leaves them below `admin` on the environment (or with no role), the links
they made are revoked, and recorded as revocations for the user `link:<id>` (the user of the tokens its
visitors were given), so every gateway cuts them on its next revocation check. Every preview WebSocket or streamed response also ends after 12 hours
(`previewTunnelMaxMs`), whoever opened it. A visitor by link is nobody the
environment knows: the app gets no user and no assertion. A private token already handed out lasts its 15
minutes after a port closes; anyone who holds one may connect to the environment anyway.

**Separate origins.** Share links need `gatewayHostSuffix`, and the gateway takes a link (by query or cookie)
only at a preview's own hostname: at a path, a preview shares the gateway's origin with every runtime opened
there, and its page could use a visitor's cookies for them. For the same reason a gateway with a host suffix
serves no preview at a path; one without serves private previews there, with that caveat for apps you do not
trust. On a preview's responses, and on its answer to a WebSocket upgrade, the gateway drops any `Domain` from
the app's cookies (an app on `<envId>--p3000.<suffix>` cannot set one for every environment) and any cookie named
like its own. A page's script can still set a cookie for the whole suffix itself, which every other preview then
receives (enough of them make requests too large, 431). So `gatewayHostSuffix` must be a domain the operator
owns and uses for nothing else (not the console's), ideally registered as a private entry in the Public Suffix
List, which makes browsers refuse such cookies outright. On https the console's cookies are `__Host-`, which
no other host can set; on a plain-http `publicUrl` they are not, so the broker refuses to start when the
console's host and the preview hosts share a parent domain (`islet.example.com` and `apps.example.com` share
`example.com`; `localhost` and `localhost` share `localhost`) unless `allowSharedHost` is set, and then warns.
Names are compared the way a browser holds them: in punycode, lowercase, without a trailing dot (`app.bücher.test`
and `preview.bücher.test` share `xn--bcher-kva.test`; `app.rv.test.` and `preview.rv.test` share `rv.test`).

**Activity and limits.** A preview's bytes, both ways, are the gateway's client traffic for the idle reaper, and
the control runtime's channel touches the busy signal as any tcp channel does. Each request is a tcp channel, so
the control runtime's limits apply: 64 channels per environment, 32 per user, and 16 for all share links'
visitors together (`link:<id>` callers), so they never take the channels of the people who may connect; past
them the gateway answers 429 `quota_exceeded`. Share links' visitors also get at most 16 of the 32 connections
still opening there (`linkPending`), and each gateway lets them have at most 16 requests or WebSockets open to an
environment (`linkChannels`) before it refuses more (429) without asking the environment at all, so a flood of
visitors cannot crowd its owner out. A channel closes as soon as its visitor goes away, mid-response
or before the app has answered a WebSocket upgrade included, and an app (or runtime) that does not answer an
upgrade within 30 s (`upgradeTimeoutMs`) gets its channel closed and the visitor a 502.

**Telemetry.** A preview's port is the environment's own business: logs and spans call its runtime `preview`,
never `p<port>`, and carry no hostname, path, query, header, cookie or body. A link visitor has no user id. Share
link secrets (`isll_`, `islet_link=`) are redacted like Islet's other tokens. The leak test drives the port
routes, both access modes, a WebSocket, refusals and a closed port through the gateway process.

**`islet port forward`** listens on `127.0.0.1:<local port>` and carries each connection over a control
runtime tcp channel through the gateway (half-closes too), with a control token it renews before it runs out.
Nothing is public, and no exposing is needed.

## Lifecycle, problems and recovery

`lifecycle.idleTimeout` pauses an environment and `lifecycle.ttl` deletes it and its disk; both run
from the last activity, so `idleTimeout: 2h, ttl: 14d` means "paused 2 h after you leave, deleted 14
days after you last used it", and `ttl` must be the longer. There is no cap from creation. Activity is
the later of the broker's own record (gateway traffic, connect, resume) and the provider's
`lastActiveAt` (the busy signal). The reaper therefore asks the provider's `status` for each candidate
before acting, persists the newer time, and skips the environment when the provider does not answer:
it never pauses or deletes on missing information. Policy can default and cap both durations; the
resolved spec shows the effective values.

**Pause levels.** Each provider describes the levels it can pause at in `capabilities.pause`: the level
(`suspend`, `stop`, `park`), a label and notes in its own words, what it bills (`none`, `storage`,
`compute`), what survives (`memory`, `disk`) and a typical resume time. memory, docker, ssh, kubernetes
and devpod have `stop`. The broker adds `archive` when snapshots are on, and every environment lists its
levels in `pauseLevels`, with a warning on the ones that keep a disk when the spec sets
`persistent: false`; clients build the pause menu from that alone. `POST …:pause` takes `{ level }`;
without one the broker takes policy's `lifecycle.defaultPauseLevel`, then the provider's default, then the
cheapest level that keeps memory or the disk (by billing, then hourly cost). `archive` is never picked
unless asked for or set by policy. A paused environment's `pause` is the descriptor it paused at, with
`since`; the broker keeps it, so it is the same whatever the provider reports.

**Archive.** The environment pauses at its provider's level (the one the usual choice picks, recorded as
the archive's `under`), which takes the usual pause snapshot; the environment shows `pausing` (phase
`archiving`) until that snapshot is in, then the broker records the snapshot's id, deletes its compute and
disk on the provider (a shared storage volume stays) and revokes its credential. A delete whose answer is
lost is asked again on the next reaper pass, and a provider that no longer has the environment counts as
done; until the record says archived, an environment gone from its provider is the archive in progress
(shown pausing, phase `archiving`), never a deletion, whoever looks. The archive records
`archive.deleting` before it asks for the delete: a resume until the archive has finished is a retryable
`conflict`. A delete its provider keeps failing for 15 minutes ends the archive: the disk is kept at the
level that ran, with a warning note, a log line, the snapshot's id (a resume whose disk turns out gone
restores it; every later pause record carries it on) and the next lifecycle step scheduled again. Recovery clears any pause record when it
restarts an environment, and asking to archive is a no-op only for an archive still wanted paused. The
row stays `paused` at `archive`, nothing asks the provider about it any more, and connect
refuses it. Asking to archive again while one waits changes nothing. Without a snapshot within three
minutes (`ARCHIVE_WAIT_MS`) the disk is kept instead: the environment stays paused at the level that ran
with a note saying archiving did not finish, unless it was resumed meanwhile. Resume creates it again
under its own envId (create's `envId`, which every provider honours and conformance checks) on a fresh
disk that restores the snapshot; a provider still deleting the last one's pod or disk waits for them, then
refuses with a retryable `conflict`, and never adopts them. A bundle older than the broker uploads its
pause snapshot with reason `stop`; the broker takes it as `pause`.

**The lifecycle lease.** One rule keeps lifecycle changes from interleaving: every change to an
environment's lifecycle (a user's pause, resume and delete, recreate, an archive step, the reaper's
escalation, idle pause and ttl delete, recovery's restart) holds the environment's lease while it reads
the row and acts on it. The lease is taken in one conditional update, only while free or expired
(`lease_until`, `lease_token`, migration 15), by a random token, and the row as it is then comes back:
the holder decides from current state, never from what it read before. It lasts two minutes and is
renewed every third of that while the work runs, up to a 40-minute deadline (the longest chain of
provider calls a holder makes, recovery's status, pause and resume at the CLI client's 10 minutes each),
so a slow provider call keeps it and a holder that stops renewing is dead: its lease runs out and the
next one takes it. Released only by its token, so a dead holder's late release lets go of nothing, and
every lifecycle write made under the lease is fenced by it (`and lease_token = …`, the lease travelling
with the work): a holder that lost its lease writes nothing, and stops with a retryable 409 `conflict`,
as it does before a provider call once renewal found another holder or the deadline passed. Lease times
are the database's `now()`, never one broker's clock against another's. A user's request waits up to 3 s for
the lease (recovery takes it for a look at every running environment, a provider's status, which a pause,
resume or delete should wait out); one that still cannot get it is a retryable 409 `conflict`; background work leaves the environment for its next pass, and
the reaper audits and counts only what it did. What a look at the provider saw (a GET, the list, an event
stream) is written only if it still applies: the row is in the state the look read and at the same
`generation` (a counter every lifecycle write bumps, so a pause and resume in between, which leaves the
state as it was, still voids the look), no other change holds the lease, and a deletion never lands on an
archive in progress or done. Leases are held per environment: work that holds one and calls a provider
for another environment (or for none, such as capabilities) is not stopped by losing it.

**Background work** (`jobs.ts`): `reap`, `recover`, `forge-refresh`, `offboarding`, `retention` and, in
cloud mode with a payment provider, `billing-sync` (seats, the subscription reconcile and pending payments)
are plain functions that each do one bounded batch (`background.batch`) and say what they did. Each runs at
most once per its interval however many brokers ask: the claim is a row in `jobs`, taken in one
conditional update on the database's clock, holding a cursor for jobs that walk a long list in turns.
A claim lasts 10 minutes and its broker renews it every 2 while the pass runs, so a long pass is never
taken over and run twice; a broker that dies lets it run out.
With `background.mode: in-process` (default) every broker's timers ask; with `external` none do, and a
scheduler calls `POST|GET /internal/tick/<job>` with `Authorization: Bearer $CRON_SECRET` (the variable
`background.cronSecretEnv` names; without it the endpoint answers 404). A tick answers the job's counts,
or `busy` / `too-soon` with when it may run next. Since one broker runs each pass, the reaper's and
recovery's counters count each action once, and a dashboard sums them across replicas. The claim is a row,
not `pg_try_advisory_lock`, which is tied to one connection and would deadlock PGlite's single one.

**Escalation.** `lifecycle.pause` lists steps: the first pauses `idle` after the last activity, each later
one goes deeper `after` that long in the previous step, at `level` when the provider offers it (else the
usual choice): `[{ idle: 2h }, { after: 3d, level: archive }]`. `idleTimeout` is shorthand for the first
step's `idle`, in a layer and in policy (`defaultIdleTimeout` for `defaultPause`): a later layer's steps
replace an earlier `idleTimeout`, a later `idleTimeout` moves the first step, and the resolved spec has
both, equal. A user's own pause counts as the first step, so later steps still apply. The reaper takes a
due step from `escalate_at`, `pausing` counting as paused (it asks the provider's status first, since
nothing else may be looking); a step it cannot take while the environment is still pausing is tried again
a minute later, the pause keeping its own `since`; one that failed or is otherwise not paused drops the
step, with a warning. `ttl` still deletes, archived environments
included. The list computes each row's levels from its own spec.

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
| `quota_exceeded` | the cluster's ResourceQuota or LimitRange (not Islet's per-user quota) | no |
| `backend_unavailable` | the cluster API or daemon is unreachable | yes |
| `bootstrap_failed` | a clone, hook or materializer step failed: the user's config | no |
| `runtime_crashed` | a runtime keeps exiting (the environment is `ready`, `degraded`) | yes |
| `environment_crashed` | the main container or init exited unexpectedly | yes |
| `unknown` | nothing more specific applies | no (one restart is tried) |

**Recovery.** The broker records what the user asked for (`desiredState`: running after create and
resume, paused after a pause or an idle pause, deleted). Every 15 s it checks environments meant to run;
one that reports `failed`, `paused`, or `degraded` for over 90 s is restarted (pause then resume, with
secrets re-resolved), at 0 s, 30 s, 2 min and 10 min after it was first seen down. Retryable problems
get four attempts, `out_of_memory`, `environment_crashed` and `unknown` at least one, and deterministic
ones (`bootstrap_failed`, `image_unavailable`, `admission_denied`, `quota_exceeded`, `out_of_disk`)
none: the next attempt would fail the same way. Fifteen minutes of healthy `ready` resets the count;
after the last attempt the environment shows `failed` with "gave up". `recovery` on the environment
shows the attempt, and `problem` the cause, while it comes back. Restarts are not user activity, the
reaper leaves an environment alone mid-recovery, and an environment the user paused is never
recovered. Recovery lives in the broker rather than in providers because only the broker knows intent. A restart
is a provider `pause` then `resume`; the kubernetes provider's `resume` waits for the old pod to be gone
before creating the new one, so the new pod mounts the disk alone and reads fresh inputs.

**Drift.** A holder that lost its lease after its provider acted (a resume that ran while the row still says
paused) leaves a lease that ran out instead of being released. Each recovery pass looks at environments meant to
be paused with such a lease (a released one clears `lease_until`, so the list is short), and pauses again, at the
level recorded, any whose provider reports it active (reaper action `repause`, audited `recover.repause`).
A check marks the environment (`drift_check_at`, migration 16) before it acts and clears the mark only when the
provider says it does not run it or the pause went through; a failed status or pause leaves it a candidate,
looked at again after a backoff that doubles from 15 s to 10 minutes. Archives are left alone.

**Gone.** An environment is deleted by observation only when its provider says not_found: one a provider's list
leaves out (the ssh provider's list skips a host that does not answer) is asked about with its own status, and
keeps its last known state when that fails. A list gives those checks one 3 s budget, 16 at a time; one that
fails, times out or is not reached is not asked again by a list for a minute (a GET of it asks at once), and the
list logs one warning with the count. Lists that come at the same time share each environment's status call,
and a call is given up at its budget (a CLI provider is killed, an HTTP request aborted). Seen gone, it loses its environment credential in the same update,
as a delete does.

## The kubernetes provider

The provider uses plain, namespaced objects only, so anyone who is admin of one namespace (on
OpenShift, anyone who created the project) can run it. There are no CRDs, no controller to install
and no cluster-scoped rights; [`access.ts`](../providers/kubernetes/src/access.ts) lists every verb
it needs, and the broker's provider test checks each one with an access review.

That list is the only place the provider's access is written down. Each entry says what it is for and how
much it is needed: `required` (pods, pods/exec, persistentvolumeclaims, secrets, services, networkpolicies),
`diagnostics` (events, pods/log), `disks` (volumesnapshots) or `reads` (storageclasses, csidrivers and
volumesnapshotclasses, the only cluster-scoped entries, in a ClusterRole of their own). The connection test
fails on a missing required entry and warns on an optional one, saying what turns off without it.
`bun run generate` writes the Helm chart [`deploy/helm/islet-kubernetes`](../deploy/helm/islet-kubernetes)
and the Terraform module [`deploy/terraform/islet-kubernetes`](../deploy/terraform/islet-kubernetes) from it:
a service account, a Role and binding with exactly the namespaced entries, the optional ClusterRole, a token
Secret and, when asked, a VolumeSnapshotClass, each optional group behind a switch. `setup.test.ts` fails when
a committed file differs from what the list generates, so `bun run check` catches drift. Both were applied to
k3s 1.32: the test passes as the service account they make, and with any one rule removed it names that
permission (failing for a required one, warning for an optional one).

| Object | Name | Lives |
| --- | --- | --- |
| Secret (the **anchor**) | `islet-<envId>-inputs` | create → delete. Holds inputs.json, the identity, and annotations naming the environment's pod and disk and its desired state (`running`/`paused`). |
| Pod | `islet-<envId>`, or a claimed warm pod's own name | resume → pause. A bare pod: pause deletes it, resume creates a new one. |
| PersistentVolumeClaim | `<pod>-disk` | create → delete, unless `persistent: false` (then an emptyDir). `keepDisk` detaches it instead of deleting it. |
| NetworkPolicy | `islet-<envId>` | create → delete. Default deny: DNS, the broker, the network profile, and the gateway in. |
| Service | `islet-<envId>` | first connect → delete. |
| VolumeSnapshot | `islet-disk-<hash of the snapshot id>` | a disk snapshot: `snapshotCreate` → `snapshotDelete`. A fork by `volume-snapshot` from how the environment is now makes one for the fork and deletes it with the fork. |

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
`exec`. A miss (no ready pod) falls back to a cold pod, and every create tops the pool up. A paused
warm environment resumes as an ordinary pod on the same disk.

**Disk copies.** A fork by `volume-clone` makes the new claim with the source claim as its `dataSource`
(same storage class, at least the source's size); `volume-snapshot` makes a VolumeSnapshot of the source
(or uses a disk snapshot's) and the new claim from it. A create with a `source` skips the warm pool. Both
need a CSI driver; snapshots also need the snapshot API (`snapshot.storage.k8s.io`) and a
VolumeSnapshotClass for that driver, and the Role's optional `volumesnapshots` rule. The probe checks, for
the namespace and storage class: an access review for each verb, the snapshot API, a CSIDriver for the
class's provisioner and a VolumeSnapshotClass for it. When the class binds at once, or its identity cannot
read storage classes, it also makes a 1 Gi test claim, a clone and a VolumeSnapshot of it, waits for them
(60 s at most) and deletes all three; with `WaitForFirstConsumer` it reports available with an untried note,
since nothing binds until a pod uses it. Missing `volumesnapshots` rights are a warning in the provider
test: light snapshots and forks need none. A disk restore (the environment paused, its pod gone) makes a new
claim from the VolumeSnapshot under a new name (`<disk>-r<hex>`), points the inputs Secret's `islet.dev/disk`
at it, and only then deletes the old claim: a claim the cluster refuses leaves the old disk in place. When pointing
at it fails, the Secret is read again: a patch that applied with its answer lost goes on as a restore, one that
did not deletes the new claim, and when the read fails too both claims stay. A
VolumeSnapshot its controller reports an error for is refused (`conflict`, with the controller's message), and
one not `readyToUse` yet is waited for (5 minutes at most) before any new claim, for a restore and for a fork
from it alike.
A disk snapshot of a running environment is crash-consistent: the VolumeSnapshot is taken with the pod
running, with no `sync` or filesystem freeze first, so it holds what was on the disk, as after a power cut,
and not what programs still had in memory. Writes a program finished (fsync, a closed file the kernel has
flushed) are there; a database recovers as it would after a crash. A snapshot of a paused environment (no
pod) is clean. `islet snapshot save --disk` says so.

## The environment contract

An environment is the same on every provider (next.md section 19); a provider may do less, never
differently, and says what it cannot do before anything is created.

**Placement.** A spec asks for `customizations.islet.arch` (`amd64`, `arm64`), `capacity` (`on-demand`,
`spot`, `spot-with-fallback`) and `region`: portable (`eu`, `us`, `asia`, narrowed as `eu-de`, `us-east`) or a
provider's own location name, which works only there. Each provider describes what it can give in
`capabilities.placement` (regions, architectures, capacity) and `maxResources`; core's `unmetFields` compares a
spec with them and gives each field it cannot meet with a reason. The broker refuses such a create with
`unsupported_field` before asking the provider, every provider refuses it again itself (`refuseUnmet`), and
status reports `placement`: the region it picked (`eu` is met by `eu-de`), the architecture and the capacity
(`spot-with-fallback` is met by on-demand). docker takes its region from config and its architecture from
the daemon (`info`: `{{.Architecture}}` for docker, `{{.Host.Arch}}` for podman, mapped from x86_64 and
aarch64; an answer it cannot use is retried after 30 s); ssh offers every answering host's placement
together and puts a new environment on the least full host that meets its spec; kubernetes from config
(`region`, `architectures`), and pins the pod with a `kubernetes.io/arch` node selector to the architecture
status reports (the spec's, or the cluster's only one); devpod and memory promise neither unless told.
The spec check (`/v1/specs:check`) says only "could not reach this provider" when a provider cannot answer
for its capabilities, and logs its error, which can name the operator's hosts. Fields Islet does not know are still the
provider's to take or refuse at create.

**Checking first.** `POST /v1/specs:check` resolves what a create would (template, repo, spec, runtimes,
overrides, policy) and answers for one provider (`provider`) or every provider the caller can use: `ok`, what
it cannot meet and why, and where it would place it; a region that is not portable gets a note. Nothing is
created. `islet spec` prints it, for one provider (`--provider`) or every one (`--portable`). The builder's preview reports the same
reasons. `GET /v1/providers` carries each provider's `placement` (regions, architectures) from its cached
capabilities, so a form can say where it runs before any check. A provider that takes longer than 1.5 s
is listed with what it last said and not waited for again for 30 s; its late answer is kept.

**Inside.** create and resume carry `context` (the environment's name and the Islet URL it can reach);
providers add the region they picked and write it to inputs.json. Bootstrap gives hooks, runtimes and login
shells `ISLET_ENV_ID`, `ISLET_ENV_NAME`, `ISLET_OWNER`, `ISLET_URL`, `ISLET_REGION` (empty when the
provider names none) and `TZ=UTC` unless the spec or the image's own `ENV TZ` sets `TZ`; nothing names the
provider. They go over the spec's env layers: `TZ` is the only one a template may choose. Login shells read
them from `/etc/profile.d/islet.sh` when init is root, else from `/run/islet/profile.sh`, which the user's
`~/.profile` (and bash's `~/.bash_profile` or `~/.bash_login` when there) includes; every value is
single-quoted and a key sh cannot export is left out. Without root and without a passwd entry for its uid
(a platform-assigned uid), init takes the uid, `$HOME` (or `/tmp`) and the spec's `remoteUser` as the name.
`ISLET_NETWORKS` comes with environment networks (phase 4b). A rename reaches `ISLET_ENV_NAME` at the next
resume; a resume keeps every context field it is not given (docker keeps the create's in a container label,
since `/run/islet` is a tmpfs; kubernetes merges into its inputs Secret). A provider that wraps another (ssh over docker) tells the environment its
own envId, the one gateway tokens name. User and paths: `remoteUser` (uid 1000 when bootstrap creates it),
home `/home/<user>`, the workspace at `workspaceFolder`, all writable and the same after a pause.

**Conformance.** `runContractConformance` checks it on one provider: it refuses an architecture, capacity and
region it cannot meet, before create and leaving nothing behind; it reports where it placed what it can; and
where the test can run a command inside, a `postStartCommand` records what user code sees (user, uid, home,
working directory, writability, the variables) and every item is compared, the variables also against a
login shell started as the user from an empty environment and against the echo runtime's
`/proc/<pid>/environ`, after create and again after a pause and resume, with `uname -m` against the
reported architecture. `bun run check` runs it on memory (from
outside), docker and ssh with the real bundle; the k3s real-cluster test runs it on kubernetes, as root and
restricted (uid 1000 with no passwd entry).

## Storage volumes

`policy.storage` names volumes; a spec picks one with `customizations.islet.storage` (lockable, like
any template field). Policy resolves the name into `customizations.islet.volume`, which no layer can
write (policy replaces it): the volume's `scope`, its `key` (the template name for `template`, the
user for `user`), `size`, `access` (`exclusive` = ReadWriteOnce, `shared` = ReadWriteMany) and storage
`class`. Providers only ever see the resolved volume.

On Kubernetes, a `template` or `user` volume is one PersistentVolumeClaim per volume and key
(`islet-vol-<name>-<hash(key)>`, labelled `islet.dev/role=volume`); each environment mounts
`envs/<envId>/workspace` and `envs/<envId>/home` from it. Before starting an environment on an
exclusive volume the provider looks for another environment's live pod carrying the claim in
`islet.dev/volume`, and refuses with `conflict` naming it. Templates on a shared volume never use warm
pools, whose pods bring a disk of their own. Deleting an environment runs a short cleanup pod (the
bundle image, `rm -rf envs/<envId>/`) and keeps the claim: shared volumes outlive their environments,
and operators remove them. `scope: environment` is an ordinary per-environment disk with the volume's
size, class and access. A volume implies persistence, so `lifecycle.persistent: false` with a volume is
`invalid_spec`. Providers whose disks are per environment (docker, ssh, devpod) refuse shared scopes
with `unsupported_field` rather than quietly giving each environment its own disk.

## Snapshots and resume

When policy sets `snapshots.enabled`, every environment keeps a small snapshot of what a fresh disk
cannot rebuild, and a deleted environment can be resumed from it. Policy resolves
`customizations.islet.snapshots` (`interval`, `maxSize`) into the spec; no layer can set it.

**What a snapshot holds** (a tar.gz, built by the bundle): the paths runtimes declare in their
manifest's `state` (t3-server: `~/.t3`), the session directories of the spec's agent CLIs
(`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.local/share/opencode`), any extra
`customizations.islet.state` paths, and the repo's uncommitted work as a git bundle: the working tree
committed onto HEAD through a temporary index (the user's index, branches and refs are untouched), plus
every commit not on a remote. Links and devices are skipped; an archive over `maxSize` is not taken.

**When.** On every pause: init stops the runtimes first, so their state is at rest, then uploads within
20 s (providers allow 40 s to pause when snapshots are on). And every `interval` while the environment
saw activity since the last one, so a crash loses little and idle environments cost nothing.

**Where.** The bundle uploads with the environment's own credential (`PUT /v1/environment/snapshot`),
the same one it uses for forge tokens; with snapshots on, every environment gets one. The broker keeps
metadata in its database and archives in `snapshots.store` in broker.yaml: a directory (default
`<dataDir>/snapshots`) or S3 and S3-compatible stores (MinIO, Ceph RGW), signed with SigV4 and keyed
`<prefix><owner-hash>/<envId>/<id>.tar.gz`. Each snapshot records the kind of store it went to; after
`snapshots.store` changes to another kind, the ones in the old one are refused by that store's name (read,
restore, fork from or delete), and retention and each upload's `keep` leave them, until that store is
configured again. Deleting their environment keeps its named ones there (audited `snapshots.keep:<id>`),
listed as kept snapshots of the deleted environment, to delete once that store is back.
Each upload trims the environment to its newest `keep`.
The reaper deletes the unnamed snapshots of a deleted environment once its owner no longer keeps it (their
`deletedDays`, below), and those older than `retention` of environments with no row left. Deleting an
environment leaves its credential able to do one thing, upload the snapshot taken as it shuts down; it
reads no forge tokens.

**Resume.** `POST /v1/environments/{id}:resume` brings a paused environment back. For a deleted one it
creates a new environment from the deleted one's resolved spec and the runtimes it ran, with its labels and
provider (as recreate does: nothing is re-resolved through today's template or the repo's config), restoring
the newest snapshot (or `{ "snapshot": "<id>" }`); the request is idempotent. A row stored before every
environment stored control (`runtimes` without it) ran control too, so it comes back with control added. `restoreFrom` on create does
the same for any of the user's snapshots. Bootstrap's `restore` step runs on a fresh disk only, after
the clone and before hooks, the materializer and runtimes: state paths still declared are put back,
then the branch is set to the snapshot's commit and the working tree restored, changes left
uncommitted. If the snapshot's base commit is gone from the remote (a force-push), the git bundle is
kept at `~/.local/state/islet/unrestored-wip.bundle` instead.

### Snapshot stores and storage usage

A light snapshot's store is chosen per environment ([`stores.ts`](../apps/broker/src/broker/stores.ts)):
the environment's provider's bucket when it has one and the provider's owner is the environment's owner; else
its owner's bucket, a person's or their org's (`POST /v1/stores`, one per owner, S3-compatible only); else, in
cloud mode, the hosted store; else the broker's own `snapshots.store`. Each snapshot row records a reference to
the store it went to: `bucket:<id>`, where the id is a `snapshot_stores` row's and is never reused (a
provider's bucket gets a row of its own for each set of settings it is used with); `hosted`; or the broker
store's kind for rows written before routing. A snapshot is read, restored and deleted there, so changing a
provider's bucket or an owner's default does not move its existing archives. A bucket that still holds
snapshots cannot be removed (its row is locked while that is checked, and an upload re-checks it in the
transaction that records the snapshot), nor can a provider whose bucket does. Adding a bucket tests it first (a
put, get and delete of a probe object) and saves nothing on a failure; `PATCH /v1/stores/{name}` (`islet
bucket update`, the Storage page's Edit) changes its keys or settings the same way, tested before anything is
saved, and refuses to change where it is (endpoint, region, bucket, folder, path style) while it holds snapshots:
the row is locked and its snapshots counted in the transaction that saves the change, and an upload records its
snapshot only if the bucket's settings are still the ones it wrote with, else deletes the archive and says the
bucket changed.

What a store holds can still become unreachable: keys revoked, the bucket deleted outside Islet. Then a
snapshot delete that the store refuses keeps the row, marked `unreachable` with the reason, and says so
(`islet snapshot list` and the console show it); retention pruning, the reaper and an environment delete carry
on past it, each snapshot on its own, logging only ids and an error code. Fixing the bucket's keys and deleting
again removes it properly; `DELETE /v1/snapshots/{id}?forget=true` (`islet snapshot delete --forget`, the
console's Forget, each confirmed first) drops the row without reaching the store, saying its archive may
remain there. Forgetting is only for a snapshot whose store failed it: one marked `unreachable`, or one in a
bucket that is no longer set up. A snapshot in the hosted store or the broker's own store is never forgotten
(Islet deletes from those itself, so forgetting would free quota while the archive stays), and only the
environment's owner, or an admin of its org for an org's environment, may forget. Every endpoint a person chose is dialled through `checkedFetch` in
[`outbound.ts`](../apps/broker/src/broker/outbound.ts): public addresses only, unless
`snapshots.stores.allowPrivate` names them, with the checked address pinned for the dial; an answer is
streamed and capped (64 KiB by default, an archive's GET at the policy's `snapshots.maxSize`), and one whose
`content-length` is over the cap is refused before its body is read. A restore (`GET /v1/environment/snapshot`)
streams the archive from its store to the environment (`SnapshotStore.open`) at the pace the environment reads
it, so each restore holds only the streams' buffers, not the archive. Its bucket GET has no limit on its whole
length, only on 60 s without a byte; and the restore counts as served (a fork's starting copy may then go, and it is
audited) only once the whole archive has gone out, so one cut off partway is asked for again. An upload and a hosted
save's copy still hold one whole archive (up to `snapshots.maxSize`) each while they run. Bucket names, endpoints, prefixes and keys
are registered as personal or secret before any span or log can see them, and an upload's error is scrubbed of
the owner's and environment's names.

The hosted store has a quota per owner: `snapshots.hosted.quota` (`personal`, `perSeat` times an org's
members), or `BrokerOptions.hostedLimit` (the entitlements module's `limit(subject, "hosted_storage_bytes")`).
From 80% the owner sees a warning; at 100% nothing saved is deleted, automatic snapshots keep only the newest
per environment, and named saves and the `archive` pause level are refused with `quota_exceeded`, which says
how much to free. A hosted save checks the quota against what is used plus the archive's size before it
copies, checks again after, and runs one at a time per owner, also across brokers sharing a database (a Postgres
advisory lock on the owner, held on a pool of lock connections of its own, at most 16 per broker, so the API's
pool is never held while a save waits; a save that waits more than two minutes for the lock, or for a lock
connection, is refused with `backend_unavailable`, to try again). `GET /v1/storage` lists each environment the
caller owns or administers (any state, deleted ones with snapshots kept) with its snapshot count, compressed
size, store, unreachable count and last snapshot, sortable, plus the hosted quotas, a page at a time (`limit`,
and `nextCursor` to pass back as `cursor`: sealed with the broker's key, so the name it ends at cannot be read
from it and one made by hand is refused), within the token's limits. Pages follow the last item's sort keys, so an
environment whose size or snapshot count changes between pages can be listed twice or skipped on that sort; the
totals are computed whole each time; the console's Storage page and `islet
storage` read every page.

## Named snapshots, restore and fork

Two kinds of snapshot (`kind`, absent meaning light). **Light** is the archive above, taken on demand: the
broker opens the control runtime with a token scoped to `control: "snapshot"`, the control runtime drops a
request file in `<run>/control/snapshots`, and init (the only process that can stop nothing yet read every
state path) takes the archive, uploads it with the environment's credential and answers with its id
(`.request`, `.taking`, `.done`). It works on every provider. **Disk** is the whole data disk, kept by the
provider (`snapshotCreate`, `snapshotStatus`, `snapshotDelete`, `snapshotRestore`); the broker keeps only its
row, with the provider's `handle` and no archive, and `pending` while the provider is still taking it. The
reaper asks `snapshotStatus` about pending ones each pass: ready (with its size) clears `pending`, failed
records the provider's reason in `failed`, and one still pending an hour after it was saved, without an answer,
is failed. Failed is not final for a day: failed ones are asked about again for 24 hours after they were saved,
each at most hourly and at most 20 a pass, after the pending ones (so failed ones never keep a pending one
from being asked), and one the provider then calls ready is cleared. A provider without `snapshotStatus` cannot say: its pending
snapshot is unknown, not failed, and taken as finished after the hour (its restore tells). A failed snapshot
is not restored or forked from; the CLI and console say why and point at delete.

**Named.** `POST /v1/environments/{id}/snapshots` `{name, kind}` saves one; names follow the environment-name
rules and are unique per environment. Named snapshots are never pruned, are not counted in `keep`, and
count against `policy.snapshots.named` (`max`, default 20 per owner, whoever saved them, checked before one is taken, and `maxBytes`,
default 5 GB, for the archives in the broker's store: disk snapshots are the provider's and count toward `max`
only). Deleting an environment deletes its named snapshots unless `?keepSnapshots=1` (`islet delete --keep-snapshots`);
automatic ones stay for resume either way. Kept named snapshots stay until their owner deletes them (by id,
`DELETE /v1/snapshots/{id}`, or `islet snapshot delete <env> <name>`), still counting toward the quota:
retention never takes them, nor the deleted environment's row they belong to. They are listed under the
deleted environment's id, under its name while no live environment has that name (those of every deleted
environment of that name, each with its envId), and in
`GET /v1/environments:resumable`. There is no account deletion yet; when there is, it deletes these too. Names are personal data, like environment names: the broker
registers them (and the `snapshot` field of restore and fork) before anything can log them.

**Restore.** `POST /v1/environments/{id}:restore` `{snapshot}` (a name or an id). A light restore deletes the
environment on its provider and creates it again under the same envId with `restoreFrom`: a fresh disk, the
workspace, uncommitted work and state paths as they were. A disk restore pauses, calls `snapshotRestore`,
and resumes. If `snapshotRestore` fails, the disk is as it was and the environment starts again on it (one
paused before the restore stays paused); if
that start fails too, or the start after a restore does, it is recorded paused as it is, and the error says
so and to `islet resume` it. An archived environment has no disk to restore onto, so the answer points at fork.

**Fork.** `POST /v1/environments/{id}:fork` `{name, snapshot?, dryRun?, personal?}` makes a new environment with its own
envId, disk, credentials and secrets; zones are not copied. The broker picks the best method the provider
advertises in `capabilities.fork.methods` (`volume-clone`, then `volume-snapshot`) whose stored probe result
for the environment's scope says available, else `light`: a snapshot taken now (or the newest, when the
source is not running), or the named `snapshot`, copied to the new environment as its own unnamed snapshot,
reason `fork` (so nothing the source prunes or deletes takes it away; once the fork's restore step has been
served it, it goes when the fork uploads a snapshot of its own, the one taken as it is deleted included, and
otherwise with the fork's retention; a snapshot of the user's own that an environment restored is never
removed this way) and
named as its `restoreFrom` before its credential works. Both are recorded only once the provider's create
has said the envId, so the create's `islet.restore` tells the environment a snapshot is coming: its restore
step asks again on 401, 204 or 404 for up to 2 minutes (a create with `restoreFrom`, and the resume of a deleted environment, likewise).
A snapshot it is to restore that is gone (its row deleted, or its archive missing from the store) answers 410
with why: the restore step stops at once and reports the broker's words. A snapshot an environment that is
still starting has not been served yet cannot be deleted (409, naming that environment). A disk method is `create` with
`source: {method, envId | handle}`. The answer says `method`, `fidelity` (`disk` or `workspace`), the
methods it `skipped` and why (in the provider's words, with credentials redacted), and `notes`; `dryRun`
returns only that, which is what the CLI and console show before a fork that is not a whole-disk copy.
`islet_forks_total` (method, result) and `islet_fork_duration_seconds` count them. A fork needs the
`envs:create` scope, not `snapshots:write`, though a light fork of a running source takes a fresh light
snapshot of it (an unnamed one of the source's, under its retention): the snapshot is how it copies, not one the
caller keeps. The caller's role on the source (`snapshots`) and their token's scope are checked when the fork
starts, not during it: a fork under way when a share or a token is revoked finishes, and the new environment
is whoever's it was to be (the next section).

**Probe.** A provider that copies disks answers the optional `probe` verb: for a scope (its own keys, such as
`namespace` and `storageClass`), each capability it advertises (`fork.volume-clone`, `fork.volume-snapshot`,
`snapshots.disk`), checked for real and never on user data, with a reason when it is unavailable (cut at
500 characters). The broker stores results per provider and scope (`probe_results`, reasons redacted) and
probes on a provider's save or change (forgetting the old results first), on a scope's first use,
on `POST /v1/providers/{name}:check`, daily from the reaper (or sooner when a result is stale), and in the
background after drift. `:check` is its owner's for a user's own provider and an admin's for a shared one
(whose probe makes test objects on the operator's cluster). At most one probe runs per provider and scope
at a time; whoever asks meanwhile shares its result. Clients word capabilities only through
`capabilityLabel` in the protocol.

**The `unsupported` safety net.** Every verb that is optional (`probe` and the four snapshot verbs) answers
`unsupported` (HTTP 501, not retryable) when the provider has no handler for it, and a provider answers it
too when a capability it advertised turns out not to work at the call (RBAC revoked after the probe, a
class removed). A fork that meets `unsupported` marks that method unavailable for the scope, counts
`islet_capability_drift_total`, re-probes in the background and tries the next method, ending at light, so
a stale probe costs one failed call at most and never a failed fork.

## Environment networks

A network (next.md section 19) is a named group of environments, owned by a user or an org (`org:<slug>`), whose
members reach each other's published ports by name on any providers. The broker keeps the records
(`apps/broker/src/broker/networks.ts`: networks, members by envId, the ports each environment publishes, each
member's control runtime key and where it put names, the loopback address each environment gives each peer, and
each pair's last path); the control runtime does the carrying (`packages/bundle/src/control/network.ts`).

**Who may.** `POST /v1/networks` makes one (an org's needs its admin role); adding a member needs the `admin` role
on the environment, and a member's name must be its own in each of its networks (two `db`s would both be
`db.<network>.islet`; a rename to a name taken there is refused too). `POST /v1/environments/{id}/network-ports`
`{port, network}` publishes a port to one network (admin role; never the control port): the members of the
environment's other networks cannot reach it. `network` may be left out when the environment is in one network;
`DELETE …/network-ports/{port}?network=` takes it from that network, or without it from all. Ports are kept per
network (`network_ports`, by network, environment and port), so they go when the environment leaves the network or
the network is deleted. `policy.networks` turns them off (`enabled`), keeps a network to one org's environments (`sameOrg`),
or to one provider (`crossProvider: false`). Every route is in `API_ROUTES` with its role; a scoped token reads
networks with `envs:read`, and changing one, publishing a port or moving an environment needs `admin`, since each
reaches other environments or other infrastructure.

**What a control runtime is told.** With its environment credential it registers its Noise public key
(`PUT /v1/environment/network` `{key, names}`) and asks `GET /v1/environment/network` every `refreshSeconds` (15):
its networks, the ports it publishes, and, once per network the pair shares, each peer's envId, `host`
(`<env-name>.<network>.islet`), loopback `address` (`127.77.x.y`, one per peer, stable across asks, numbered by the
asking side), the ports the peer published to that network, `allowed` (which of this environment's ports that peer
may reach: those published to the network they share), key, and routes. A route is a URL and a broker ES256 token (`aud` the peer's envId, `sub` `env:<self>`, `control: "peer"`),
which opens only a peer channel, never a shell. `relay` is the environments' gateway URL in path form
(`<environmentGatewayUrl>/e/<peerEnvId>/control/`, sent as `Authorization: Bearer`); `direct` lists the peer's
control addresses on a private network (`x-islet-assertion`), given only when both providers name the same scope
in `capabilities.network.direct`. A paused peer has no routes; a deleted one leaves every network. Taking a member
out, or deleting a network, revokes the pairs that no longer share a network at the gateways
(`/v1/internal/revocations`), which cut their relayed connections at once.

**Names.** The control runtime listens on each peer's address and each port the peer publishes, and writes the
names to the file in `ISLET_PEERS` (`/run/islet/network/hosts`, always) and to `/etc/hosts` when it may: bootstrap,
when it runs as root, gives the environment's user the file (Docker, ssh). A restricted pod (Kubernetes, OpenShift)
cannot, so names are in `ISLET_PEERS` and `islet network hosts` only, and the member's `names` says which (`hosts`
or `file`). Binding `127.77.x.y` needs no root.

**The channel.** Each accepted connection is carried to the peer's control runtime over a peer channel:
Noise_KK_25519_AESGCM_SHA256 (both static keys known in advance, from the broker; AESGCM rather than ChaCha20 because
WebCrypto has it), then a resumable stream (`peer.ts`): frames numbered, kept until acknowledged, and sent again
after a reattach. The responder dials `127.0.0.1:<port>` only for a member, and only for a port in that peer's
`allowed`. A refresh that takes the peer out of every shared network, or the port out of `allowed`, cuts the open
connections on both sides, and a reattach is checked again, so a removal ends direct and relayed connections within
one refresh (15 s); relayed ones end at once at the gateway. Each side holds at most 1 MiB the local program has not
read before it stops acknowledging (the sender's 4 MiB window then stops its own reads), and resets a connection
past 16 MiB. Acknowledgements are sealed with the channel's keys, so the path can neither read nor forge data nor
acknowledge frames that were not received; it can only stall or cut a stream. Routes are tried best first (the one that answered last, then direct within 2 s, then the relay); the dialer reports each
pair's path, latency and, for a relay where a direct route was offered, why
(`POST /v1/environment/network/paths`), which `GET /v1/networks/{id}` shows: the reason in the runtime's words,
which name private addresses, to the network's owner and its org's admins, and to its other members only that the
relay carries the pair. When a socket ends (a relay reconnect, a
gateway restart), the dialer reattaches within 3 minutes and the application's TCP connection stays open; the gateway
and a direct path see only ciphertext.

**Providers.** Docker names its private network with `directNetwork` (the daemon's bridge, flag
`--direct-network`): its control endpoint lists the container's bridge address as `direct`. Kubernetes names it with
`directNetwork` (`ISLET_K8S_DIRECT_NETWORK`): the control Service's address, and a NetworkPolicy rule that lets
environment pods reach each other's control port. ssh and the memory provider's default name none, so their
members relay.

## Workload identity

The broker is an OIDC issuer (`identity.ts`): `/.well-known/openid-configuration` and
`/.well-known/identity-jwks.json` with its own RS256 key (not the gateway's), at `identityIssuer` (default
`publicUrl`). `POST /v1/environment/identity-token` `{audience}` gives an environment a 15-minute token: `sub`
`env:<owner>/<envId>`, `env_id`, `env_name` (its name now), `owner`, `org`, `template`, `networks`, and no provider
claim, so a trust policy keeps working after a move and after a rename (the envId stays through both; the name is
only in `env_name`, which a rename changes). The envId is never reused, so a new environment given a deleted one's
name is another subject. A trust policy names one environment by its whole `sub` (`StringEquals`, e.g.
`"<issuer host>:sub": "env:alice/env-3f9a2c"`), or all of an owner's with `StringLike` `env:<owner>/*`; a name is
never part of what it matches. The control runtime keeps one for the audience
`islet` at `ISLET_IDENTITY_TOKEN_FILE` (`/run/islet/identity/token`), refreshed when 5 minutes of it remain;
`islet identity token` prints it while it has a minute left, else asks the broker, and `--audience
sts.amazonaws.com` asks the broker for another audience. `policy.identity.enabled` turns it off. The fake STS
(`@islet/aws/testing`, re-exported by `apps/broker/src/fake-aws-sts.ts`) is AWS STS's
`AssumeRoleWithWebIdentity`, written from its documentation (OIDC provider URL and client IDs, discovery, JWKS,
trust conditions on `:sub` and `:aud`), which the tests use. `islet_identity_tokens` counts issued tokens,
without labels.

The same issuer signs the broker's own keyless sign-in to a user's AWS account (`aws-kind.ts`, through
`KindContext.identity`): subject `provider:<ExternalId>`, audience `sts.amazonaws.com`, only `sub` among Islet's
claims, and never through `policy.identity` (it is the provider's credential, not an environment's). With
broker.yaml `identitySigning.kms` the key lives in AWS KMS (`identity-kms.ts`): ES256 by KMS Sign, the JWKS from
GetPublicKey, the `kid` the SHA-256 of the key ARN, no rotation by the broker (docs/providers/aws.md).

## Move and cross-provider fork

`POST /v1/environments/{id}:move` `{provider, overrides?, dryRun?}` (`islet move`, and Move in the console's drawer)
moves an environment to another provider under its envId, so its name, shares, ports, network memberships and
identity `sub` stay. Under the lifecycle lease, a running source is paused first, and the move carries the light
snapshot that pause uploads (found by id, as one that was not there before the pause, so no clock is compared), so
what was written up to the pause comes over (one taken earlier would lose it); a source that is already paused
carries its newest, and an archived one the snapshot it was archived with (what a resume would restore), which the
dry run names. If the pause uploads none (a runtime that could not), the move is refused, not retryable, and the
source resumed. The broker records each step in the row's `move` (`pausing`, `creating`, `rolling_back`, `resuming_source`,
`source_delete`, `target_delete`) before it takes it, so a broker that dies mid-move leaves a record the next lease holder or the
recovery loop settles: back to the source while the target is not ready, forward (delete the source) once it is;
`move.settle` in the audit log says which. The target is always the record's: it goes forward only from `creating`
with the row already on the target and the target ready, and a rollback deletes the target only while the row
points at it, so a broker that dies before the row switches, or while a rollback resumes the source
(`resuming_source`), never has the source deleted. Once the target says ready, the source is deleted. If it fails
or is not ready within 10 minutes, the move is rolled back. The record says `rolling_back` first, before anything
else changes, and whether the target's copy may be there; a broker that dies from then on leaves a move the next
lease holder only ever rolls back (never forward, even once the target says ready), and that still knows of the
target's copy. Then the environment credential the target was given is revoked (the target's copy gets 401 for
identity tokens and snapshot uploads; a source that ran is resumed with a new one), the target is asked to delete
its copy (given up after 2 minutes, `moveDeleteTimeoutMs`, and retried as below), the row points at the source
again and a source that ran is resumed. Identity tokens the target minted before the rollback are not revoked:
they are valid until they expire, at most 15 minutes on. While the target is being made or rolled back, an upload
from it is refused (409, retryable), so nothing a rolled-back target wrote becomes the environment's snapshot. A copy that cannot be deleted yet, the old one after
a move (`source_delete`) or the target's after a rollback (`target_delete`), is tried again by recovery with backoff
(30 s doubling to an hour), and the environment shows a retryable problem naming where it is meanwhile. One whose
provider is no longer configured (removed from the config, or a user's own provider deleted) cannot be deleted by
Islet. It is kept while its provider may come back (a config typo, a restart without it): the record notes since
when it is missing (`missingSince`, kept across passes and restarts) and says by when it is given up, and a
provider configured again in time has the copy deleted as usual. Missing for `policy.moves.abandonAfter` (24 h by
default), it is abandoned: a `move.abandon` entry in the audit log (`<dataDir>/audit.jsonl` or the configured
`audit.sinks`) names the provider so the operator can clean it up there, the log says only that a copy was
abandoned (no provider name), and the environment moves again; a deleted environment's leftover record goes the
same way. A copy on a user's own provider is theirs to delete, so their environment shows them a problem naming
it (not retryable) until it next moves. A move of an
environment with such a copy left deletes it first; while it cannot, the move is refused (retryable), saying so,
and a move to that copy's provider says it waits for that delete. A user's move is not one of recovery's tries
(its backoff stays as it was), a move to the provider the environment is on is refused as such before the copy is
looked at, and a dry run deletes nothing: it says the copy is still to delete. A provider whose capabilities
say `adoptsEnvId: false` cannot take a moved environment: the ssh provider's envIds name their host, so a move onto
ssh is refused before anything is made there, a dry run says the same, and the console does not offer it; fork
there instead. One that adopts them says which in `envIds` (listed with the provider, so the console leaves out a
target that would refuse the environment's envId) (`envIdAdoptable` in the protocol): `hosted` takes the
ssh form, `env-<host>-<id>`, besides `env-<id>`, up to `maxLength` characters (absent: `env-<id>` up to 36, all a
provider took before). Docker (57), Kubernetes (48, so `islet-<envId>-cleanup` stays within a label) and DevPod
(36) take both forms, so an environment moves off ssh; one whose envId the target would refuse is refused the same
way, dry run included, before anything is made there. Moving to the same provider is refused with a pointer at fork (`--region`). `dryRun` says what it
carries (`fidelity: "workspace"`, with notes), and refuses what the real move would refuse. `islet move` asks for
the environment's name, as the console does, and waits until it is ready. Its peers see the new provider at the
next refresh, and its new control runtime registers a new key. `islet_moves` counts moves by result.

`POST /v1/environments/{id}:fork` takes `provider` and `overrides.region` too: the same light path into a new
environment, keeping the source.

**Conformance.** `runCrossProviderConformance(a, b)` (`packages/provider-kit/src/cross-conformance.ts`) runs a pair:
both speak `islet/1`, an environment on each becomes ready with a control endpoint, direct addresses only when the
provider names a network (and the pair's own reachability check), each keeps its labels, inside each (given an
`inside` probe: `insideByExec`, or the memory provider's `inside`) the spec's user, workspace, at least its CPUs and
memory, the contract's variables and the spec's own, the same on both, an envId deleted on one starts on the other
as that same environment and moves back, and deleting both leaves neither. What the broker and the bundle do (the
workspace a move carries, reaching published ports and not others, a relayed connection across a gateway restart,
the identity token) is checked where they run; next.md section 19 lists which pair checks what. `bun run check` runs it on memory pairs, docker × docker, docker ×
memory and ssh × memory; `test/networks.e2e.test.ts` runs networks (direct on a shared bridge, relayed otherwise,
a relayed connection across a gateway restart) and identity against the fake STS on Docker, and, on k3s, a Docker
and a restricted Kubernetes member (which relay: a Docker bridge and a pod network do not route to each other here)
and a move from Docker to Kubernetes, after which the pair is direct inside the cluster.

## Zones

A zone is capacity an environment requests beyond its own pod, to deploy into, load-test and debug in:
a Kubernetes namespace, a Docker network for compose apps, or whatever a zone plugin builds (VMs, Android
devices). Three layers decide, and none can grant itself more:

| Layer | Says |
| --- | --- |
| Template (`customizations.islet.zones`) | The ceiling: which kinds, and the most CPU, memory, units (`devices`, `vms`) and zones an environment of this kind may hold. Later layers can only narrow it; a template without zones gives none. Past the ceiling a request is denied, not approved. |
| Policy (`zones`) | Default deny (or `default: allow`, one allow-all rule). Rules match users and templates (globs) and list targets: `dynamic` (a namespace made for the zone), `fixed` (a named, existing namespace, optionally `exclusive`) or `any`. A target may list the `kinds` it covers and the `provider` that builds them. Each target has a quota and a count per environment; each rule a budget across its live zones, `approval` (`none`, `above-quota`, `always`), `approvers`, and an optional `maxLifetime`. |
| The agent | Asks, with a reason, through `islet zone` in the environment (the environment credential, `/v1/environment/zones`). |

**Grant or ask.** Within the target's quota, the count, the rule's budget and its lifetime, a request
is granted at once and provisioned. Past them it waits for an approver (the rule's, policy's, or an
admin; not the environment's owner, unless the rule sets `ownerMayApprove`, for agents that should ask
their own human before they grow) for `approvalTimeout`, then expires. Resizes and extensions follow the
same rules: within limits immediately, beyond them for an approver, for exactly that growth. Declaring
`duration` up front gets long work approved before it starts.

**Lifetime.** A zone follows its environment: deleting the environment releases its zones first, and an
environment that is no longer meant to run (paused by the user or the idle reaper) releases them,
except zones `touch`ed to outlive it for an unattended job. `maxLifetime` is a checkpoint, not a
kill: `agentResponse` before it the zone enters `checkpoint` and the agent must `extend` (granted
within `maxLifetime` from creation, otherwise sent to an approver on the approver's clock,
`approvalResponse`) or release it. Silence from the agent at the deadline, or from the approver past
theirs, releases the zone: nobody is watching it. The broker's reaper runs all of this.

**Apps, and the promise.** A zone holds apps, and the interface is the same on every provider:
`deploy <app>` (create or update), `apps`, `logs <app>`, `remove <app>`, through `islet zone`, the
environment's `/v1/environment/zones/{id}/apps` or the owner's `/v1/environments/{env}/zones/{id}/apps`.
Islet is the only writer in a zone: it applies everything an app deploys and records it, and the
zone's own credentials can read, follow logs, exec and port-forward, but not write. So Islet knows
every object there is, and removing an app, or releasing the zone, removes exactly those, and nothing
else, in a shared namespace as in one of the zone's own. A redeploy removes what the new manifest no
longer lists. Islet also holds the zone to its size: before applying an app it adds up every app's
container limits times replicas and refuses one that does not fit (kinds whose size a manifest cannot
state, DaemonSets and autoscalers, are refused). Apps may not bring the zone's access, limits or network
policy (RBAC, quotas, limit ranges, NetworkPolicies), cluster-scoped objects, or another namespace.

**On Kubernetes** (`zones` in the provider config), a zone is a `namespace` and an app is Kubernetes
manifests (YAML; `helm template … | islet zone deploy` works). A dynamic zone is a namespace
`islet-z-<id>` with Pod Security `baseline` (`zones.dynamic: namespace`, which needs a ClusterRole that
creates namespaces and works in them, or `projectrequest`, OpenShift's self-provisioning, which needs
none); a fixed zone uses one of `zones.fixedNamespaces`, where the provider is admin. The zone gets a
ServiceAccount with a read-and-debug Role, a default-deny NetworkPolicy that lets in the zone's own pods
and the environment's pod, and, in the environment's namespace, an extra NetworkPolicy giving the
environment's pod egress to the zone and `zones.apiServerEgress`. Islet applies objects with
server-side apply (field manager `islet`), into the zone's namespace, labelled with the zone and app
(pod templates too, so the zone's NetworkPolicy always selects them, and
`app.kubernetes.io/part-of: zone-<id>`, so the OpenShift console groups the zone as one application);
containers without resources get `zones.containerDefaults`. Each app's inventory is a ConfigMap in the
zone, written before anything is applied. A ResourceQuota of the zone's size is a backstop where the
provider may create one; namespace admins may not, so in a fixed namespace the size is Islet's check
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
it is ready, failed or gone. Plugin credentials are `{ kind: "env", env, files }`, which `islet zone
connect` writes under `~/.islet/zones/<id>/`. Kinds without apps have no app verbs; releasing gives the
zone back, and that is the promise. Writing one: [zone-plugins.md](zone-plugins.md).

## Broker state, accounts and tokens

All broker state lives in Postgres, so any number of brokers can serve one URL behind a load balancer
(next.md section 11). Migrations are ordered code in `apps/broker`, each applied once in its own
transaction under an advisory lock, so replicas can start together. Secret values at rest (user
credentials, cluster logins, the ES256 signing key) are AES-256-GCM encrypted with one key that every
replica must share (`encryptionKey`); a key-check row makes a wrong key fail at startup instead of at the
first decrypt. The signing key is in the database so every replica's tokens verify against the same JWKS.
Nothing a request depends on is kept in one process: sessions, OIDC flows, invites, the sign-in
limiter's counters, lifecycle leases and background-job claims are rows. `trustedProxyHops` says how many
proxies append to X-Forwarded-For, so the limiter and the access log's hashed address see the client, not
the load balancer.

**Sign-in providers.** `auth.providers` lists them, in the order the sign-in page shows them
(`GET /v1/auth/providers` answers id, kind and label, nothing else): `oidc`, `ldap` and `password`.
Static tokens (`auth.tokens`: CI, a bootstrap admin) stay beside them; each names its user by a lowercase
id, as every user id is, so none is a second spelling of another. A user is their id, whichever
method produced it, and owns environments, providers and templates by that id. Identities are keyed by
`(providerId, subject)`; a new identity becomes a new user unless its provider sets `linkByEmail` and
the ID token's email is verified and belongs to exactly one user.

- *OIDC.* The broker is a confidential client for the console: authorization code with PKCE (S256), a
  `state` stored hashed in `oidc_flows` (single use, 10 minutes), a `nonce` checked in the ID token, and a
  browser cookie whose hash the flow keeps, so a callback finishes only in the browser that started it. On
  https that cookie is `__Host-islet_oidc` (Secure, Path=/, host-only), so a sibling host cannot toss a
  flow cookie of its own into the visitor's browser and sign them in as itself; on plain http it is
  `islet_oidc`. A callback that carries more than one is refused, since which is the browser's own cannot
  be told. The return path is same-origin only, checked again once its dot segments are resolved (`/.//evil`
  resolves to `//evil`). ID tokens are verified against the issuer's JWKS with
  asymmetric algorithms only; `iss` must equal the configured issuer (as the discovery document must also
  say), `aud` must name the client (`azp` too when there are several audiences), and `exp`, `iat` and
  `nbf` are checked with `clockSkewSeconds` (default 60) of leeway. A failed callback redirects to
  `/?signin_error=` with a message that never says which secret was wrong. The CLI's device-flow ID
  tokens are accepted as bearer tokens when the provider lists their audience.
- *Password* (local accounts): argon2id hashes (`Bun.password`), set through one-time invite links that
  an admin makes (`POST /v1/auth/invites`, `isli_` tokens stored as SHA-256, 72 hours by default) since self-signup
  waits for SMTP. Accepting an invite or changing a password (`PUT /v1/me/password`) ends the account's
  other sessions. A pending invite's id is taken: a new identity (or an org) never gets it while the invite
  can still be used. An invite remembers whether its account existed when it was made (migration 33): one
  made for a new account is refused at accept once the id has come to hold identities at another provider,
  so the link never hands over that account; one made for an existing account is the admin's reset of it.
  For a local account that is implied; for one that signs in elsewhere (an identity provider, the directory)
  the invite is refused (409, naming where it signs in) unless the admin sends `reset: true`, since whoever
  signs in there keeps the account too. The answer says `reset`, and the console shows a reset link as one.
- *LDAP* binds as the service account, searches for exactly one entry with the username escaped as an
  RFC 4515 filter value, binds as that entry,
  then checks groups. Its email addresses count as verified (the operator runs the directory), and a
  verified email is what links a new sign-in to an existing account (an OIDC provider's `linkByEmail`). A
  directory that lets people edit their own `mail` attribute breaks that assumption: anyone could type
  another person's address there and be linked to their account. Such a directory sets the provider's
  `emailVerified: false`, and its addresses then link nothing (each sign-in updates the user's flag).

Every failed password sign-in returns the same error after the same minimum delay. Tries are counted
in Postgres (`login_failures`, keys hashed) per username and client address, and per username alone with a
higher limit, so a guess spread over many addresses is slowed too; nothing locks an account for longer
than the window, and a success clears both. A try is counted, in one statement, before the password is
checked, so a burst cannot all be checked before any is counted (one the directory could not answer is
given back); and the username is keyed as a directory compares it (NFKC, trimmed, inner spaces collapsed,
case folded), so `ALICE`, ` alice` and full-width `ａｌｉｃｅ` share alice's counters.

**Token prefixes.** Every secret Islet mints starts with `isl`, one letter for its kind and `_`, so a
secret scanner can match the whole family with `\bisl[vscriwloea]_[A-Za-z0-9_-]{6,}` and a log line still says
which kind of token was redacted (the telemetry keeps the prefix: `islr_[redacted]`). The list is
`ISLET_TOKEN_KINDS` in packages/telemetry/src/redact.ts; a test fails if the broker mints a prefix it lacks.

| Prefix | What it is | Lives |
| --- | --- | --- |
| `islr_` | Personal API token | Until its expiry; stored as SHA-256 |
| `isls_` | CLI session from `islet login` | `auth.sessionTtlHours`; stored as SHA-256 |
| `islc_` | Console session, only ever the cookie | As a CLI session; refused as a bearer token |
| `isli_` | Invite to set a local password | 72 hours by default; stored as SHA-256 |
| `islv_` | An environment's own credential | Rotated on every start |
| `islw_` | A registered gateway's token | Stored as SHA-256 |
| `isll_` | A preview's share link (`?islet_link=`) | Stored as a hash |
| `islo_` | A local server's admin token (`islet server start --local`) | In the data directory's `local.json` |
| `isle_` | An agent enrollment token (`islet agent enroll`) | Once, 15 minutes by default (at most 60); stored as SHA-256 |
| `isla_` | An agent's credential | Until rotated or revoked; stored as SHA-256, kept by the agent in its state directory (0600) |

**Sessions.** A session is an `isls_` token stored as SHA-256 with its user and expiry
(`auth.sessionTtlHours`, default 12, not extended by use). The CLI gets the token in the body of
`POST /v1/auth/login`. The console never sees it: `POST /v1/auth/session` (and the OIDC callback) set it as
the console's session cookie: `__Host-islet_session` (Secure, Path=/, host-only by its prefix) when
`publicUrl` is https, `islet_session` (host-only, not Secure) on a plain-http laptop; HttpOnly,
SameSite=Lax, persistent only with "keep me signed in". A console session (`islc_`) works only as that
cookie: as a bearer token it is refused, so a copy of it cannot mint API tokens from a script (the CLI's
sessions, `isls_`, are bearer tokens). Cookies ignore ports, so **the gateway must be on another host name
than the console**: the broker refuses to start when `gatewayUrl` and `publicUrl` share one, unless
`allowSharedHost: true` says nobody signs in to that console (the CLI's single-user `islet server`, whose
console has no sign-in, and the end-to-end suites set it). A warning was easy to miss, and what it warned of
is an environment's app (any repository's code) being sent the console's session cookie and acting as
whoever opened it. examples/local puts the gateway on `localhost` against the console's `127.0.0.1`. A
request that carries two cookies of one name (session, the OIDC flow's or a forge connection's) is
refused: a browser sends one per path and domain it was set for, so the second was set by someone else
(another path, a sibling host), and which is the browser's own cannot be told. (The CSRF token is a
header, never a cookie.) The gateway also never
passes either session cookie to an app, nor lets an app set one (HTTP and upgrade answers alike). `GET /v1/auth/session` answers the user, the expiry and the session's CSRF
token, an HMAC of the session token, so every replica computes the same one. A request authenticated by
the cookie that changes anything must carry it in `X-Islet-CSRF`; one without is refused before its
route runs. Bearer requests need no CSRF token, which is why `corsOrigins: ["*"]` stays safe: CORS never
allows credentials. `DELETE /v1/auth/session` ends it. Login CSRF (another site signing the visitor's
browser in as someone else) is refused twice over: every JSON route takes a body only with Content-Type
`application/json`, which a cross-site form cannot send without a preflight, and the routes that set the
cookie without one (`POST /v1/auth/session`, `POST /v1/auth/invites:accept`) refuse an Origin other than
`publicUrl`'s (or one `corsOrigins` lists by name), and a `Sec-Fetch-Site` other than `same-origin`.
A JSON body is read up to 1 MiB and refused past it (413) without reading the rest, signed in or not, and a
sign-in's password is at most 1024 characters. A zone deploy is the one exception: its manifest may be up to
1,000,000 characters, so its body is read up to six bytes for each of them (the most JSON writes for one
character) plus 64 KiB. A call's secrets longer than 64 KiB (none is) are matched for
redaction in parts, so no body can make the redaction pattern too large to compile.
No request ends the process. The broker and the gateway note a request's client address when it starts, since a
response that closes early (a refused chunked body) may have lost its connection by the time its close handler
runs. Their event handlers log what they throw rather than throwing it. `islet server start` and
`islet gateway start` also log any exception or rejection that nothing caught (`Uncaught exception; the server
keeps serving`) and go on serving. `apps/broker/src/process.test.ts` runs both as a process of their own and
checks that this last resort is never reached.

**API tokens** are `islr_` (random 32 bytes, stored as SHA-256) with a required expiry (at most
`tokens.maxExpiry` in policy), scopes and optional limits. Scopes: `envs:read`, `envs:create`, `envs:run`,
`envs:pause`, `envs:delete`, `snapshots:write`, `zones:request`, `webhooks:manage`, and `admin` (everything
its user may do). An `envs:create` token can fork an environment it holds the `snapshots` role on, and create one
with `restoreFrom` such an environment's snapshot; a fork's own light snapshot of its source needs no
`snapshots:write` (the fork paragraph above). `apps/broker/src/broker/scopes.ts` maps every route template and method to the scope it
needs; a route missing there needs `admin`, so a new route is closed to narrow tokens until someone
decides. The router answers only the routes `API_ROUTES` (http.ts) lists, as method and template, with not
found before it authenticates; `authz.test.ts` has a row for each (every environment route for every role,
org standing and scope; every other route by who may call it), and fails for a route without one. Connect and `:run` need `envs:run`, so a token without it gets no gateway token and reaches no
runtime or control channel. Limits (`template`, `provider`,
`name` such as `ci-*`) bind creates to them and every other call to environments that match. A `template`
limit is the template's image and commands too: such a token's create may not carry a `spec`, nor a repo
unless `useRepoConfig` is false (its devcontainer.json would choose them instead). Limits reach deleted
environments as well: `:resumable`, `restoreFrom` and `DELETE /v1/snapshots/{id}` see a snapshot only when
its environment (live or deleted) is within them. A session,
static token or OIDC bearer can do whatever its user can. The audit entry for each call records the token
id that acted.

**Ids broker.yaml names are reserved.** Static tokens' users are made at startup, so nobody who signs in
first takes their ids. `auth.admins` names local, LDAP and static users by id, and an identity provider's
people as `provider:subject`: a plain id there is never given to a new OIDC identity (it gets `id-2`), since
whoever signs in at the provider first could otherwise claim it and its admin rights.

**Sharing** (next.md section 17). `POST /v1/environments/{id}/shares {with, role}` shares with a user or
`org:<slug>` at `viewer`, `user` or `admin`; `roles.ts` says what each may do, and every environment route
checks the caller's role, owner included, before anything else (a caller with no role gets `not_found`,
so an environment's existence does not leak). The response's `notes` say what the role allows, including
that `user` and `admin` run commands as the environment's Linux user; clients show them as they come.
Owners share at any role policy allows; admins re-share up to `user`; anyone may remove their own share.
`policy.sharing` can forbid sharing, cap the role or keep it within orgs (`sameOrg`, always on in cloud
mode: a share counts only while the owner is in the org it goes through, a share with an org while the owner
is its member, one with a person while the two are in an org together). `GET /v1/environments?scope=own|shared|any` lists one's own, those shared with one, or both, each
with the caller's `access`. A share is not a way to leave out the control runtime: a viewer is (next.md
section 17). A viewer runs nothing in the environment, so its views (get, list, the event streams) show the
spec's names without values that may be secrets (`viewer-spec.ts`): env maps (containerEnv, remoteEnv,
Islet's env, MCP servers' env and headers, build args) keep their keys with each value hidden, commands,
runArgs, feature options and MCP URLs' queries are hidden, and fields Islet does not know are left out. Snapshots (`DELETE /v1/snapshots/{id}`, `restoreFrom`) go by the caller's role on the
snapshot's environment too, deleted or not (`admin` and up). So do saving a named snapshot (`POST
/v1/environments/{id}/snapshots`, scope `snapshots:write`), restoring one (`:restore`, `snapshots:write`) and
forking (`:fork`, `envs:create`): `admin` and up, never a viewer or a user; listing them is anyone who sees it.
A named snapshot a sharee saves is the environment owner's (a person's or an org's) and counts toward the
owner's named quota, as it goes with the environment. A fork is made within the forker's token's limits.

**An org's data stays in the org.** A fork of a person's environment is the forker's own, and so is the copy
of the snapshot a light fork starts from. A fork of an org's environment is that org's (`org:<slug>`, its
names and quota), as is its copy, whoever in the org made it; so is an environment created with `restoreFrom`
one of an org environment's snapshots. A member who leaves the org loses it with the rest of the org's
environments. Making such a copy the caller's own (`personal: true` on the fork or the create; `islet fork
--personal`; the console's "Make it mine") or another org's (`org` on the create) takes the data out of the
org and needs that org's admin role or its owner's (or an operator admin); anyone else gets 403 saying so and
how to keep it in the org. Someone outside the org it is shared with cannot fork it or restore its snapshots
into a new environment at all, since the copy would be the org's. The fork's plan (and its dry run) says
`org` when it lands in one, which the CLI prints and the console shows ("Belongs to") before it starts. `POST /v1/providers/{name}:check`
is the provider's owner's (an operator admin's for a shared one) and needs the `admin` scope. A deleted environment has no shares: only
those with the owner role on it (its owner; for an org's, the org's owners and admins and the member who
made it) see it, and resume or recreate it, as its owner's again.

**Taking access away reaches open connections.** A connect token lives 15 minutes and a tunnel as long as it
is used, so neither may outlive the access that let it in. When a share is removed or lowered to `viewer`,
or someone leaves an org, changes role in it, or the org is deleted, the broker works out who can no longer
connect to which environment (their role is computed again, so anyone who keeps access through another
share or role is left alone; when an owner leaves an org, the people their environments are shared with, and
the org's members where an environment of theirs is shared with the org, are checked too, since under
`sameOrg` those shares stop counting) and records it (`revocations`, migration 32: `all`, since
no role that cannot connect may open previews; `connect`, for someone who could still open them, is kept in the
protocol and the gateways honour it). Every gateway asks `GET /v1/internal/revocations?after=<cursor>` every 10 s, in pages of 1000 by the
revocation's id (which only grows; many made at once share a time; brokers insert them one at a time, under a
table lock, so ids commit in order and no smaller one can appear behind the cursor), asking again while pages come back full
(`revocationCheckMs`; the operator's with the gateway secret, a registered one with its `islw_` token and
only for environments on its providers), cuts their open tunnels and responses opened with a token issued
before the revocation, and refuses such tokens for the next 16 minutes. A gateway that starts asks for the
last 16 minutes. Like a share link's re-check, this fails open: while the broker does not answer, open
tunnels stay, and are cut on the first check that works. An agent's gateway asks once at start and then gets the same pages with the
agent's polls (`revocations` in `POST /v1/agent/poll`, offered by the registration's `pollRevocations`): it
learns of a revocation when the next poll answers, at most `pollWaitSeconds` (25 s) later (with adaptive polling,
`pollIdleSeconds`, 30 s, and up to 10 s more while an instance trusts the newest revocation it read), and asks itself again only when no poll came back for that long and 35 s more.

**Orgs** are optional. An org has a slug (from the same namespace as user ids, so `slug/name` addresses
are unambiguous: an org cannot take a user's id, and a new identity, an invite or an LDAP user never gets an
org's slug, and the broker refuses to start while a static token's user is one, naming it; `slug/name` resolves to the org's environment first) and members with `owner`, `admin` or `member`. Environments made with `org` set are owned
by `org:<slug>`; the org's owners and admins have the owner role on all of them, and so does the member
who made one while they are a member; other members have only what is shared with the org. Nobody outside an org learns anything about it. When a member leaves or is removed,
what they made in the org is paused at once (a pause that fails is retried by the job a minute later, then
twice as long each time up to an hour), archived after `orgs.offboarding.archiveAfter` (7 days) and
deleted after `deleteAfter` (30 days) by the `offboarding` job, unless an admin takes it over first, or
they are added back (then it is theirs again, still paused). Deleting an org (its owners, once it owns no
live environment) removes its members, shares, retention choice and gateways, and leaves a tombstone: its
slug stays taken while anything is kept under `org:<slug>` (deleted environments, snapshots, audit
entries), so nobody else becomes their owner by taking the slug; the retention job frees it after.

## Forge credentials

Users connect forge accounts (the operator's `forges`) in the console, and environments get fresh
tokens for them without anyone signing in inside the environment.

**Connecting.** `POST /v1/forges/{host}/oauth:start` stores a random state and PKCE verifier (hashed
and encrypted, ten minutes, single use) with the user, and sets an HttpOnly cookie that binds the flow to
this browser; the forge redirects to `GET /v1/oauth/callback`, which needs both, exchanges the code, asks
the forge who the token belongs to, and redirects to the console. The cookie stops an attacker from
completing their own authorize link in a victim's browser, which is why, as the OIDC flow's, it is
`__Host-islet_oauth` (Secure, Path=/, host-only) on https: a preview's page could otherwise set one for
the parent domain (document.cookie) and finish the attacker's flow with the victim's forge account. On
plain http it is `islet_oauth` on the callback path. A callback that carries two connects nothing. The
gateway also keeps apps from setting any of these names. A personal access
token (`PUT /v1/forges/{host}/token`) is checked against the forge's user API first. Disconnect revokes
an OAuth grant at the forge; a personal token is the user's to revoke.

**Freshness.** A broker loop refreshes OAuth tokens within ten minutes of expiry, single-flight per
account in each replica and under a one-minute lease in the database across replicas (GitLab rotates
refresh tokens, so two concurrent refreshes would revoke each other). A failed refresh is shown as
`error` and audited once; the account stays connected until its token expires.

**Delivery.** At create the broker mints `islv_…` for the environment (when it has forges or policy has
Artifactory), stores only its hash, rotates it at every start (recovery restarts included) and clears it
on delete. It reads one thing: `GET /v1/environment/credentials`, the owner's unexpired tokens for
configured hosts that policy's `forges.allow` and the spec's `customizations.islet.forges` (when set)
both allow, plus the owner's Artifactory token, rate-limited per environment (`/v1/environment/forge-tokens`
stays for older bundles). Inside, the credential agent fetches at start, every five minutes and two minutes before
the earliest expiry, and atomically rewrites, on tmpfs and private to `remoteUser`: gh's
`/run/islet/forge/gh/hosts.yml`, glab's `/run/islet/forge/glab/config.yml`, and the token file
`/opt/islet/bin/git-credential-islet` answers `get` from (https only). Runtimes and hooks get
`GH_CONFIG_DIR`, `GLAB_CONFIG_DIR` and git config through `GIT_CONFIG_COUNT` (a helper per host, plus an
include the agent rewrites for hosts connected later); as root, `/etc/gitconfig` includes the same file
and `/etc/profile.d/islet.sh` exports the directories. `GH_TOKEN` and `GITLAB_TOKEN` are deliberately
not set: they would override a harness's own per-host settings and cover a single host. Nothing goes to
the persistent disk. When the broker is unreachable the agent keeps the last good files, retries with
backoff and notes it in bootstrap.json's `forge`. Cloning (the bootstrap clone and the broker's read of
a repo's devcontainer file) uses the owner's forge account for the repo's host first, then a per-user
credential named by the hostname.

**Network.** Environments must reach `environmentBrokerUrl` (default `publicUrl`). The kubernetes
provider adds `brokerEgress` CIDRs to every environment's NetworkPolicy; for user clusters the broker
adds an IP-literal `environmentBrokerUrl` itself.

## Artifactory and package sources

On an air-gapped network Artifactory holds everything there is. policy.yaml's `artifactory` names it, one
**default** repository per ecosystem (pypi, npm, docker, apt and rpm per distribution release, maven, go),
the repositories templates may pick instead (`allowRepos`), and `osPackages`. Policy rather than broker
config, because the resolver stamps it into the spec (`customizations.islet.operator`, replacing whatever
a layer wrote there): providers pass it through unchanged, bootstrap reads it, and the builder's preview
shows exactly what an environment gets. A template's `customizations.islet.packages` can only move an
ecosystem's default within `allowRepos`.

**Defaults only.** Tool configs name the default repository and nothing else, never extra indexes:
pip and uv would otherwise take the highest version from any index, which is dependency confusion. When a
package is not in the default, the agent asks `find_package` (the `artifactory` MCP server, or
`islet package find`), which tries the default and then **every** repository of that package type from
Artifactory's list, local, remote and virtual alike, through each ecosystem's native index (PyPI simple,
npm metadata, docker tags, maven-metadata.xml, GOPROXY, AQL on `deb.name` / `rpm.metadata.name`), and
returns where it is with the install command for that repository, never naming a tag or dist-tag the
repository lacks. Repositories the token cannot read are reported as skipped. Only
"found nowhere" means unavailable, and then close names come back.

**Self-service.** `islet package setup <ecosystem|all>` writes or repairs tool configs at any time (a tool
installed mid-task), idempotently and merged with what is there: our own file on tmpfs if a tool or the
user changed it, else the user's `~/.npmrc`, `~/.config/uv/uv.toml`, `~/.docker/config.json`,
`~/.netrc`. Everything sits under `/run/islet/pkg`, and tools find it through env vars set for runtimes,
hooks and login shells (`NPM_CONFIG_USERCONFIG`, `PIP_CONFIG_FILE`, `UV_CONFIG_FILE`, `NETRC`,
`DOCKER_CONFIG`, `REGISTRY_AUTH_FILE`, `GOENV`, `MAVEN_ARGS=--global-settings …`). Maven's file is global
settings because Maven itself merges the user's `~/.m2/settings.xml` over it; rewriting the user's XML
would be fragile and miss their later edits, so `doctor` instead reports a user `<mirror>` of `*` or
`central`, or a `islet` server, that takes precedence. The directory and what
root reads (config, CA, root's copy of the token) belong to root, the tool configs in `user/` to
remoteUser, so remoteUser cannot steer what `sudo islet package setup apt` writes. The credential agent
rewrites them all at every token refresh. apt and dnf need fixed paths on the root filesystem
(`/etc/apt/sources.list.d/islet.sources` with `Signed-By`, `/etc/apt/auth.conf.d/islet.conf`,
`/etc/yum.repos.d/islet.repo`): those files hold the token too, mode 0600, but never on the persistent
disk. The image's own sources are moved aside as `*.islet-disabled`.

**Limited sudo.** OS packages need root. With `osPackages: allow` and init running as root, bootstrap
writes `/etc/sudoers.d/islet` for remoteUser, NOPASSWD, naming only wrappers in `/usr/local/sbin`
(`apt-get`, `dnf`/`yum`) and `islet package setup|install apt|rpm`. sudo's `secure_path` finds the wrappers
first, so `sudo apt-get install jq` works as typed; under sudo they let through only install and
update/makecache of plain package names and run the real package manager. A rule for
`/usr/bin/apt-get install *` itself would be root for anyone (`-o Dpkg::Pre-Invoke=…`, local `.deb`
files). A package find reports in another apt or rpm repository installs with `sudo islet package install
<apt|rpm> <package> --repo <repo>`: that repository is added for the one transaction with the same
credential and trust, limited to the packages named (an apt pin on its Release fields, refused when
another source's are identical; yum's `includepkgs`), and removed afterwards. Where init is not root
(OpenShift's restricted SCC) or the image has no sudo, nothing is written and every command, and the
agent's instructions, say OS packages must come with the image or template.

**Instructions.** Every installed agent reads the environment's instructions from its user-scope file:
`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`, never the repository. Layers
add rather than replace: resolution keys each layer's `customizations.islet.instructions` by layer (like
hooks), and policy joins them under headings with the operator's `instructions` always first (Islet's
built-in block when policy configures Artifactory and sets none), so no later layer can drop it. Users
add theirs in their overrides. Bootstrap fills `{{…}}` placeholders from the real configuration
(`{{artifactory.pypi.default}}`, the apt repository chosen for this release, `{{osPackages}}`,
`{{forges}}`, `{{workspace}}`) and writes the text between `<!-- islet:begin -->` and
`<!-- islet:end -->`, replacing only that region at every start, because the home directory persists and
the rest of the file is the user's.

**Trust.** `ca` (policy) and `artifactory.ca` are installed into the system store as root
(`update-ca-certificates`, `update-ca-trust`) and always exported as a combined bundle on tmpfs
(`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `PIP_CERT`, with
`NODE_EXTRA_CA_CERTS` and `UV_NATIVE_TLS=1`), plus `certs.d/<registry>/ca.crt` for docker and podman. The
same mechanism makes a TLS-intercepting proxy work.

**Images.** Environment and bundle images can come from Artifactory's docker registry like any private
registry: Docker hosts log in themselves; Kubernetes providers list `imagePullSecrets`, and the console's
connection test warns when one is missing from the namespace.

## Agents

An agent (`islet agent start`, docs/agent.md) runs providers outside the broker: it holds their credentials,
runs the gateway for their environments, and reaches the broker only through HTTPS requests it starts. The
broker side is apps/broker/src/broker/agents.ts; the agent is apps/broker/src/agent/ (agent.ts, config.ts,
policy.ts, state.ts), started by apps/cli/src/commands/agent.ts.

**Tables.** `agent_enrollments` (an `isle_` token's SHA-256, its owner and expiry, when it was used),
`agents` (id `ag-…`, owner, name, the `isla_` credential's SHA-256, version, last poll, its registered gateway,
revocation) and `agent_calls` (one row per call: agent, provider, verb, a dedupe key, whether background work
asked, the request and the result sealed with the encryption key, the error, state `queued`, `leased`, `done`
or `expired`, lease and expiry times, attempts). A provider an agent registers is a `providers` row of kind
`agent` whose settings name the agent and keep the capabilities it reported, so listings, policy checks and
`capabilities` work while it is offline. `Agents.client(row)` is that row's `ProviderClient`: every verb but
`capabilities` is a queued call.

**Endpoints.** The person's, with their own token: `GET /v1/agents`, `POST /v1/agents/enrollments`,
`DELETE /v1/agents/{id}`. The agent's, with its `isla_` credential (or, for the first, the `isle_` token in
the body): `POST /v1/agent/enroll`, `POST /v1/agent/register` (its providers, capabilities and gateway URL;
answers with a new `islw_` gateway token when the gateway is new or the agent asks), `POST /v1/agent/poll`
(held up to `agents.pollWaitSeconds`; `working` renews the leases of calls still running; with adaptive polling, held
only while the agent is hot, see below),
`POST /v1/agent/calls/{id}/result` and `POST /v1/agent/credential:rotate`.

**A call.** `Agents.call` inserts the row (or, with a dedupe key, finds the queued or recently finished one:
a retried create and a job's next pass are the same call) and then reads it every `pollIntervalMs` until it is
done. A poll first looks for queued rows of that agent (the one indexed query an empty poll costs), then claims
them with an update that requires `state = 'queued'`, so two pollers never take one call. The answer is written
once (`where state in ('queued', 'leased')`): a repeat is `accepted: false` and changes nothing, and since the
waiter reads the row, the answer may be posted to any broker instance. A user's call to an offline agent (no
poll for `offlineAfterSeconds`) fails at once with `backend_unavailable`, and one nobody takes before its
deadline is expired rather than run later. Background work's calls wait `backgroundWaitSeconds` (not at all
when the agent is offline), then leave the call queued (up to `callTtlSeconds`) and fail retryably; the job's
next pass finds the same call by its dedupe key and takes its answer. A `status` is never queued for an offline
agent, and a repeat takes one at most 10 s old, so an agent that comes back finds no backlog of them.

An answer belongs to one operation. Each row records the environment it acts on (`env_id`); a lifecycle verb
(create, delete, pause, resume, snapshotRestore) voids the answers of the environment's other operations
that nobody took, so a pause after a resume runs again instead of taking the pause before it. A finished
call's answer is attachable for `attachWindowSeconds` (600). The `agent-calls` job requeues calls whose lease
lapsed (attempts + 1), expires calls past their TTL that are queued or whose lease lapsed (a call the agent
keeps in `working` is never expired, so a job's next pass never runs it twice), and deletes finished ones after
`keepCallsHours`. An answer to a call that expired anyway is recorded. The job also settles creates: an answered
create whose environment the control plane does not know (the broker waiting for it died, or a function hit its
maximum duration) is deleted on the agent, a minute after its caller took the answer, or after the attach
window when nobody did. A user's request on an environment whose lease someone else holds fails at once when
the environment's agent is offline, instead of waiting for the lease.

**Control calls.** What the broker does by dialing an environment's control runtime becomes a typed call for
an agent's environments, since the broker cannot reach them: `control.run` (POST `:run` without an upgrade,
and the light snapshot's pack) and `control.context` (a rename). The
request carries a gateway token for that environment's control runtime, scoped to the one action; the agent
dials its own gateway with it and posts the exit and at most 1 MiB of each stream (`AGENT_RUN_OUTPUT_LIMIT`).
The WebSocket form of `:run` is refused for agent environments: clients connect to the agent's gateway, whose
URL `:connect` gives them.

**Its gateway.** The `gateways` row an agent registers is trusted because the agent's credential registered it:
`GET /v1/gateways` shows it with the agent, `:check` never dials it (it is often on 127.0.0.1 or behind NAT)
and reports it verified, and connect never refuses it over a check.

**The agent.** It enrolls once (state dir 0700, files 0600, written atomically), registers at every start,
then polls. Each call is checked against `agent.yaml`'s policy, run, written to the JSONL audit log (ids,
verb, outcome, code, duration; never the request) and answered. The answer is saved under `pending/` until
the broker takes it, so an agent restarted between running a call and posting its answer posts that answer
instead of running the call again. A refused credential is read again from the state directory (a rotation);
refused again, the agent stops. `islet agent start --enroll <token>` with a kept credential the control plane
refuses (the agent was revoked) enrolls again with the token; `islet agent status` and `rotate` find the state
directory as `start` does, `stateDir` in agent.yaml included. A call runs with its secrets in the telemetry scope, and its error is redacted
before it is posted; the broker redacts it again against the call's own request before it stores it.

**Custody.** `agents.custody` (`agent-only` by default in cloud mode) decides whether provider credentials may
be in broker.yaml, the API (`/v1/providers` with credentials, user provider kinds, bucket keys) and the
database. Under `agent-only` all of those are refused (`AGENT_ONLY_CUSTODY` in providers.ts), and light snapshots
go only to agents' own stores: an environment on no agent with a store is refused (`SnapshotStores.choose`).

**Light snapshots on an agent.** An agent with a `snapshots` section registers its store's name, kind and
location (`storeLocation`: a hash of the S3 endpoint, bucket and prefix, or the host and directory) and the URL
environments reach it on. An environment on one of its providers gets that URL as `islet.snapshotUrl`, and the
bundle puts and gets its archive there (packages/bundle/src/snapshot.ts). The agent passes the environment's
credential with its own to `POST /v1/agent/snapshots:begin` (the id and key), writes the archive, and records
it with `POST /v1/agent/snapshots` (id, size, SHA-256); a restore asks `:restore` and confirms `:restored`
before the last byte. The row's store is `agent:<location>/<name>`. Where the broker needs the archive itself,
it opens the owner's bucket with the same location if there is one (custody broker); otherwise it asks an agent
of the owner's with that location by call (`snapshots.copy` for a fork or a named copy, `snapshots.delete`,
queued without waiting). An agent's environment restores what is at its store's location, or, under custody
broker, what the broker reads, which the agent fetches from `GET /v1/environment/snapshot`.
`Snapshots.whyNotRestorable` decides this, and create, resume, restore, move and fork call it before anything
changes, so what cannot restore is refused up front with what to configure.

**Several agents.** Provider names are per owner across every source: an agent registering a name another
live agent of the owner holds is refused with `conflict`, naming that agent; so is a name the owner defined on
the broker, and the name of one of the broker's own providers (broker.yaml), which the agent's would hide. A revoked agent's names are free again; its environments stay, and their calls fail until a
provider of that name is registered.

**Tests.** apps/broker/src/broker/agents.test.ts (enrollment, rotation, revocation, file modes, the lifecycle
on an agent, owners, duplicate names, offline and recovery, policy and audit, first answer wins, lease lapse,
purge, two brokers on one database, custody); apps/broker/src/broker/agent-snapshots.test.ts (two agents sharing a
store: move, fork, resume of a deleted environment and deletes across them; refusals up front; agent-only custody;
a restore fetched from the broker); stores.test.ts (an agent's S3 store that is also the owner's bucket, both
ways, on MinIO); apps/broker/src/broker/agent-calls.test.ts (a later operation
never takes an earlier one's answer, a call being run never expires, orphaned creates are deleted, a broker
killed with SIGKILL while it waits for a create, offline agents and status calls); apps/cli/src/commands/agent.test.ts (a real `islet agent start`
process); test/agent.e2e.test.ts (two brokers behind test/load-balancer.ts with external ticks, the memory and
Docker providers on an agent, the agent and a broker killed mid-call, a scan of `pg_dump`, logs and answers for
provider credentials, and light snapshots in the agent's store: a move from the memory provider to Docker,
archive and resume, a deleted environment resumed, a fork onto a second Docker provider); apps/broker/src/agent/kubernetes.e2e.test.ts (a real cluster); the leak test's agent
round.

## Provider kinds

What a provider needs (its settings, how it signs in, what it checks and what it needs to be granted) is
data: a `ProviderKindDefinition` in [`provider-kinds.ts`](../apps/broker/src/broker/provider-kinds.ts) with a
`view` that `GET /v1/provider-kinds` serves. The view lists fields (text, url, secret, multiline, boolean,
list, choice; each with a label, a hint, a pattern and conditions on other fields), the setup steps and
artifacts, and the permissions. The console's wizard and `islet provider add <kind>` render any kind from
it, and the broker validates, tests and builds providers through the definition, so a new kind needs no
console or CLI change (`ProviderForm.test.tsx` renders one only the broker knows). Every value a person
typed into a kind's form is personal, and every `auth.` value secret (`formValues`), so a new kind is kept out
of telemetry without code of its own. Every value given is checked against its field's type, size, pattern and
choices, shown or not, and values for fields a condition hides are dropped before the kind sees them. An edit
leaves out empty text and empty lists, so the stored values stay. The built-in kinds are
`kubernetes`, `openshift`, `aws` ([aws.md](providers/aws.md)) and `hetzner` ([hetzner.md](providers/hetzner.md));
`BrokerOptions.providerKinds` adds more.

A kind's `define` is given the owner's user id, and its `viewFor(owner)` serves that user's view when it holds
something of theirs (the AWS kind's ExternalId). The `KindContext` gives a kind its own secrets
(`secret(purpose)`), derived from the broker's encryption key so every replica agrees, and the broker's logger,
so what its providers log in the background passes the broker's redaction.

## User-defined providers

Users may register their own Kubernetes or OpenShift clusters, AWS accounts or Hetzner Cloud projects
(`userProviders.enabled`). The
broker runs the kind's provider in-process for each one, with the user's credentials. An environment
records the provider's scope, owner and name, and every later verb routes by that record, so someone
an environment is shared with reaches the owner's cluster. A provider cannot be deleted while it still
has environments.

The broker connects to URLs users type in, so: API servers must be `https://` and TLS verification
cannot be skipped unless the operator sets `allowInsecureTls`; kubeconfigs may not reference local
files (a `tokenFile` would send the broker's own service account token to the user's server); exec
plugins are not supported. A kubeconfig provider keeps the context it used by name (the kubeconfig's current
context unless one is chosen; `context: ""` asks for the current one), so a rotated kubeconfig never moves it to
another cluster: an edit whose kubeconfig would point it at another API server is refused unless the context is
chosen explicitly (the console offers "the kubeconfig's current context" as a choice). Users can still point the broker at internal HTTPS endpoints; filter the
broker's egress if that matters. The connection test uses access reviews, so it needs no rights beyond
what the provider itself uses.

Endpoints on a user cluster are cluster-internal service addresses, so the gateway that proxies to
them must be able to reach that cluster's services (typically a gateway running inside it).
Egress for each policy network profile on user clusters comes from `userProviders.networkProfiles`.

## Environment names

The envId stays the canonical key: provider calls, the gateway's hosts and tokens, share links and the
audit trail all use it. A name is how people address an environment. It is unique per owner among
environments that are not deleted (a partial unique index on `(owner, name)`), 1 to 39 lowercase letters,
digits and single hyphens, and never starts with `env-` (nor `snap-` or `z-`, the snapshot and zone ids), so
it cannot be taken for an envId; every envId a provider gives starts with `env-`, and the broker refuses
(and deletes) one that does not. Provider and template names refuse the same prefixes; ones stored before
that rule are still accepted (a template update does not check the name it keeps; a copy without a name
drops every id prefix, or is called `copy` if nothing valid is left), and registered as personal explicitly (`addPersonal(…, { idShaped })`)
wherever they are known to be names. A create without one gets a generated name (`brisk-otter`, then with a
short suffix once several are taken), picked again when another create takes it first, so every client
shows one; the migration gave existing environments `environment-<hash>`.

Every route that takes `{id}` resolves it in this order: an envId the caller may see; the caller's live
environment of that name; `owner/name` (its slash percent-encoded), the owner's live environment, if it
is shared with the caller or the caller is an admin; and for `resume` only, the caller's newest deleted
environment of that name that has a snapshot. Deleting an environment frees its name; resuming a deleted
one gives the new environment the old name when no live one has it, reads the repo's own config only if
the deleted one's create did (`use_repo_config`, migration 13; rows from before it count as `true`, and a
recreate copies it), and can be done again once the resumed one is deleted
too (a retry returns the live one); `:recreate` takes a name too (the caller's newest recently deleted
environment of it). A repo that cannot be read is said in one sentence with what to do next (no such
ref, no repository, a sign-in Islet lacks, an unreachable server), with the request path of the field,
and never with a credential from the URL. A repo URL carrying one (any user name outside ssh, a password,
or a `private_token`, `access_token` or `token` parameter) is refused with `repo.url`, wherever the resolved
spec got it (the request, a template, the user's overrides), at create and in the spec check: the token
belongs in a repo credential. One stored before that is never shown (environments and their spec strip
it), and resumes and recreates without it; an ssh URL keeps its user name (`ssh://git@…`), which is who to
log in as, not a secret. `PATCH /v1/environments/{id}` with
`{ name }` renames (the owner or an admin only); an event stream resolves the name once, so it follows its
environment through a rename. Names are personal data in telemetry: they arrive in request bodies and
paths, both scoped by the request (each part of `owner/name` too), a create scopes the name it gives
(generated ones included) and the labels, and a provider call carries its row's name, its former names
(`former_names`, which a rename appends to, since a provider may still say the old one) and a user
provider's own name in the call's scope. Names are scrubbed as whole tokens at any length (`addEnvironmentNames`), in
their own case (they are lowercase: the name `api` leaves "API error" alone), also right after an encoded
slash (`alice%2Fml`); a name of four characters or more is personal too, and that goes in any case.
Request paths never register route words, or Islet's ids where a route puts one, as names. The matchers are built once per
change, when something is next scrubbed, so a call over hundreds of environments stays linear. A log
line's `msg` is a fixed sentence and is never searched for names. Logs and spans name environments by
`env_id` only.

## The CLI

One `islet` binary (next.md sections 2 and 16) is everything a person, a script or a container runs.

**The command tree** is a list of `Command` values (`apps/cli/src/registry.ts`): a path (`["new"]`, or a group
and its verb, `["snapshot", "list"]`), the arguments and one-line summary `islet help` shows, the section of
section 2 it is listed in, its usage text, and `run`. `islet help` is drawn from the list alone, sections in
section 2's order. `registry.test.ts` holds the shape rules for every command: whole lower-case words; a group
never acts without its verb, so no top-level command shares a group's noun (`islet token` alone prints the
group's help and exits 2); only `-h`, `-f` (follow) and `-y` (yes) as short flags; and every line of help,
group help and usage within 80 columns.

- **Where commands live.** `commands/index.ts` lists what every build has; `commands/full.ts` adds what only
  the full build has (`server`, `gateway`, `provider`, `airgap`). A new command is a file under `commands/`
  and one line in a list. Commands designed but without a backend are `planned(path, section, phase, what)`
  lines in `commands/planned.ts`: typing one prints `islet move is not available yet (phase 4b: moving
  an environment to another provider)` and exits 1; help leaves them out and typo suggestions never point at them, so nobody
  is sent to a command that only fails. A group's help lists its planned verbs on one line. The phase that
  builds a backend replaces its line with the command (2b: `shell`, `run`, `ssh`, `logs`, `port`; 3:
  `snapshot save|restore|delete`, `fork`).
- **Commands that only work inside an environment** (`zone`, `package`) are listed only there (the
  contract's `ISLET_ENV_ID` is set) and still run anywhere; `environment boot` (the entrypoint) and
  `environment echo` (the test runtime) are hidden. Inside, `<env>` defaults to the environment itself.
- **`<env>`** is a name, `owner/name` or an envId, passed to the broker, which resolves it. Missing, a
  terminal (stdin and stderr both) gets a numbered pick list; without one it is a usage error.
- **Results and errors.** With `--json`, stdout carries only JSON: the API's own object (environments keep
  fields the CLI does not model, such as the resolved spec; `list` prints the API's `{ items }`, every page
  in one, with `--all` adding the deleted ones a snapshot can bring back), or for a command the API answers
  with nothing, a small result object (`{ id, revoked: true }`). An error is the API's `{ error }` object on
  stderr (`not_available` for a planned command). `--json` is non-interactive: nothing is asked, so a missing
  `<env>` is a usage error and a destructive command needs `--yes`. Without `--json`, every result ends with
  `next: <command>` (`islet open` only when the environment has a web runtime, by the broker's runtime
  list; else `islet status`), and errors with a known fix name it (`islet login`, `islet list --all`,
  another name for a taken one). Waits print one progress line on stderr, rewritten in place on a terminal
  with the elapsed time after 3 s, one line per change otherwise. Destructive commands (`delete`, `instance
  remove`, `provider remove`, `token revoke`, `credential delete`, `override clear`) say what goes and ask
  for the name; `--yes` skips the question, and without a terminal it is required. A config file from an
  earlier CLI (`servers`) is read as instances, and nothing in the file the CLI does not know is dropped.
- **Exit codes** (the zone verbs too): 0 success, 1 failure (and planned commands), 2 usage, 3 `not_found`, 4 `unauthorized`,
  `forbidden`, `policy_denied` and `quota_exceeded`, 5 `backend_unavailable`. `islet run` (2b) exits with
  its command's code.
- **Typos** are matched by Damerau-Levenshtein distance against what this build lists, plus the names
  section 16 renamed (`create` suggests `new`, `connect` `open`, `mirror` `airgap mirror`).
- **Instances.** The config file (`$ISLET_CONFIG`, else `$XDG_CONFIG_HOME/islet/config.json`, mode 0600)
  holds `instances` and `current`. `--instance` picks one per command; `ISLET_URL` with `ISLET_TOKEN`
  bypasses the file (CI). `logout` forgets the tokens and keeps the instance; `instance remove` forgets it.

**One binary, three roles.**

| Command | Runs |
| --- | --- |
| `islet server start --config broker.yaml` | the broker, and the gateway in the same process when the file has a `gateway` section (`--no-gateway` leaves it out) |
| `islet server start --local` | the broker and gateway on localhost, the Docker provider, and PGlite with its data in `~/.local/share/islet/local`; it signs the CLI in as the local user |
| `islet gateway start --config gateway.yaml` | a gateway on its own |
| `islet provider serve <kind> [options] <verb>` | a built-in provider (`docker`, `kubernetes`, `ssh`, `devpod`, `memory`) over the CLI transport, or with `--serve` over HTTP; broker.yaml names it as a provider's `cli` |
| `islet environment boot` | init, as the container's entrypoint (the bundle's slim build) |

`--local` uses PGlite (Postgres compiled to WebAssembly, one connection, through the adapter the tests use)
rather than a Postgres server: nothing to install, and its data survives a restart. Its WebAssembly and data
files are embedded in the compiled binary with Bun's file imports. Before it starts anything it checks that
both ports (`--port` and the next) are free, that the data directory is not in use (a `local.pid` honoured
while that process lives), and that the bundle is usable: `--bundle` (a directory or an image), else a
checkout's `packages/bundle/dist`, else the published image, which must be present or pullable; it prints
which one it uses. A failure while starting closes what started and exits non-zero. The data directory is
0700 under umask 077, and what PGlite writes is made owner-only (its file system writes 0666). The local
instance's token and gateway secret are generated once into `local.json`; the default template is
Debian with git, curl and ssh (`buildpack-deps:bookworm-scm`) with user `dev`, so `islet new --repo` can
clone. Its policy allows everything, as with no policy file, and turns snapshots on, kept in
`<data>/snapshots`, so fork and resuming a deleted environment work. `ISLET_DOCKER_NAME_PREFIX` replaces the
containers' `islet-local` prefix, for a second local server on one Docker. The CLI's instance is `local` for the default port and data directory, `local-<port>`
otherwise, and the banner says when the current instance changed. The provider child gets an allowlist of
the shell's environment (PATH, HOME, the Docker and OTLP variables; `inheritEnv: false` in its provider
config), never its tokens or cloud keys. Only the `open` network profile is mapped, to Docker's bridge:
there is no egress control, so `restricted` is refused rather than run open. Environments reach the broker
on Docker's bridge address.

**The console** is embedded in the full build: `build.ts` builds apps/web into `apps/cli/dist/.console`,
runs apps/site's build into the same directory (see [The public site and the docs](#the-public-site-and-the-docs)),
and compiles a generated entry that registers each file (a Bun file import) before bin.ts runs. `server start`
writes it out once into `<dataDir>/console-<hash>` and serves it, unless broker.yaml names `ui.dir` or a
checkout has `apps/web/dist`. **Self as provider.** A provider whose `cli` starts with `islet` is this same
binary, so `["islet", "provider", "serve", "docker"]` in broker.yaml works compiled or from source. A
provider that starts processes of its own gets the same command: devpod's detached `devpod up` worker is
`islet provider worker devpod` (hidden).

**The slim build** (`apps/cli/src/environment-bin.ts`) is the same tree without the server, gateway,
provider and airgap commands, and without their code (the broker, PGlite and the providers), so the
bundle's program stays close to Bun's own size. Typing one of those there says it is not in the
environment build. It puts the image's `BUN_OPTIONS`, `BUN_BE_BUN` and `NODE_OPTIONS` back before anything
runs (lib/islet moved them aside). Under `sudo`, `/usr/local/sbin/islet` (written by bootstrap when policy
allows OS packages) runs the bundle's `islet`; the sudoers rule allows exactly `islet package setup
<eco>` and `islet package install <eco> *`, and the `apt-get` and `dnf` wrappers run `islet package os`.

## The public site and the docs

`apps/site` builds static files into the console's directory (`bun apps/site/src/build.ts --out <dir>`; apps/web's
`build` and the CLI's full build run it): `docs/**` from the Markdown pages `nav.ts` lists (docs/design is not
published) and the API reference generated from docs/api/openapi.json, `docs/search.json` for the docs' search,
`site/index.html` for the landing page, and the site's own stylesheet, script, fonts and price table under
`/_site/` (not `/assets/`, which the console's build owns). Pages are HTML from template literals and Bun's
Markdown renderer; the one script is bundled by Bun.build and adds copy buttons, search, the calculator and the
terminal playback, and every page reads without it. Nothing is loaded from another origin, so the same build
serves air-gapped, and no page has an inline script (the console's CSP).

The broker's static handler (`static.ts`) serves `/docs/<page>` from `<page>.html` or `<page>/index.html`, and
`docs/404.html` with 404 for any other path under `/docs`, in both modes. `/site/**` is never served directly.
In cloud mode, `/` without a session cookie is the landing page and with one is the console (`Vary: Cookie`);
self-hosted, `/` is always the console's sign-in. `GET /v1/exchange-rates` (public) gives the calculator the
broker's exchange rates, so it shows every amount in US dollars as the console does. It serves only the rates
the broker already holds (`Currencies.held`) and never fetches for the request: each broker asks its rates
source when it starts and hourly after (`startRefresh`, with the in-process timers; in external mode signed-in
requests that need rates refresh them), and the ECB's are fetched at most once a day whatever asks.

What the pages say is read from the code, and `apps/site/src/site.test.ts` fails when it drifts:
docs/reference/cli.md is written from the CLI's command definitions (`bun run generate`); the providers table
from each provider's capabilities; the plans from the broker's billing defaults; every `islet` line in the
docs must name a command whose usage lists its options; every link and anchor must resolve; the copy is held
to a banned-word list (`apps/site/slop-allow.txt` for the exceptions). The landing page's terminals are
recorded from the real CLI against a broker, a gateway and two in-memory providers priced from the bundled AWS
and Hetzner sheets that run the bundle's control server and snapshot code (`apps/site/src/demo.ts`,
fixtures/demo.json); the test records them again and compares.

## Templates and the public catalog

A bare template name means the caller's own template, then a shared one of that name; `author/name`
means the caller's own or a public one. User templates reach the resolver as `author/name`, so they
never collide with names the operator keys warm pools on. Environments store the resolved spec, so
editing, unpublishing or deleting a template never changes existing environments.

## The API document and the SDKs

`apps/broker/src/openapi` turns the broker's route table into an OpenAPI 3.1 document. `API_ROUTES`
(http.ts) is the list of every route the broker answers; `ROUTE_DOCS` (openapi/routes.ts) gives each one
its operation id, summary, tag, and the Zod schemas of its body, query and answer (or what it streams:
NDJSON, SSE, gzip, a redirect, a WebSocket). Nothing about paths is written twice: a route added to
`API_ROUTES` appears in the document at once, as `x-islet-undocumented` with a derived id and its method
and path as the summary until it is described; the test lists such routes without failing. Path parameters
are named after the word before them (`/v1/orgs/{org}/members/{member}`; a word with no entry is made
singular, and a name the path already has gets a number, so `/v1/budgets/{id}/{id}` is
`{budget}/{budget2}`). Each operation's security comes from `routeAuth` (broker/route-auth.ts), the table
the router itself follows: it answers every route that is not `signed-in` before asking who is calling, and
refuses with an internal error if one gets past that point. GET under `/.well-known/` is public by rule. So
the document says what the broker enforces: a bearer token with the scope `scopes.ts` requires (also as
`x-islet-scope`), a console session (cookie, plus the CSRF header on unsafe methods), the gateway or cron
secret, an environment credential, or nothing. The authz test checks the table against its matrix, naming
each route that differs, and calls every route without credentials.

Schemas are emitted with `z.toJSONSchema` (draft 2020-12). A schema that reads differently as input and
output (defaults, transforms) is emitted twice, `X` for answers and `XInput` for requests. Answers are
open (no `additionalProperties: false`), so a client generated today keeps working when the broker adds a
field; requests stay closed, as the broker parses them. Every operation has the shared `ErrorResponse`
as its default answer.

`openapi/codegen.ts` reads only the document (not the Zod schemas) and writes the TypeScript types and
operation table (`packages/sdk/src/generated.ts`), Python `TypedDict`s and operations
(`sdks/python/islet_sdk/_generated.py`), and Go structs and `Op` constants for the components the
Terraform provider uses (`sdks/terraform/internal/client/generated.go`, gofmt-clean). `bun run generate`
writes all four files; a test fails when any committed file differs from what it would write, so
`bun run check` catches drift. The broker serves the document at `GET /v1/openapi.json`, without
credentials (it describes routes, not data), built once per process, with the broker's package version
as `info.version`, the same as the committed copy. Routes only the deployment's own gateway and scheduler
call (`/v1/internal/*`, `/internal/tick/*`) are left out of the published document; tests build a copy
with them (`internal: true`) to check their security. The environment list's query comes from the
protocol's own `ListEnvironmentsQuery`, where `label` and `state` repeat. A route answering a second
success status (a fork's dry run answers 200, not 202) lists it marked `x-islet-also`, and the SDKs keep
the first.

The SDKs are a thin layer over that: a client with a base URL and a token, a generic call by operation
id, and named methods for what people do most (create and wait, run and stream, pause and resume, fork,
snapshot, share, preview). Errors carry the broker's code, `retryable`, the field path and the request id.
The TypeScript and Python SDKs and the Terraform provider's Go client behave alike on a bad network: each
attempt has 30 s in all, from connecting to the answer's last byte however slowly it comes (a stream, once
started, is not limited), and a GET, HEAD, PUT or DELETE is tried twice more when the broker cannot be reached
or answers a retryable error or a 5xx, after 250 ms then 500 ms, or the Retry-After it sent. A POST or PATCH is
sent once; a timeout and a 409 are not retried, and a Retry-After over 10 s is returned at once, saying when to
try. (Bun's fetch may itself send a GET once more when a reused connection closes before the answer; never a
POST or PATCH.) When the broker gives no answer the error has status 0 and code `unreachable` (the cause kept)
or `timeout`; `waitFor` running out is `timeout` too. Neither SDK depends on anything outside its language's standard library and `fetch`. Both have
`verifyWebhook`, the same check as the examples.

## Webhooks

A webhook belongs to a user, or to an org (`owner` is `org:<slug>`; its admins and owners by membership
manage it, and a deployment admin outside the org can neither see nor make one). It has a URL, a set of
event types, an optional description, `enabled`, who made it (`createdBy`), and a secret stored encrypted
and shown only by create and rotate. Others read it as not found. An owner has at most
`webhooks.maxPerOwner` (25) webhooks and one per URL, so an event goes to a URL once. A create counts and
checks under the owner's lock (`pg_advisory_xact_lock`) in the transaction that inserts, as a URL change
does, so creates racing on any number of brokers never pass the cap. URLs are compared as one however they
are spelled (host case, default port, `.` segments, an empty `?`, repeated slashes in the path); a
different query is a different URL. Deliveries someone asks for, tests and redeliveries together, are
limited to `webhooks.testsPerMinute` (6) per owner, counted in each broker process (with several brokers, a
caller can get that many from each). A test delivery is not redelivered: a new test is sent instead. A
delivery being sent (held by a pass on any broker) is not redelivered either: that is a retryable 409.

Rotating a secret keeps the old one signing beside the new one for `webhooks.rotationOverlapHours` (24):
the header then has two `v1=`, new first, and a receiver accepts a match with either, so it can switch
without refusing a delivery (`previousSecretExpiresAt` says until when). Rotating again during the
overlap keeps only the secret it replaced.

Islet pauses a webhook itself, saying why in `paused` (shown on the console's webhooks page, which also
has a notice; no email is sent): when the admin who made an org's webhook leaves the org or is no longer
an admin (its URL is theirs), and when `webhooks.disableAfterFailedEvents` (3) events in a row failed
every attempt. A delivered event starts that count over, and enabling it again clears the pause and the
count. A paused webhook gets no deliveries, retries included, until it is enabled again. The maker's
reasons win: a webhook already paused (by someone, or for failing) when its maker leaves gets the maker's
reason, and stays paused; pausing it again keeps that reason. Only its maker, an admin again, can enable it; another admin who wants the org's
events sent there deletes it and makes a webhook for that URL themselves, so the URL is an admin's.

Events are written where the change is recorded: `Broker.#event` for environments (ready, resumed,
paused with its level, archived, failed, deleted with why, snapshot, forked) and zones (requested,
approved, released). `Webhooks.emit` writes one delivery row per enabled webhook of the owner that asked
for that type, all with the same event id and payload, and starts a delivery pass. It never throws: a
failed write is logged and the change it reports stands. The `webhooks` background job runs a pass too,
so a delivery survives a broker restart, and with several brokers `takeDueDeliveries` gives each due
delivery to one of them (one update takes it and holds it, `held_until`, for three times an attempt's
deadline; recording the attempt ends the hold). A webhook with a delivery held, by any broker, has none
taken, so its deliveries go one at a time and in order across brokers, and different webhooks go side
by side, up to 16 at once per broker: a pass takes only what it can send now, so a slow receiver holds up
only its own deliveries. A delivery waiting for a retry does not hold up the webhook's later events. The
secret a rotation replaced is forgotten (set to null) by the first pass after its overlap ends.

Each attempt POSTs the payload (`{ id, type, createdAt, owner, org?, data }`) through `checkedRequest`
(outbound.ts): the URL's host is resolved, every address checked against the public ranges (or
`webhooks.allowPrivate`), and the connection made to the address that was checked, so a DNS answer
cannot change between the check and the dial. Redirects are not followed, and only the answer's status
is read (its body is dropped). Each attempt has a hard deadline of `webhooks.timeoutSeconds` from its
start, DNS included, however slowly the receiver answers. A 2xx is delivered; anything else is retried
after 30 s, doubling to 6 h, for 14 attempts, then failed. A test delivery is tried once. The outcome
(status, `refused`, `no-answer`, `timeout` or `status`, and how long it took) is stored on the row and
shown in the delivery log, which keeps 30 days. Redeliver sends a failed or waiting delivery again now.

Telemetry gets the outcome and counts, never the URL (personal data: the scrubber is told its host, path
and query), the payload or the secret (registered as a secret when it is made and before each
attempt). The leak test covers a webhook URL with personal data in its path and query, a failed
database write, a URL that is refused (the cloud metadata address), and an environment's name carried in
a payload, a delivery signed with two secrets after a rotation, and a webhook Islet pauses after its
deliveries failed.

## The Terraform provider

`sdks/terraform` is the `islet/islet` provider, on terraform-plugin-framework. Its client is the
generated Go types and `Op` constants plus `client.Do(ctx, op, params, body, out)`, which fills the path
parameters (escaped) and maps a refusal to `*client.Error` with the broker's code. Each resource reads
itself back on refresh, and a 404 removes it from the state, so a change or deletion made elsewhere
shows in the plan. What cannot change in place (a token, a gateway, an org's slug, a template's name)
is replaced. Secrets the broker shows once are kept in the state from create and are null after an
import. Everything else is read back, so importing a resource into the configuration that made it plans
nothing: a token's `expires_in_days` comes from its expiry, a gateway's `org` from its owner. Optional
strings refuse `""` (leave them out), since the API keeps no empty values and `""` would read back as null.
`islet_provider`'s credential is never read back. On Terraform 1.11 and later give it write-only
(`token_wo`, `kubeconfig_wo`, `client_certificate_wo` with `client_key_wo`): it is sent on create and again
when `credentials_wo_version` changes, never stored, and an import plans nothing. The sensitive form
(`token`, `kubeconfig`, `client_certificate`) works on any Terraform; it is kept in the state, and an
imported provider plans one update that sends it.

The acceptance tests (`internal/provider/provider_test.go`, terraform-plugin-testing) take each resource
through create, import (with the state compared), an import into the same configuration with an import
block (the plan must be the import alone), a change made through the API that the next plan must show, an
apply that puts it right, a deletion made through the API that the next plan must make again, and an
update in place where there is one. `sdks/terraform/acceptance.test.ts` starts the broker they run
against (memory provider, a fake Kubernetes API for `islet_provider` and its probe, a local webhook
receiver) when `ISLET_TF_ACC=1` and a Terraform binary are given.

## Plans and billing (cloud mode)

Design and decisions: [design/billing.md](design/billing.md). The broker asks one interface,
`Entitlements` (`check(subject, feature)` and `limit(subject, quota)`, in `broker/entitlements.ts`),
before a gated action: sharing through an org and zone requests and approvals so far. A denial is
`plan_required` (HTTP 402).

- **Self-hosted** (the default) binds `allowAll`: every feature allowed, every limit `Infinity`, no
  database read, no network. `broker.ts` reaches `billing/` through one dynamic import taken only when
  `mode` is `cloud`; `offline.test.ts` checks that statically and runs a self-hosted broker with every
  way out blocked.
- **Cloud** loads `billing/index.ts`: the plan entitlements (status per org from `subscriptions`, the
  notice date from `billing_switches`, Enterprise orgs from config), the billing routes, the
  `billing-sync` job (debounced, prorated seat changes and the reconcile) and, with
  `payments.provider: paddle`, the Paddle webhook route.
- **Payment providers** implement `PaymentProvider` (`billing/provider.ts`): checkout and portal URLs,
  seats, invoices, webhook verification into provider-neutral events, and `listChangedSince` for the
  reconcile. `billing/paddle.ts` is Paddle Billing v2 over the SSRF-guarded HTTP client;
  `billing/paddle-fake.ts` is a fake of its API (signed webhooks, failures on demand) that the tests,
  the leak test and `dev-real` (`ISLET_DEV_BILLING=beta|notice|paddle`) use. The sandbox e2e runs
  only with `ISLET_PADDLE_SANDBOX_*` set.
- **Webhooks** (`POST /v1/billing/paddle`) carry no session: the HMAC, compared in constant time
  within a timestamp tolerance (5 s), is the only check. Each event is recorded by id and applied in
  one transaction, under the subscription row's lock, in `occurred_at` order per subscription. A
  subscription is bound to an org only through a checkout transaction Islet recorded
  (`billing_checkouts`), never by its buyer-set custom data; what does not fit goes to
  `billing_conflicts` (billing.md).
- **The console** shows Billing (`/orgs/{slug}/billing`) to owners and admins when
  `/.well-known/islet` says `cloud`; checkout and the portal are Paddle's hosted pages, so no card
  data or payment script reaches the console. Paddle's default payment link is the broker's
  `GET /v1/billing/paddle/pay`, a page of its own (with its own CSP) that loads Paddle.js and opens
  the checkout's transaction.

## Cost

What an environment costs is always an estimate, worked out by the broker from prices and the time it
spent in each state, and every client labels it one with its source. `packages/pricing` holds the
arithmetic; `apps/broker/src/broker/costs.ts` holds the rest.

**Estimates.** `estimate` is an optional provider verb: for a resolved spec and the pause levels the
provider offers, it returns compute per hour, disk per GB-month, snapshot storage per GB-month where the
provider keeps snapshots, the size it priced (the spec's, or `policy.cost.defaultSize`, said so), and a
`LevelCost` per pause level. A provider advertises it with `capabilities.estimate.sources` (`live`,
`bundled`); a provider without it can still be priced by a rate card. Conformance runs the verb when it is
advertised. The memory provider prices from the bundled sheet when given `pricing` (dev-real, the leak
fixture), so the console and the tests have numbers without a cloud.

**Sources, in `policy.cost.sources` order** (default `live`, `bundled`, `ratecard`); the first that prices
the spec wins, and a source that fails is logged by kind and the next one tried:

- `live`: the provider's pricing API through `LivePricing` (`httpLivePricing` takes a URL; tests use a
  fake). Answers are cached a day in `price_cache`, keyed by provider and spec hash.
- `bundled`: `packages/pricing/src/bundled.ts`, AWS list prices for a few regions labelled "sample prices
  as of 2026-11-01". It needs no network, so the offline suite and air-gapped installs show it.
- `ratecard`: `policy.cost.ratecards`, matched to a provider by glob, for Kubernetes, SSH or Docker
  chargeback.

The broker prices at create (and on a spec check, per provider), adds the `archive` level when snapshots
are on (snapshot storage times the disk), and stores the result on the environment (`environments.cost`).
A `cost-refresh` job re-prices environments in batches so live prices reach running ones.

**The ledger.** `cost_ledger` has one row per state interval: state, pause level, started and ended,
compute rate, storage rate, disk GB, source. A Postgres trigger on `environments` keeps it, so every path
that changes a state (API, reaper, recovery, another broker) writes it the same way. The rate follows the
state: active states bill compute and disk; a pause bills its level's `LevelCost`; archived bills snapshot
storage; failed bills the disk; deleted closes the open row. A change within a second of the open row
updates that row rather than leaving a zero-length interval. `so far` and `this month` are sums over the
ledger at the minute they are read (`EnvironmentCost.asOf`), so the number an environment shows is the sum
of its intervals (`GET /v1/environments/{id}/cost`). Rows are pruned after the owner's `costLedgerDays`.

**Reports and who sees them.** `GET /v1/costs` is a month (UTC) by environment, provider, template and, for
an org, person, with the forecast (accrued plus today's hourly rates to the month's end). Your own by
default; an org's to its admins (`?org=`, not found to non-members, forbidden to members); someone else's
to operator admins (`?owner=`). A scoped token sees only the environments its limits cover. Each route is
in `API_ROUTES` with its scope (`envs:read`; budgets' PUT and DELETE need `admin`).

**Budgets.** Per user, org or template, per calendar month, in the policy's currency, with thresholds and an
optional hard cap. Yours you set; an org's its admins; a template's or another person's an operator
admin. The `budgets` job (every `cost.budgetSeconds`) records each threshold once a month with what was
spent then (`budget_alerts.amount`), logs it with its kind and level only, counts it, and hands it to the
`BudgetNotifier` (webhook delivery when it exists); a threshold warns again that month only once the budget
was raised so far that the threshold lies above that spend, and spend passed it again (lowering a budget and
raising it back says nothing twice). A reached hard cap refuses creates and resumes in its scope with
`quota_exceeded` and the next step, naming the amounts only to someone who may read that budget; anyone
else is told who can raise it (an org admin, an operator admin, the budget's owner, or the owner signed in
when it is their token with limits). A budget keeps the currency it was set in: after policy changes
currency, a hard-capped one refuses until it is set again, which moves it to policy's (amounts are never
converted), or, when this month's spend includes the old currency (which a budget in the new one cannot
count either), until the cap is dropped or next month. A hard cap also refuses when this month's spend in its
scope includes another currency than the budget's, which cannot be counted against it, until next month or
until the cap is dropped (pausing does not help, so the refusal does not suggest it). A report gives an
environment priced in two currencies in one month a line in its own currency, the other apart, as a budget
counts it. Running environments keep running unless
`policy.cost.budgets.pauseAtCap`.

**Not priced.** An environment nothing prices says why (`environments.unpriced`, on the environment, its
ledger and the spec check): `its provider does not price environments`, or `priced in USD; policy is EUR`
when a source prices in another currency (warned once per source under the policy in force). The
`cost-refresh` job, and the cost detail page, do not ask again until the pricing settings its provider has
change: policy's cost section, broker.yaml's providers (the names of their credentials, never the values),
the bundled price sheet's date, and what the provider says of itself (its version, and the sources it
prices from), the same for every broker of a deployment; or a user's own provider's config (updating it
asks its environments again). Islet's own version is not among them, as it is not a build id: for prices
that change with nothing Islet can see, an operator raises `policy.cost.repriceEpoch`, which asks again
about every environment nothing priced. A provider that cannot answer is not asked; a transient failure is
asked again. An environment priced in another currency than policy's is priced again, and when nothing
prices it in policy's currency its prices stop (the ledger's interval ends).

**Currencies.** US dollars are the base. When policy's currency is USD, an estimate a provider gives in
another currency (Hetzner's euros) is converted when it is read (`estimateInBase` in `@islet/pricing`), with
the original amounts, the rate and its date kept in the estimate's `original` and a note. Rates come from
`cost.exchangeRates` in broker.yaml (`currency.ts`): `ecb` (the default, the ECB's daily reference rates,
fetched through the outbound guard at most once a day), `fixed` (the operator's own, for an air-gapped broker)
or `none` (such estimates stay unpriced). The rates' date is part of the pricing settings, so new rates ask
again; when a rates source is set but cannot be reached, the price is asked again later rather than recorded
as unpriced. Each user, and each org (by its admins), may choose a display currency (migration 44,
`display_currency` on `users` and `orgs`; `GET /v1/currency`, `PUT /v1/me/currency`,
`PUT /v1/orgs/{id}/currency`, audited `currency.set`). The console and the CLI convert amounts for display
only, marked `≈`, the org's choice first when an org's amounts are shown; budgets, the ledger, reports and
`--json` stay in the stored currency.

**Billed cost.** `BilledSource` reads what a cloud charged: `costExplorer` calls AWS Cost Explorer's
`GetCostAndUsage` (daily, grouped by the `islet-env` tag, filtered to `islet-managed`, every page), signed
with SigV4 (`ce`) and sent through the outbound guard; `LimitExceededException` and throttling are retried
with backoff. Errors carry the status and AWS's error type, never its message. The `cost-sync` job stores days
in `billed_costs`, each in the currency the cloud billed in. `GetCostForecast` is not called: its filter takes
no tags, so it would forecast the whole account. A report's billed amount is the month's own days, in the
report's currency (billed in another is in `otherCurrencies`); an environment nothing prices has a line
for what was billed. Its billed forecast is the owner's billed days, plus each environment's ledger amounts
from the day after its own last billed day to now (Cost Explorer lags a day or two, and bills today in
part), plus the current rate from now to the month's end, of the environments a billing source covers
(never a rate card's). Reports and the ledger view show billed next to the estimate. Configure it under
`cost.billed` in broker.yaml; it is tested against a fake.

**Telemetry.** An amount tied to a person is personal data: amounts are registered with the scrubber
(`personalAmounts`) before anything can log them, and whose budget it is is registered too. Log lines,
spans and metrics carry the source, the budget's kind and the threshold's level, never an amount or a
subject. The leak test covers estimates (and a price list that fails echoing the spec), the cost routes,
budgets, a reached cap and an alert whose delivery fails echoing the alert.

## Observability

Every process (services `islet-broker`, `islet-gateway`, `islet-provider-<name>` and `islet-bundle`,
all of them the one `islet` binary) logs,
traces and counts through [`packages/telemetry`](../packages/telemetry/src). Nothing leaves a process
unless the operator configured somewhere for it to go, so the air-gapped setup needs nothing turned off.
Telemetry never fails its caller: a bad endpoint turns tracing off with one line on stderr, and a
malformed trace context in a request or in inputs is dropped, not refused.

**Logs** are JSON lines on stderr: `time`, `level`, `service`, `version`, `msg`, the context ids, the active
`trace_id` and `span_id`, and the caller's fields. `msg` is a fixed sentence; anything that varies is a field.
The context comes from `AsyncLocalStorage`: `request_id`, `env_id`, `user_id`, `org_id`, `provider` and
`zone_id`, set where each becomes known (an API request, sign-in, a provider call, a gateway token). The level
is `ISLET_LOG_LEVEL` (default `info`). What the CLI prints, `islet package` and `islet zone` output and
bootstrap's step logs inside the environment are for people and stay plain text. init's own lines on stdout
(`islet: [step] message: error`) are collected by platform log shipping too (docker logs, kubectl logs into
Loki or Fluentd), so they carry only the message, the step and the error, with secrets and home paths
removed. Each API request is logged once, when it closes, by route template.

**What may leave**, decided in one module, by construction rather than by recognising names:

- *Only listed fields leave.* `TELEMETRY_FIELDS` names every field a log line or span attribute may carry and
  how: opaque ids (`env_id`, `request_id`, …), pseudonyms (`user_id`, `org_id`), the client address as a hash,
  bounded labels, quantities, and a few operational values from the operator's own configuration (`url`,
  `host`, `address`, `forge`, `setting`). A label is one word of code-chosen text with no spaces (at most 48
  characters), or `other`; `route` is a route template and `method` a standard HTTP method or `OTHER`. A value
  derived from a user's spec or request (an image reference, a build context, a repository URL, a ref, a
  path) is not operational: it is dropped, or carried as a keyed hash (`image_hash`). Any other field is
  dropped (and named under `dropped` at debug level); a test fails when code logs a field that is not listed,
  whatever the logger is called (`logger?.`, `this.#log`, `.child(…).warn(`, `createLogger(…).info(`).
- *One free-text field*, `error`, is scrubbed of secrets and of every personal-data shape, then cut to 2 KB:
  emails (quoted, percent-encoded, or on a host without a dot), LDAP DNs (spaces around `=` and escaped commas
  included), IP addresses (hashed), URL, repository and module paths (a URL keeps its scheme and host), scp
  remotes, `/workspaces/<repo>` and `/srv/…` paths, home directories (`/home/<user>` becomes `/home/~`;
  Windows and `~user` forms too), a user named in a message (`User "ada"`), User-Agent strings, and the
  values in Postgres constraint messages (`Key (owner, name)=([values])`); a failed query's span carries only
  its SQLSTATE and constraint. Names that have no shape (a display name, a username, a name a user chose) are
  scrubbed when the call knows them, whatever separates their words (`Ada  Lovelace`, `ada-lovelace`,
  `Ada+Lovelace`): a request carries its caller's id, name and email, its User-Agent, and the names in its
  path and body; a provider call carries the environment's owner and labels; a user-defined Kubernetes
  provider's calls carry its namespace and kube identity (context and user names, the certificate's subject,
  the service account); the bootstrap carries the owner, the user it runs as, the repository's URL and path
  segments, and the ref. They live in the call's context only and are forgotten when it ends; nothing is
  registered process-wide. Values added in an inner scope do not reach outer spans or logs, so they are added
  in the scope that owns the operation (the request, the background pass), not in one a helper opens for
  itself: the error a call throws is logged by its caller, after the call's own scope has ended. Span names are fixed text or route templates, never built from user input.
- *Secrets* never leave anywhere: token shapes (bearer and `islv_`/`isls_`/`islr_` tokens, forge, cloud,
  Stripe/Paddle, OAuth and LLM keys, PEM and PGP private keys), credentials in URLs, query strings,
  `key=value` and JSON pairs, headers (`Cookie`, `X-Api-Key`, …) and flags (`--password x`), and known values
  in their URL-encoded, JSON-escaped, base64 and hex forms. Known values are of two kinds: the deployment's
  configured secrets (static tokens, the gateway secret, the encryption and telemetry keys, LDAP, OAuth and S3
  credentials, sink tokens, the database password), kept for the life of the process, from eight characters;
  and a call's own (a user's resolved secrets and credentials, an environment's token, the caller's bearer
  token, a sign-in password), scoped to that call, from four characters, as are the secrets passed for one
  text (a bootstrap report, provider diagnostics). API error responses, reports and `/readyz` go through this
  level only, whole: callers still see the names they chose. Telemetry text is redacted on at most its first
  4 KB (without a last word the cut may have split) and only then cut to its field's limit, so a cut never
  leaves part of a secret; every pattern has bounded quantifiers, so no input can make scrubbing slow.
- *Spans are scrubbed when they end*, in the context of the call that made them (and with the scope it had
  when it started, for a span that ends elsewhere), before the batch processor queues them: by the time a
  batch is exported, on a timer, the call's secrets and names are gone. Tests export the same way.
- *User and org ids* are pseudonyms: HMAC-SHA256 with the deployment's telemetry key, cut to 16 hex
  characters, so one user's requests correlate. The key is `telemetry.hashKey`, or derived from the
  encryption key with a fixed label; it is never logged. A gateway in the broker's process uses the broker's
  key; the operator's gateway of its own takes `telemetry.hashKey`, or else asks the broker for the
  deployment's key at `GET /v1/internal/telemetry-key` with the gateway secret, and warns at startup when
  it can do neither, since its pseudonyms then match nobody's. A registered gateway (someone's own) never
  gets the deployment's key: its pseudonyms are its own.
- *IP addresses* are hashed with a random key that each process generates for one UTC day and discards at
  midnight: a hash correlates requests within one process and one day, and nobody, the operator included, can
  recompute an earlier day's.
- *Paths* are named by the template of the route they matched (`/v1/templates/{id}`), never raw; a path no
  route matches is `unmatched`, so junk requests cannot create metric series.
- *Metric labels* pass an allowlist of keys with short, bounded values; a user, org, environment id, address
  or name can never become a label. A user-defined provider is `user:<kind>` in logs and spans and `user` in
  metrics, since users name those.

The leak test (`apps/broker/src/leak.test.ts`) pushes known secrets and personal data through every path,
with the gateway and a provider as processes of their own and a broker restart, and checks every form of
every value (as written, in another case, URL-encoded, JSON-escaped, in part); each phase adds its paths.
It includes a create whose resolved secret the provider repeats, a recovery restart whose start fails
repeating the environment's record, a sign-in backend and a database whose errors repeat their inputs, and
4xx and 5xx answers carrying names from the path. Removing any one of the scoped protections (a request's
path names, an environment's owner and labels, a call's resolved secrets, a provider's request secrets, a
sign-in password) makes it fail. The broker signs with a fixed key there, checked to hold none of the names
the test looks for: random key material in every token and JWKS held a three-letter name now and then.

**Traces** are OpenTelemetry spans, exported over OTLP/HTTP only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set;
otherwise the SDK is not even loaded and spans cost nothing. W3C context is always propagated, so a caller's
`traceparent` passes through a process that does not export:

| Hop | Carrier |
| --- | --- |
| Client to broker, client to gateway | `traceparent` header; a client's `tracestate` is dropped at the edge, never exported or passed on |
| Broker to a CLI provider | `TRACEPARENT` env var (never inherited from the broker's own env) |
| Broker to an HTTP provider (`--serve`) | headers |
| Provider to the environment | `telemetry` in create and resume, written to inputs.json with the provider's own span as the parent |
| Gateway to the app | `traceparent` header (the gateway's span) |

Spans: every API request (with a request id, also returned as `x-request-id`), each Postgres query and
transaction (placeholders only, never values), each provider call on both sides, resolving a spec and checking
policy (`resolve spec`, `check policy`), each bootstrap step, each gateway request (until the upstream
answers) and WebSocket upgrade (until the tunnel is up, refused, the client leaves or 30 s pass), snapshot
uploads, restores and store operations, every zone verb, and each reaper, recovery, retention and
forge-refresh pass. Event streams and their polls are not traced: one open console tab would be a span of
hours. Where the broker does not trace a call it sends a not-sampled `traceparent` (flags `00`), and
providers record nothing for a call that arrives without one, so an untraced poll never starts a trace in a
provider. A CLI provider sends its spans after it has answered, for at most a second; a served one on
SIGTERM, for at most a second.

**Metrics** are served as Prometheus text on a listener of their own (`telemetry.metrics.listen`, off by
default; never the API or gateway port), and pushed over OTLP when the endpoint is set.
`telemetry.metrics.tokenEnv` names a bearer token /metrics then requires; a name whose variable is empty
fails at startup. The broker: `islet_http_request_duration_seconds` (route, method, status class, code),
`islet_provider_request_duration_seconds` (provider, verb, code), `islet_environments` and `islet_zones`
(counted in Postgres every 30 s, untraced, one refresh at a time, on the probe pool described under Health, so
a scrape never waits on the database; every replica reports the same totals, so take the max),
`islet_environment_ready_seconds` (from just before the provider's create or resume, recorded in the
environment's row, until first seen ready, by whichever replica sees it; a wait not seen within an hour
records nothing, and the reaper clears it),
`islet_recovery_attempts_total` (problem, result), `islet_reaper_actions_total`, `islet_snapshot_size_bytes`,
`islet_snapshot_store_duration_seconds`, `islet_zone_approval_wait_seconds`, `islet_forks_total` (method,
result), `islet_fork_duration_seconds` (method), `islet_capability_drift_total` (provider, with user-defined
ones as `user`, and kind: the capability) and `islet_audit_dropped_total`. Recovery and reaper counters count each replica's own actions; until background
work takes advisory locks (phase 4), replicas acting on the same environment both count. The gateway:
`islet_gateway_request_duration_seconds` (kind, outcome), `islet_gateway_websockets` and
`islet_gateway_proxied_bytes_total` (direction). Environments: `islet_bootstrap_step_duration_seconds` (step,
result), over OTLP. [`deploy/observability`](../deploy/observability) has a Grafana dashboard and Prometheus
alert rules for these.

**Health.** `/healthz` says the process is up. `/readyz` says this replica can serve: Postgres answers and its
encryption key still decrypts the database's key check. When policy enables snapshots, the snapshot store is
checked with a read of a probe object written at startup; when writing it failed (the store was down at
boot) or the read fails (an emptied bucket), the probe is written again, one write at a time and at most every
30 seconds, and each failure is logged. The store makes the broker unready only with
`readiness.snapshotStore: require` (default `report`). Each check has a second, and one answer serves all
callers for five seconds. Checks and gauge refreshes run on a Postgres pool of their own, of two connections,
whose statements the server cancels after 2 s (lock waits after 1 s). A gauge refresh runs its queries one
after the other, so it holds at most one connection and a check always has the other. Two probes run and two
more may wait for a connection; past that a new check fails at once, so a locked table holds at most two
backends, briefly, and never the API's pool. Everyone gets
`{ ready, checks }` with `ok`, `failed` or `skipped` per check; times and errors only with the metrics token.

**Audit** is not telemetry. It is the operator's record of who did what, so its entries keep real user ids,
environment ids and spec hashes as they are, and it is written to the sinks `audit.sinks` lists (a JSONL
file, an HTTP receiver, OTLP log records to an endpoint of its own). Without `audit` it is the file
`<dataDir>/audit.jsonl`, as it always was; `sinks: []` turns it off, and the broker then warns at startup. It
never passes through the logger or the trace pipeline, and telemetry never carries its entries; secrets are
removed from its action and result. The OTLP sink sends only to its endpoint, with none of the
`OTEL_EXPORTER_OTLP_*` settings (headers, certificates) the collector uses. The HTTP sink sends in order,
retries with backoff, and holds at most 1000 entries, dropping the oldest; what is still queued five seconds
into shutdown is dropped too; both are counted in `islet_audit_dropped_total`. The `postgres` sink writes
to the broker's own `audit_entries` table, each entry owned by the owner of the environment it is about, else
by the org it is about (`org:<slug>`: its members, retention and gateways, once the actor was found to act for
it; an outsider's refused try stays the outsider's), else by whoever acted, and is the one sink that follows
the retention owners choose.

**Retention** is each owner's choice (next.md section 17). `GET/PUT /v1/me/retention`, and
`/v1/orgs/{slug}/retention` for an org's (its members read it, its admins set it), hold `deletedDays` (how
long deleted environments and their snapshots stay resumable and listed), `costLedgerDays` and `auditDays`.
`policy.retention` sets a floor, a ceiling and the default for each; a choice outside them is refused, and
one made before policy narrowed them is clamped. Pruning runs in Postgres, one statement per kind with each
owner's window joined in, from the `retention` background job (every `background.retentionSeconds`), which
also forgets ended sign-in sessions and login-failure windows. broker.yaml's older `retention.deletedDays`
still sets the default for owners who chose nothing.

## Runtime: Bun

Everything runs on Bun, pinned in `package.json` (`packageManager`, `engines`) and `.bun-version`: 1.4.4.
Bun 1.2 cannot run the gateway, because a `node:http` server's upgrade socket never delivers what it writes.

- **Install and workspaces.** `bun install` reads the workspaces from the root `package.json`; `bun.lock` is
  the text lockfile. Packages are TypeScript sources run as they are; only the shipped programs are built.
- **Tests.** `bun test`: the unit tests with `--parallel` (a worker process per core, each file in a fresh
  global and module registry), the console's in happy-dom (`apps/web/bunfig.toml` preloads its GlobalRegistrator), then `test/`. Bun differs
  from Node and vitest in ways the code and tests now allow for: `readdir` returns names in the
  filesystem's order (listings whose order shows are sorted); writing to a child's stdin after it exited
  raises EPIPE on the stream (the CLI client and the DevPod worker ignore it, the exit code says what
  happened); a Node version reported by Bun is Bun's (the bundle pins the Node it carries); and
  `toMatchObject` writes its asymmetric matchers into the object it checks.
- **Request scope.** The privacy filtering (Observability) depends on `AsyncLocalStorage` carrying through
  awaits, timers, streams, `node:http` handlers and the OpenTelemetry SDK. On Bun the leak test passes, and
  each of its eleven mutation checks (a name, a scope or a registration left out) fails it; the trace test
  and the lease tests, which fence on `AsyncLocalStorage`, pass too.
- **Compiled programs.** `bun build --compile` makes the `islet` CLI (`bun run build:binaries`: linux x64
  and arm64, macOS x64 and arm64, Windows x64) and its slim build, the bundle's program (linux x64 and
  arm64), all from one machine; the slim one is about 110 MB, the full one about 16 MB more (PGlite's
  WebAssembly and data files, embedded as Bun file imports, and the broker and providers), and Bun fetches each target's runtime once (offline, point
  `--compile-executable-path` at one). Neither reads a `.env` or `bunfig.toml` from where it runs.
  `BUN_OPTIONS` in the environment reaches a compiled program's `execArgv`, not its arguments (Bun 1.2
  passed it into `process.argv`); lib/islet keeps an image's out of the bundle's program (above).
- **Running from source.** `bun <script>` reads a `.env` and runs the preloads of a `bunfig.toml` in the
  directory it starts in. The documented commands pass `--no-env-file --config=/dev/null` (`NUL` on
  Windows). For a provider the broker or the CLI starts (`isolatedCommand`): if the command is bun by name
  (`bun`, `bun.exe` or `bun-<version>`, in any case), Islet adds whichever of the two is missing among
  bun's own leading options (`bun x` excepted, which takes none). If the command is a script whose `#!`
  line runs bun (a path, or found on PATH, never in the working directory), Islet runs it as that bun (by
  the line's path, or on PATH for `env`, as the line would; so the compiled CLI uses the bun on PATH too)
  with the two options and the line's own, then the script. Anything else (env or sh wrappers, other
  interpreters, compiled programs) runs unchanged and is not covered. Configure the broker with its config
  file and its environment, never a `.env` beside it. The compiled CLI reads neither.
- **Version.** Every entry point, and the tests' preload, starts with `@islet/core/require-bun`, which stops
  with "Islet needs Bun >=1.4.4, and this is …" on anything older (or on Node).
- **Terminals.** `Bun.Terminal` gives a PTY of a given size, resizes it, and passes the shell's exit status
  back, but does not make the PTY the child's controlling terminal: without one the shell has no job
  control and Ctrl-C does not reach the foreground job. `islet shell` (phase 2) starts the shell through
  `setsid -c` (util-linux and busybox both take `-c`; busybox has no `--ctty`), so no native PTY add-on is
  needed;
  `packages/bundle/src/terminal.test.ts` holds both facts.

**On Vercel's Bun runtime** (the hosted broker, next.md sections 11 and 16; docs/operations/hosted.md is the
operator's side). The hosted profile (`apps/broker/src/hosted/`) runs the same broker as `islet server start`;
what a function cannot do is handled as follows:

- **Listening.** `deploy/vercel/function.ts`, bundled by `bun run vercel:build` into `api/_islet/function.js`
  and served by `api/islet.js`, builds the broker on an instance's first request and serves every request
  through `createBrokerHandler`, unchanged, on a loopback bridge: a `node:http` server of the instance's own on
  127.0.0.1, on a port the system picks. A bridge that cannot start or stops answering is a 503 at once, and the
  next request builds it again. There is no `/metrics` port: metrics and spans go by OTLP push.
- **Background work.** `background.mode: external`: Vercel Cron calls `/internal/tick/<job>` with CRON_SECRET,
  in production only (`background.cronSecretRequired` is off elsewhere). `/readyz` reports `ticks`: `ok`,
  `stale` with the jobs that have not started for twice their interval and two minutes, `idle`, or `off`. The metrics
  gauge refresh and the gateway's activity flush do not run; neither is needed while gateways run on agents.
- **Idle ticks.** So Neon can suspend while no agent is online, a tick first reads the idle marker
  (`<S3_PREFIX>islet/idle.json`, `hosted/idle.ts`) and answers without building the broker when no agent polled
  within its offline window plus six minutes and no job has work due. The due time is computed from the database by
  the last tick that ran (`nextDue`), and is believed only if computed after the last agent left; an API request
  marks it due after its work commits. Every write is conditional on the version read and merges only toward
  "run": a race costs an extra tick, never a skipped one. A tick runs at least every 6 hours regardless.
- **Requests that wait on an agent.** `agents.inlineWaitSeconds` (20 s in the profile) bounds a create, pause,
  resume, delete or move: past it the answer is 202 with the operation pending, the caller sends the same
  request again, and the agent-calls job finishes it from the agent's answer (`Broker.adoptPending`, the
  `pending_ops` table). A move carries on from its record. Nothing rides a request to the 60 s maximum.
- **Event streams** end at `HttpOptions.streamMaxMs` (50 s) with `retry: 1000`; EventSource, the console and
  the CLI reconnect.
- **WebSockets and CLI providers** stay off the function: providers run on agents only
  (`agents.custody: agent-only`), and so does the gateway.
- **Adaptive polling** (`agents.pollIdleSeconds`, 30 s in the hosted profile; `ISLET_AGENT_POLL=long` turns it
  off). The registration says `pollIdleSeconds`; the agent then names itself in each poll (`agentId`) and waits
  the answer's `nextPollSeconds` before the next. Each agent has a signal object in the bucket
  (`<S3_PREFIX>islet/agents/<agentId>.json`, hosted/presence.ts: its credential's hash, `seenAt`, `wakeAt`,
  `hotUntil`, `servedAt`) and one more holds the newest revocation's id. The function answers an idle poll from
  them, before building the broker: no call in flight, no call queued since a poll last reached the database
  (`Agents.call`, `send`, the store's queue and both requeues, the poll's and `Agents#tick`'s, write `wakeAt`
  before the database commits, and a write S3 refuses fails the request), not hot, a poll reached the database
  within 50 minutes or no tick ran against Postgres in the last 2 (so the refresh rides on a tick and never wakes
  Neon; at most a day apart), no revocation marked pending, and the gateway's revocation cursor at the newest.
  A missing or unreadable object sends the poll to the database. Revoke and rotate write the object before the
  database (`forget` leaves a tombstone a registration never undoes). It writes `seenAt` every fourth poll (115 s), and the
  hosted profile counts an agent offline after ten intervals (5 minutes). The console's online state and
  `Agents#online` read it (`Agents#seen`), since last_seen_at moves only on polls that reach the database. Any other poll goes to the database and is held up to `pollWaitSeconds` only while the agent is hot
  (`hotSeconds`, 120 s after a call was queued for it); its answer's `nextPollSeconds` is 0 while hot, else
  `pollIdleSeconds`. Only such busy polls mark the idle marker's agent online, so the ticks stay idle too. A
  change that takes access away first marks a revocation pending in the bucket (`revoking`), and a mark S3 refuses
  fails the request; the newest id is written after the commit, and if that write fails the mark stays and polls
  go to the database until one of them writes the newest id (`revocationsServed`).
- **Disk.** Nothing is written outside `/tmp`: the encryption key comes from ISLET_ENCRYPTION_SECRET (HKDF),
  snapshots go to S3 under S3_PREFIX with the function's web identity (`snapshotCredentials`), and the audit
  log goes to Postgres (`audit.sinks: postgres`).
- **Postgres through a pooler.** `database.pooler: transaction` keeps session state off pooled connections
  (no startup parameters, no session locks across statements), `maxConnections` is small per instance, and
  `migrate: false` makes the function refuse a schema it would have to migrate: `bun run db:migrate:deploy`
  migrates over DATABASE_URL_UNPOOLED before each deploy.
- **Memory between instances.** Caches and rate limits held in memory are per instance and safe to lose;
  what must be shared is in Postgres.
- **Spans** made by a request are flushed (`Tracing.flush`) before its response ends.
