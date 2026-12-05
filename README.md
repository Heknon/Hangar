<div align="center">

<h1>
<picture>
<source media="(prefers-color-scheme: dark)" srcset="packages/brand/assets/lockup-dark.svg">
<img src="packages/brand/assets/lockup-light.svg" alt="Islet" height="48">
</picture>
</h1>

**Self-hosted cloud environments and deployment zones for coding agents.**

Run coding agents in isolated workspaces on your own infrastructure, and give them governed places to deploy and test what they build: Kubernetes namespaces, Compose networks, or capacity from your own zone plugins. Works on connected clusters and air-gapped networks.

[Why Islet](#why-islet) · [Air-gapped networks](#air-gapped-and-regulated-networks) · [Environments](#cloud-coding-environments) · [Zones](#zones) · [How it works](#how-it-works) · [Quickstart](#quickstart)

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange.svg)
![Protocol: islet/1](https://img.shields.io/badge/protocol-islet%2F1-informational.svg)
![Bun: >=1.4.4](https://img.shields.io/badge/bun-%3E%3D1.4.4-brightgreen.svg)

</div>

---

> [!NOTE]
> Islet is pre-alpha. The broker, gateway, CLI, console and the Docker, SSH, Kubernetes and DevPod providers run end to end, and the protocol may still change before 1.0.

## Why Islet?

Running coding agents locally breaks down as soon as you use them seriously, and hosted sandboxes do not fit private or air-gapped networks.

1. **Permission fatigue vs. workstation risk.** Approving dozens of tool prompts per refactor is slow, so engineers pass `--dangerously-skip-permissions`. On a workstation with `~/.ssh`, `~/.aws`, kubeconfigs and `.env` files, that exposes the whole machine. In a disposable Islet environment, with credentials only on tmpfs and egress set by policy, the agent can run unattended.
2. **Parallel work without local collisions.** Four or five local agents saturate CPU and memory and collide on ports and local databases. Offload them to isolated environments, keep your machine free, and review the branches they push.
3. **Private networks.** Hosted sandboxes expect the public internet, GitHub.com, Docker Hub and npm, and security teams will not send private repositories or credentials to external VMs. Islet runs where your code already lives: next to self-hosted GitLab, internal registries, LDAP or OIDC, and restricted OpenShift namespaces.
4. **Testing beyond file edits.** An agent that writes a service or a migration still needs somewhere to deploy it, load-test it, or reproduce an incident. **Zones** give agents governed targets to do that, and clean up after them.

| Capability | Local CLI | Hosted sandboxes | **Islet** |
| --- | :---: | :---: | :---: |
| Unattended runs without risking workstation keys or files | ✗ | ✓ | **✓** |
| Parallel tasks without CPU, memory or port collisions | ✗ | ✓ | **✓** |
| Keeps running through sleep, VPN drops and reboots | ✗ | ✓ | **✓** |
| Self-hosted on Kubernetes, OpenShift, SSH hosts or Docker | ✓ | ✗ | **✓** |
| Air-gapped installs, internal Artifactory, forges and corporate CAs | Manual | ✗ | **✓** |
| Deploy and test in Kubernetes namespaces and Compose stacks | Local only | ✗ | **✓ (Zones)** |

[T3 Code](https://github.com/pingdotgg/t3code) is the first supported orchestrator, alongside Islet's web console and CLI. Any orchestrator, internal portal or CI scheduler can drive Islet through the `islet/1` protocol.

---

## Air-gapped and regulated networks

No request leaves your network at runtime. Nothing pulls `latest` or checks for updates.

| Requirement | How Islet handles it |
| --- | --- |
| **Moving across the air gap** | One release manifest ([`islet-release.yaml`](examples/release/islet-release.yaml)) pins every image, OCI artifact, npm package and file by SHA-256 digest. `islet airgap mirror` fetches and verifies them on the connected side into one tar; `islet airgap import` verifies every digest again inside (optionally against a copy of the manifest carried separately) and only then pushes to your internal registries. |
| **Restricted Kubernetes and OpenShift** | The Kubernetes provider creates plain namespaced objects (Pod, Secret, PVC, NetworkPolicy, Service). No CRDs, no operator, no cluster-admin. It supports OpenShift's `restricted` SCC and Pod Security `restricted` (non-root), a sandboxed `RuntimeClass` such as gVisor, and a default-deny NetworkPolicy per environment. |
| **Enterprise sign-in** | LDAP password sign-in, OIDC, and personal API tokens (`islr_…`). Stored credentials, cluster kubeconfigs and the gateway's ES256 signing key are encrypted with AES-256-GCM in Postgres. |
| **Self-hosted forges** | Users connect GitLab and GitHub accounts once (OAuth with PKCE, or a personal access token). Environments clone as the user and get refreshed, host-scoped tokens on tmpfs, across several forge hosts. |
| **JFrog Artifactory** | Configure `artifactory` once in `policy.yaml`. Islet points `pip`, `uv`, `npm`, `docker`/`podman`, `apt` and `dnf`/`yum` (and Maven and Go when configured) only at each ecosystem's approved default repository, and never adds extra indexes, so there is no dependency confusion. Users connect an Artifactory token once; environments get it on tmpfs with their forge tokens. |
| **Packages outside the default repository** | Every agent gets the `artifactory.find_package` MCP tool (and `islet package find`): when a package is missing from the default repository, it searches every repository of that type and returns the exact install command. `islet package setup` and `islet package doctor` repair and inspect the configs inside the environment. |
| **OS packages, safely** | With `osPackages: allow`, bootstrap installs `sudo` wrappers in `/usr/local/sbin` for `apt-get`, `dnf`/`yum` and `islet package install`: plain installs from approved repositories only, no extra flags, local `.deb`/`.rpm` files or privilege escalation. |
| **Corporate CAs and TLS-intercepting proxies** | Set `ca` (or `artifactory.ca`) in `policy.yaml`. Bootstrap adds it to the system trust store and points `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `PIP_CERT`, `NODE_EXTRA_CA_CERTS`, `UV_NATIVE_TLS` and Docker/Podman's `certs.d` at it, so internal GitLab, Artifactory and MCP servers work without per-tool tweaks. |
| **Operator instructions for agents** | Policy's instructions (Artifactory repositories, forge hosts, package rules, what zones the template allows) go at the top of every agent's user-scope `CLAUDE.md` / `AGENTS.md`, before the template's and the user's, without touching the repository. |

---

## Cloud coding environments

- **Runtimes you choose.** Every environment has Islet's control channel (for `islet shell` and `islet run`, as a regular user, on every provider). By default it also gets the agent CLIs; T3 Code, VS Code in the browser (`code-server`) and an SSH server (`sshd`, where the environment may run as root) are opt-in, per template or at create, and ship only when chosen.
- **Bring any image.** Use your team's images or a bare `debian:bookworm-slim`. Islet mounts a read-only bundle at `/opt/islet` that brings its own compiled program (no Node or Bun needed in the image), T3 Code's server, the agent CLIs (`claude-code`, `codex`, `opencode`) with the Node they run on, Python and uv. An environment uses its image's own copy of each when it is compatible, and on Kubernetes only what the image lacks is copied. Your image needs only a POSIX shell and glibc 2.17 or later (`libc`, `libpthread`, `libdl`, `libm` and the loader); Alpine and other musl images are not supported yet.
- **Configure agents once.** Declare HTTP and stdio MCP servers and OCI or Git skills under `customizations.islet` in `devcontainer.json`. Islet writes the native config for Claude Code, Codex and OpenCode, so switching agents changes nothing.
- **Background work that stops when it is done.** Runtimes signal while an agent is working, so the idle reaper stops environments nobody is using without cutting a running turn short.
- **Snapshots and resume.** With `snapshots.enabled`, Islet snapshots what a fresh disk cannot rebuild, periodically and on every pause: T3 Code's thread database, agent CLI sessions, `state` paths the spec lists, and uncommitted work as a git bundle. Snapshots go to the broker's disk or S3 (MinIO, Ceph RGW, AWS), or to a bucket a person or org adds of their own; the Storage page and `islet storage` show what each environment's snapshots take. A deleted environment comes back with `POST /v1/environments/{id}:resume`, uncommitted changes included.
- **Warm pools, shared storage and recovery.**
  - Kubernetes **warm pools** keep pre-booted pods per template for fast starts.
  - **Named volumes** give per-environment disks, per-template shared caches (`ReadWriteMany`, such as CephFS), and per-user homes shared across templates.
  - **Recovery** tells crashes, evictions and lost nodes apart from config or quota failures, and restarts only what a restart can fix, with backoff.
- **Web console.** Environments live and recently deleted, one-click open, sharing with teammates, a visual devcontainer template builder and a template catalog, connected accounts and API tokens, zone approvals, and users' own Kubernetes or OpenShift clusters.

---

## Zones

A **zone** is policy-governed capacity outside the agent's environment, for deploying, testing and debugging: a **Kubernetes namespace**, an isolated **Docker or Podman Compose network**, or anything a **[zone plugin](docs/zone-plugins.md)** builds (VMs, devices, databases, hardware rigs).

Zones do not depend on the environment's own provider. An environment on Docker or an SSH host can get a namespace on a Kubernetes cluster, and any environment can get capacity from a plugin, as far as its template and policy allow.

### Use cases

| Use case | How it works |
| --- | --- |
| **Deploy and load-test a service** | The agent asks for a namespace with a reason, deploys (`islet zone deploy`, or `helm template … \| islet zone deploy --file -`), runs load, reads logs, execs or port-forwards, and releases the zone. |
| **Reproduce incidents and run integration tests** | An isolated Compose network (API, Postgres, Redis) or a namespace of its own: reproduce the bug against live services, prove the fix, tear it down. |
| **Shared team namespaces** | A `fixed` target points at an existing namespace. Islet is the only writer there, so removing an app or releasing the zone deletes exactly what Islet deployed and leaves teammates' workloads alone. |
| **Labs and devices** | A zone plugin turns a provisioner (a VM pool, a device farm) into zone kinds with their own units and options; Islet applies the same quotas, approvals and cleanup. [docs/zone-plugins.md](docs/zone-plugins.md) shows how. |

### Governance and cleanup

- **Three layers decide.** The template sets the hard ceiling (`customizations.islet.zones.max`). `policy.yaml` sets per-target quotas, per-environment counts, rule budgets across environments, and when approval is needed (`none`, `above-quota`, `always`). The agent asks, with a reason.
- **Approvals.** Requests within policy are granted at once. Past quota, count, budget or lifetime, they wait for an approver (the rule's or policy's approvers, admins, or the environment's owner where the rule sets `ownerMayApprove`). Pending requests stream to the console and to orchestrators, so an approver can decide from T3 Code too, and the waiting agent hears the answer at once.
- **Islet is the only writer.** Manifests are checked before anything is applied (no cluster-scoped objects, RBAC, NetworkPolicies, DaemonSets, autoscalers or host mounts, and nothing over the zone's size), applied with server-side apply and labelled, and recorded. The agent's own credentials can read, follow logs, exec and port-forward, not write. A redeploy removes what the new manifest no longer lists; releasing removes every app, then the zone.
- **Zones expire.** They go with their environment when it is deleted or stops being used (unless kept with `islet zone touch` for an unattended job). `maxLifetime` is a checkpoint, not a kill: the agent must justify more time, and an approver must agree past policy, or the zone is released.

### Inside an environment

```bash
islet zone kinds                                      # what this environment may ask for
islet zone request --cpus 4 --memory 8gb --reason "load test the new cache at 200 rps"
helm template ./chart | islet zone deploy z-1a2b3c api --file -
islet zone apps z-1a2b3c && islet zone logs z-1a2b3c api
islet zone connect z-1a2b3c                           # a read-and-debug kubeconfig (or a plugin's keys and addresses)
islet zone release z-1a2b3c                           # removes every app, then the zone
```

---

## How it works

```mermaid
flowchart TB
    H["<b>Orchestrators and clients</b><br/>T3 Code · Islet console · islet CLI · CI and schedulers"]

    subgraph Islet["Islet control plane"]
        Broker["<b>Broker API</b><br/>resolver · policy and audit · templates<br/>forges · snapshots · zones and approvals · recovery"]
        Gateway["<b>Stateless gateway</b><br/>ES256 JWT · WebSocket and HTTP routing"]
    end

    P["<b>Environment providers</b><br/>kubernetes · docker/podman · ssh · devpod"]
    ZP["<b>Zone providers</b><br/>kubernetes namespaces · compose networks · zone plugins"]

    E["<b>Environment</b><br/>any image + /opt/islet bundle<br/>T3 Code · Claude Code / Codex / OpenCode · MCP · skills · islet zone"]
    Z["<b>Zones</b><br/>namespaces · compose stacks · plugin capacity"]

    H -- "islet/1" --> Broker
    Broker -- "provider protocol" --> P
    Broker -- "zone verbs" --> ZP
    P -- "create · resume · pause · delete" --> E
    ZP -- "create · deploy · credentials · delete" --> Z
    H -. "WebSocket / HTTP" .-> Gateway
    Gateway -. "verified token + identity" .-> E
    E -. "islet zone · snapshots · forge tokens" .-> Broker
    E -. "read · logs · exec · port-forward" .-> Z
```

Islet is a few small protocols and replaceable pieces:

1. **`islet/1`** is what orchestrators, the CLI and the console speak: discovery, sign-in, environment lifecycle, server-sent events, snapshots and resume, zones and approvals.
2. **The provider protocol** is eight JSON verbs (`capabilities`, `create`, `resume`, `pause`, `delete`, `status`, `connect`, `list`) over a CLI's stdin and stdout, or HTTP. If you can write a shell script, you can write a provider.
3. **Zone verbs** extend it. A zone plugin implements four (`zoneCreate`, `zoneStatus`, `zoneCredentials`, `zoneDelete`), plus app verbs if its zones hold apps. Islet does the quotas, budgets, approvals, checkpoints and cleanup; the plugin builds and gives back.
4. **The resolver** merges operator defaults, a template, the repo's `devcontainer.json` and per-user overrides, enforces locked fields and `policy.yaml`, and hashes the result.
5. **The bundle** (`/opt/islet`) is mounted read-only into any image. It writes secrets to tmpfs, clones the repo as the user, runs lifecycle hooks, writes agent, MCP and skill config, supervises runtimes, and takes snapshots.
6. **The gateway** checks short-lived ES256 tokens against the broker's keys and proxies WebSocket and HTTP traffic to environments, passing the user's identity upstream without exposing pod addresses.

Single-user setups can skip the broker and gateway and call a CLI provider directly.

---

## Providers

Every environment provider passes the same conformance suite (create → ready → connect → pause → resume → delete, plus the error cases); zone plugins have a zone conformance suite of their own.

| Provider | Backend | Good for | Zones | Verified |
| --- | --- | --- | --- | --- |
| [`kubernetes`](providers/kubernetes) | Plain namespaced pods, disks, Services and NetworkPolicies; warm pools; OpenShift restricted SCC | Teams in production and regulated clusters | `namespace`: dynamic namespaces, OpenShift project requests, or fixed shared namespaces | End to end on a real k3s cluster with a namespace-only service account, plus a fake API server suite |
| [`docker`](providers/docker) | Local Docker or rootless Podman | Laptops, CI, single servers | `compose`: an isolated network per zone, with checked and capped compose files | Conformance against real Docker, and a Docker environment using a k3s namespace zone |
| [`ssh`](providers/ssh) | A pool of hosts, one rootless container per environment, short-lived SSH certificates | The smallest multi-machine setup | From any other zone provider | Conformance and certificate login against real `sshd` hosts |
| [`devpod`](providers/devpod) | `devpod up --ide none` with a generated devcontainer | Reusing existing DevPod providers | From any other zone provider | Conformance against the real `devpod` CLI |
| [`memory`](providers/memory) | Nothing: environments are records | Testing orchestrators and the broker | Fake namespaces | Conformance over all transports |

---

## Configuration at a glance

### The environment spec

A repository opts in with a standard devcontainer file at `.islet/devcontainer.json` (or the usual `.devcontainer/` locations). `{ "image": "…" }` on its own is valid; everything else comes from the operator's default template, and unknown keys under `customizations.islet` fail loudly.

```jsonc
{
  "image": "registry.internal/python:3.12",
  "hostRequirements": { "cpus": 4, "memory": "8gb" },
  "postCreateCommand": "uv sync",
  "customizations": {
    "islet": {
      "schemaVersion": 1,
      "agents": ["claude-code", "codex", "opencode"],
      "secrets": ["llm-key", "gitlab-token"],
      "network": "restricted",
      "storage": "user-home",
      "lifecycle": { "idleTimeout": "2h", "ttl": "14d" },
      "mcp": {
        "code-search": { "type": "http", "url": "https://code-search.internal/mcp" },
        "gitlab": {
          "type": "stdio",
          "command": "/opt/mcp/gitlab-mcp",
          "env": { "GITLAB_TOKEN": "${secret:gitlab-token}" }
        }
      },
      "skills": ["oci://registry.internal/skills/conventions:1.3"]
    }
  }
}
```

Zones are a template's to give, so the ceiling goes in the template, and a repository or user can only narrow it:

```jsonc
// templates/perf.jsonc
{ "customizations": { "islet": { "zones": { "kinds": ["namespace", "compose"], "max": { "cpus": 16, "memory": "32gb", "count": 2 } } } } }
```

### Operator policy (`policy.yaml`)

Specs request capabilities; only policy grants them. Everything defaults to deny.

```yaml
apiVersion: islet/1
kind: Policy

images:
  allow: ["registry.internal/**"]
networkProfiles:
  restricted: { egress: ["10.0.0.0/8"], default: true }
mcp:
  allowHttp: ["https://*.internal/**"]
  allowStdio: ["/opt/mcp/**"]
skills:
  allow: ["oci://registry.internal/**"]

storage:
  user-home:  { scope: user, size: 10gb }                                       # one environment at a time
  team-cache: { scope: template, size: 200gb, access: shared, class: cephfs }   # shared (ReadWriteMany)

snapshots: { enabled: true, interval: 30m, retention: 30d, keep: 3, maxSize: 256mb }

zones:
  default: deny
  rules:
    - name: engineering
      match: { templates: [perf] }
      targets:
        - { mode: dynamic, kinds: [namespace, compose], maxPerEnv: 2, quota: { cpus: 8, memory: 16gb } }
      budget: { cpus: 64 }        # across every live zone this rule granted
      approval: above-quota       # past the quota: an approver decides
      approvers: [platform-leads]
      maxLifetime: 24h            # a checkpoint: extend with a reason, or the zone is released

limits:
  perEnv: { cpus: 4, memory: "8gb", maxIdleTimeout: 8h, maxTtl: 30d }
  perUser: { running: 4, total: 20 }
```

See [`examples/local`](examples/local) for a complete broker config, policy and templates.

---

## Security

- **Default deny.** Images, egress, MCP servers, skills, forge hosts, Artifactory repositories, OS package installs and zones must be allowed in `policy.yaml`.
- **No secrets on disk.** Runtime secrets, forge and Artifactory tokens and package manager auth live on tmpfs (`/run/islet`), private to the environment's user, and never appear in status, diagnostics or the resolved spec.
- **Short-lived credentials.** Environment credentials (`islv_…`) rotate on every start, OAuth tokens refresh under a lease so replicas never race, gateway tokens are 15-minute ES256 JWTs, the SSH provider signs short-lived user certificates, and Kubernetes zones hand out expiring `TokenRequest` kubeconfigs.
- **Encrypted state and an audit log.** Stored credentials, kubeconfigs and the signing key are encrypted at rest (AES-256-GCM); every API call, approval and lifecycle event is audited.
- **Tight privilege boundaries.** No cluster-admin on Kubernetes, OpenShift restricted SCC supported, and zone manifests cannot escalate privileges, mount host paths, or touch RBAC or network policy.

---

## Quickstart

You need [Bun](https://bun.com) 1.4.4 or later and Docker. Everything below runs on one machine.

### 1. Clone and build the bundle

```bash
git clone https://github.com/Heknon/Islet && cd Islet
bun install
bun packages/bundle/src/build.ts
```

The bundle carries Islet's program compiled for linux x64 and arm64, T3 Code's server, the agent CLIs with Node, Python and uv. Those components are linux x64 builds, so an arm64 environment gets Islet's program alone and takes its tools from its image. Options:
- `--t3 <npm range>`, `--t3-archive <t3-<v>-linux-x64.tar.gz>` (a prebuilt archive, such as from an internal mirror), `--t3-from <t3code checkout>` (built from source), or `--no-t3`
- `--agents claude-code,codex` to narrow the agents, `--no-agents` to drop them (and Node with them), `--no-python` to drop Python and uv
- `--code-server` to add VS Code in the browser (code-server's pinned release, about 740 MB) and its runtime
- `--image` to build the bundle image for Kubernetes and `bundleImage`, tagged `islet-bundle:dev` unless `--tag` names another. It is linux/amd64 and linux/arm64 under one tag when Docker has buildx and the containerd image store; otherwise it is built for Docker's own platform, and the build says why. `--platform linux/amd64` (or `linux/arm64`) builds that one with plain `docker build`

### 2. Build the CLI and run Islet on this machine

```bash
bun run build:binaries                       # apps/cli/dist/islet-<os>-<arch>, one executable each
alias islet="$PWD/apps/cli/dist/islet-linux-x64"
# or from source, reading nothing from the directory you run it in:
# alias islet="bun --no-env-file --config=/dev/null $PWD/apps/cli/src/bin.ts"

islet server start --local
```

`islet server start --local` runs the broker and the gateway on localhost with the Docker provider and an
embedded Postgres (PGlite) in `~/.local/share/islet/local`, serves the console at the same address, and signs
this CLI in as you. Run in the repository, it mounts the bundle step 1 built; elsewhere `--bundle <dir|image>`
names one. In another terminal:

```bash
islet new my-app                            # the agent CLIs; or --runtime t3-server, code-server, or control (nothing else)
islet open my-app                           # the runtime in your browser, through the gateway
islet pause my-app && islet resume my-app
islet delete my-app                         # shows what goes, and asks you to type the name
islet help                                  # every command, by what it is for
```

Every command takes `--json` (the API's own object), names the next step when it finishes, and exits 0 when it
worked, 1 when it failed, 2 on a usage error, 3 when something is not found, 4 when it is not allowed and 5 when
the broker or a provider cannot be reached.

### 3. Run it for a team

```bash
docker run -d --name islet-postgres -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=islet -e POSTGRES_PASSWORD=islet \
  mirror.gcr.io/library/postgres:16

islet server start --config examples/local/broker.yaml
islet login http://127.0.0.1:8080 --token dev-token-change-me-0123456789
```

`islet server start` runs the broker and, when the config has a `gateway` section, the gateway in the same
process (`--no-gateway` leaves it out; `islet gateway start --config gateway.yaml` runs one on its own). Its
providers are `islet provider serve <kind>`: the same binary, so nothing else is installed.

Run from source, `bun <script>` reads a `.env` and runs the preloads of a `bunfig.toml` from the directory it
starts in; `--no-env-file --config=/dev/null` keeps it from doing either, so configure the broker with its config
file and its own environment, never a `.env` beside it. A provider the broker starts as `bun <script>`, or as a
script whose `#!` line runs bun, gets the same options; one started through a wrapper (`env bun …`, `sh -c …`)
does not, so name `bun` or the script directly.

Build the console (`bun run --filter @islet/web build`) and the broker serves it at http://127.0.0.1:8080/.

### Conformance

```bash
# Run the conformance suite against any CLI provider, here one of Islet's own
islet provider test --image mirror.gcr.io/library/debian:bookworm-slim --runtime echo \
  -- islet provider serve docker
```

### Air-gapped install

```bash
# Connected side: fetch and verify every digest-pinned artifact into one tar
islet airgap mirror examples/release/islet-release.yaml --out islet-0.1.0.tar

# Inside: verify every digest (against a manifest you carried separately), then publish
islet airgap import islet-0.1.0.tar --registry registry.internal/islet --manifest islet-release.yaml
```

---

## Repository layout

| Path | What it is |
| --- | --- |
| [`packages/protocol`](packages/protocol) | Wire schemas for `islet/1`, the provider and zone protocols, the spec, policy and runtime manifests |
| [`packages/core`](packages/core) | The resolver (layers, merge, locks, `specHash`), policy, storage and zone decisions, secret resolution |
| [`packages/provider-kit`](packages/provider-kit) | CLI and HTTP transports, clients, `defineZoneProvider`, and the environment and zone conformance suites |
| [`packages/bundle`](packages/bundle) | What runs inside an environment: `islet environment boot` (init), bootstrap, the MCP, skills and instructions materializer, `islet package` (and its MCP tool), `islet zone`, snapshots, the supervisor |
| [`providers/`](providers) | `kubernetes`, `docker`, `ssh`, `devpod` and `memory` |
| [`apps/broker`](apps/broker) | The API server and gateway: Postgres store, LDAP, OIDC and tokens, templates and catalog, users' clusters, forges, snapshots, zones and approvals, recovery, audit |
| [`apps/web`](apps/web) | The console |
| [`apps/cli`](apps/cli) | The one `islet` binary: the command tree, `server start` (broker and gateway), `provider serve`, `airgap`, and the slim build the bundle ships |
| [`docs/architecture.md`](docs/architecture.md) | The contracts between all of the above |
| [`docs/zone-plugins.md`](docs/zone-plugins.md) | Writing a zone plugin, with a walkthrough for a VM and device provisioner |
| [`examples/`](examples) | A local broker config, policy and templates, and an air-gap release manifest |

## Design principles

- **Small protocols, not a platform.** Two wire protocols, four zone verbs and a devcontainer file. Everything else is replaceable.
- **Orchestrator-neutral.** T3 Code is first, not special. Agent CLIs, MCP servers, skills and zones belong to the environment, so every orchestrator gets them.
- **Operator in control.** Default deny, locked template fields, Islet as the only writer in zones, per-user secrets on tmpfs.
- **Offline by default.** Digest-pinned transfers, internal Artifactory and CA wiring, and nothing fetched at runtime.

## Contributing

Islet is written in TypeScript so its protocol types can be shared directly with orchestrators like T3 Code. It runs on Bun: `bun install`, then `bun run check` (typecheck and every test, with Docker running) before you send a change. `bun run build:binaries` compiles the `islet` CLI for linux, macOS and Windows. The most useful things right now:

- **Write a provider or a zone plugin** for Nomad, Firecracker, Proxmox, cloud VMs or an internal device farm. The conformance suites tell you when it is right.
- **Connect another orchestrator.** If you build an agent app, a team portal or a CI scheduler, `islet/1` should fit you too; open an issue where it does not.
- **Report network edge cases:** air-gapped clusters, OpenShift restricted SCC, TLS-intercepting proxies, self-hosted Artifactory and GitLab.

## License

[MIT](LICENSE). T3 Code is a separate project with its own license and trademarks.
