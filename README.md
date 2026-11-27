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
> Hangar is in the design stage. The v0.1 spec is written and Milestone 0 is next. Star or watch the repo to follow along, and open an issue if you want to shape the protocol before it freezes.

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
| **Bring any image**           | The harness runtime and agent CLIs are injected at start. Your image only needs its toolchain and a POSIX shell.                             |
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
      "lifecycle": { "idleTimeout": "2h", "persistent": true },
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

## Providers

| Provider     | Backend                                                             | Good for                           |
| ------------ | ------------------------------------------------------------------- | ---------------------------------- |
| `ssh`        | A pool of hosts, one rootless Podman container per environment      | The smallest useful setup          |
| `podman`     | Local rootless Podman or Docker                                     | Laptops and CI                     |
| `kubernetes` | [Agent Sandbox](https://github.com/kubernetes-sigs/agent-sandbox) CRDs on Kubernetes or OpenShift, with warm pools | Teams in production |
| `devpod`     | `devpod up --ide none` with a generated devcontainer                | Reusing any existing DevPod provider |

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
