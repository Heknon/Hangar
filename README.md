<div align="center">

# Hangar

**Open-source cloud environments for coding agents.**

One click gives your agent a fresh, isolated workspace that keeps running after you close your laptop.
Run it on your own infrastructure, on any backend, air-gapped networks included.

[Why Hangar](#why-hangar) · [How it works](#how-it-works) · [The spec](#the-environment-spec) · [Roadmap](#roadmap) · [Contributing](#contributing)

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange.svg)
![Protocol: hangar/1](https://img.shields.io/badge/protocol-hangar%2F1-informational.svg)

</div>

---

> [!NOTE]
> Hangar is early. v0.1 runs end to end on a single machine with Docker: broker, gateway, CLI, and real environments with agents, MCP and skills configured. The protocol may still change before 1.0, so open an issue if you want to shape it.

## What is Hangar?

Coding agents work best when they have a machine of their own: a real toolchain, a checkout, credentials scoped to the task, and nothing that dies when your laptop sleeps. Hangar is the control plane that hands them one.

- **Harnesses** (the apps you drive agents from) ask Hangar for an environment through one small protocol.
- **Providers** turn that request into a container, pod or VM on whatever backend you run.
- **Environments** come up with the agent CLIs, MCP servers and skills already configured, from any image.

[T3 Code](https://github.com/pingdotgg/t3code) is the first supported harness. Any app that speaks the Hangar protocol can be the next one.

## Why Hangar?

|                               |                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Survives disconnects**      | The agent runs in the environment, not on your machine. Close the lid, reconnect from another device, and the thread is still going.         |
| **Bring your own backend**    | SSH hosts, local Podman or Docker, Kubernetes and OpenShift, and every DevPod provider sit behind the same protocol.                          |
| **Bring any image**           | The harness runtime and agent CLIs are injected at start. Your image only needs its toolchain, glibc and a POSIX shell.                             |
| **Configure agents once**     | Declare MCP servers and skills once. Hangar writes the native config for Claude Code, Codex and OpenCode, so switching agents changes nothing. |
| **Standard config**           | Environments are described by a plain `devcontainer.json`. Hangar settings live under `customizations.hangar`.                               |
| **Works fully offline**       | No call leaves your network at runtime. One manifest pins every artifact by digest and is the unit you carry across an air gap.              |
| **Policy belongs to the operator** | Specs request capabilities; only `policy.yaml` grants them. Default deny, short-lived credentials, per-user secrets, and an audit log of every call. |

## How it works

```mermaid
flowchart TB
    H["<b>Harnesses</b><br/>T3 Code · any other app · CLI and CI jobs"]

    subgraph Hangar
        Broker["<b>Broker API</b><br/>resolver · templates · policy · audit"]
        Gateway["<b>Gateway</b><br/>OIDC/JWT · ws and ssh routing"]
    end

    P["<b>Providers</b><br/>ssh · podman · kubernetes · devpod"]
    E["<b>Environment</b><br/>any image + injected harness runtime, agent CLIs, MCP and skills"]

    H -- "Hangar protocol" --> Broker
    Broker -- "provider protocol" --> P
    P -- "create · start · stop" --> E
    H -. "ws / ssh" .-> Gateway
    Gateway -.-> E
```

Hangar is built from two protocols and three small pieces:

1. **The Hangar protocol** is what harnesses speak: discover, sign in with OIDC, say hello, then create, connect to and manage environments. It maps one-to-one onto provider verbs.
2. **The provider protocol** is eight JSON verbs (`capabilities`, `create`, `start`, `stop`, `delete`, `status`, `connect`, `list`). A provider can be a CLI that reads a request on stdin, or an HTTP service. If you can write a shell script, you can write a provider.
3. **The resolver** merges operator defaults, a template, the repo's config and per-user overrides into one spec, then checks it against policy.
4. **The bundle** is injected into the environment at start. It clones the repo, runs lifecycle hooks, writes agent config, and starts the runtimes the harness asked for.
5. **The gateway** is a stateless reverse proxy that checks a short-lived token and routes WebSocket or SSH traffic straight to the environment.

Single-user setups can skip the broker and gateway and call a CLI provider directly.

## Quickstart

You need Node 22.18+, pnpm and Docker. Everything below runs on one machine.

```bash
git clone https://github.com/Heknon/Hangar && cd Hangar
pnpm install
pnpm --filter @hangar/bundle build
```

The bundle carries Node, T3 Code's server, the agent CLIs (Claude Code, Codex, OpenCode), Python and uv, so environment images need none of them; an environment uses its image's own copy of each when it is compatible and the bundle's otherwise, and Kubernetes copies only what the image lacks ([details](docs/architecture.md#the-bundle-contract-provider--environment)). T3 Code defaults to its latest release; pass `-- --t3 <npm range>`, `-- --t3-archive <t3-<v>-linux-x64.tar.gz>` (a prebuilt archive, e.g. from an internal mirror), `-- --t3-from <t3code checkout>` (built from source with that checkout's toolchain), or `-- --no-t3`. `-- --agents claude-code,codex` narrows the agents, `-- --no-agents` drops them and `-- --no-python` drops Python and uv. `-- --out <dir>` builds elsewhere. `dist/manifest.json` records what went in, with each component's size.

Start Postgres for the broker's state, then the broker and the gateway with the example config (environments become Docker containers):

```bash
docker run -d --name hangar-postgres -p 127.0.0.1:5432:5432 -e POSTGRES_USER=hangar -e POSTGRES_PASSWORD=hangar mirror.gcr.io/library/postgres:16
node apps/broker/src/bin.ts serve --config examples/local/broker.yaml &
node apps/broker/src/bin.ts gateway --config examples/local/broker.yaml &
```

Once `apps/web` is built, the broker also serves the web console at http://127.0.0.1:8080/.

Then use the CLI:

```bash
alias hangar="node $PWD/apps/cli/src/bin.ts"
hangar login http://127.0.0.1:8080 --token dev-token-change-me-0123456789
hangar create --runtime echo --wait          # or --repo https://github.com/you/app --runtime t3-server
hangar connect <envId>                       # a gateway URL and a 15-minute token
hangar stop <envId> && hangar start <envId> --wait
hangar delete <envId>
```

No broker at all? Talk to a provider directly, which is handy for trying a backend:

```bash
hangar --provider "node providers/docker/src/bin.ts" create --image mirror.gcr.io/library/debian:bookworm-slim --runtime echo --wait
```

Before trusting a provider, run the conformance suite against it:

```bash
hangar provider conformance --image mirror.gcr.io/library/debian:bookworm-slim --runtime echo -- node providers/docker/src/bin.ts
```

## Repository layout

| Path | What it is |
| --- | --- |
| [`packages/protocol`](packages/protocol) | Wire types for the Hangar and provider protocols, the spec, policy and runtime manifests |
| [`packages/core`](packages/core) | The resolver (layers, merge, locks, `specHash`), policy checks and secret resolution |
| [`packages/provider-kit`](packages/provider-kit) | CLI and HTTP transports for providers, clients, and the conformance suite |
| [`packages/bundle`](packages/bundle) | What runs inside an environment: init, bootstrap, the MCP/skills materializer, `hangar-pkg`, runtimes |
| [`providers/`](providers) | `docker`, `ssh`, `kubernetes`, `devpod`, and `memory` (a backend-free reference) |
| [`apps/broker`](apps/broker) | The Hangar API server and the gateway |
| [`apps/cli`](apps/cli) | The `hangar` command, including `mirror` and `import` for air-gapped installs |
| [`docs/architecture.md`](docs/architecture.md) | The contracts between all of the above |

## The environment spec

A repo opts in with a standard devcontainer file at `.hangar/devcontainer.json` (or the usual `.devcontainer/` locations):

```jsonc
{
  "image": "registry.internal/python:3.12",
  "hostRequirements": { "cpus": 4, "memory": "8gb" },
  "postCreateCommand": "uv sync",
  "customizations": {
    "hangar": {
      "schemaVersion": 1,
      "agents": ["claude-code", "opencode"],
      "secrets": ["llm-key", "gitlab-token"],
      "network": "restricted",
      "lifecycle": { "idleTimeout": "2h", "ttl": "14d" },
      "mcp": {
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

`{ "image": "…" }` on its own is a valid spec; everything else comes from the operator's default template. Unknown keys under `customizations.hangar` fail loudly instead of being ignored.

### Forges

Users connect their GitLab and GitHub accounts once, on the console's Account page (OAuth, or a personal access token). Every environment then gets fresh tokens for them: the repo clones as the user, and `git push`, `gh`, `glab` and T3 Code's pull requests, issues and CI work immediately, across several forge hosts. The operator lists the forges in `broker.yaml`:

```yaml
forges:
  - host: gitlab.internal
    kind: gitlab
    oauth: { clientId: "…", clientSecretEnv: GITLAB_OAUTH_SECRET }   # redirect URI: <publicUrl>/v1/oauth/callback
  - { host: github.com, kind: github }                              # tokens only
```

Environments must be able to reach the broker at `environmentBrokerUrl` (default `publicUrl`). Policy's `forges.allow` and a spec's `customizations.hangar.forges` narrow which hosts an environment gets. See [docs/architecture.md](docs/architecture.md#forge-credentials).

### Artifactory

On an air-gapped network, point every environment's package managers at JFrog Artifactory in `policy.yaml`:

```yaml
artifactory:
  url: https://artifactory.corp/artifactory
  ca: ./corp-ca.pem                       # optional; also fixes TLS-intercepting proxies (policy `ca` too)
  allowRepos: ["pypi-*", "npm-*"]         # what templates may pick as a default (default: all)
  ecosystems:
    pypi:   { default: pypi-official }
    npm:    { default: npm-official }
    docker: { default: docker-official }  # pulled as artifactory.corp/docker-official/<image>
    apt:    { default: { debian-12: debian-bookworm, ubuntu-24.04: ubuntu-noble } }
    rpm:    { default: { rhel-9: rhel9-baseos } }
osPackages: allow                         # sudo for apt-get/dnf install only; default deny
# instructions: |                         # replaces Hangar's built-in block for agents
#   Packages come only from {{artifactory.url}}. …
```

pip, uv, npm, docker/podman, apt and dnf (and Maven and Go when configured) point only at each default
repository. Users connect Artifactory once under **Connected accounts** (an access or identity token);
environments get it with their forge tokens, or read anonymously without one. Inside, `hangar-pkg setup
<ecosystem|all>` repairs configs at any time, `hangar-pkg doctor` shows what is set up, and `hangar-pkg
find <ecosystem> <name> [version]` (also the `artifactory.find_package` MCP tool every agent gets)
searches every repository of that type when a package isn't in the default. Every agent's user-scope
`CLAUDE.md`/`AGENTS.md` gets the operator's instructions, then the template's
(`customizations.hangar.instructions`) and the user's own. Templates may pick another default within
`allowRepos` (`customizations.hangar.packages: { pypi: { default: pypi-team } }`). Environment and bundle
images can come from Artifactory's registry too: on Kubernetes, list its pull secret in the provider's
`imagePullSecrets`. See [docs/architecture.md](docs/architecture.md#artifactory-and-package-sources).

## Providers

| Provider | Backend | Good for | Verified |
| --- | --- | --- | --- |
| [`docker`](providers/docker) | Local Docker or rootless Podman | Laptops, CI, single servers | Conformance against real Docker |
| [`ssh`](providers/ssh) | A pool of hosts, one container per environment, short-lived SSH certificates | The smallest multi-machine setup | Conformance and certificate login against real `sshd` hosts |
| [`kubernetes`](providers/kubernetes) | [Agent Sandbox](https://github.com/kubernetes-sigs/agent-sandbox) v1beta1 CRDs, warm pools, per-env NetworkPolicy | Teams in production | Conformance against a fake API server; lifecycle against real CRDs on k3s (pods not yet run on a real cluster) |
| [`devpod`](providers/devpod) | `devpod up --ide none` with a generated devcontainer | Reusing any existing DevPod provider | Conformance against the real `devpod` CLI |
| [`memory`](providers/memory) | Nothing: environments are records | Testing harnesses and the broker | Conformance over all three transports |

Every provider must pass the same conformance suite: create → ready → connect → stop → start → delete, plus the error cases.

## Roadmap

| Milestone | Scope | Done when |
| --- | --- | --- |
| **M0** · no fork | `ssh` provider, bundle and bootstrap; stock T3 Code connects over SSH | An agent session survives the laptop closing and resumes with its history |
| **M1** · spec and materializer | Resolver with templates, merge and locking; `customizations.hangar` validation; MCP and skills for Claude Code and OpenCode | One template drives the same MCP and skills in both agents |
| **M2** · Kubernetes | `kubernetes` provider, gateway and ws connect, `policy.yaml` enforcement, audit log | Conformance suite green on OpenShift with the restricted profile |
| **M3** · harness UI | Cloud target, template picker and environment panel in T3 Code; offline build flag | Click to environment in under 60 s with a warm pool |
| **M4** · ecosystem | `devpod` and `podman` providers, mirror/import tooling, provider SDK and docs | A third party writes a provider using only the docs |

## Design principles

- **Small protocols, not a platform.** Two wire protocols and a devcontainer file. Everything else is replaceable.
- **Harness-neutral.** T3 Code is first, not special. Agent CLIs, MCP and skills belong to the environment, so every harness gets them.
- **Operator in control.** Default deny. Secrets resolve per user at create time and never appear in status, logs or the resolved spec.
- **Offline is a feature.** Nothing resolves `latest` or checks for updates at runtime.

## Contributing

Hangar is at the stage where a good issue is worth more than a pull request. The most useful things right now:

- **Poke holes in the protocol.** Missing verbs, awkward states, error cases we did not think of.
- **Tell us your backend.** If you would write a provider for Nomad, Firecracker, Proxmox or something else, open an issue describing it.
- **Bring a harness.** If you build an agent app and want cloud environments for it, we want the protocol to fit you too.

Hangar is written in TypeScript so its protocol types can be shared directly with harnesses like T3 Code.

## License

[MIT](LICENSE). T3 Code is a separate project with its own license and trademarks.
