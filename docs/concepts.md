# Concepts

This page explains the parts of Islet you meet when you use it: environments and their states, providers, specs and templates, pause levels, snapshots, forks and moves, ports, zones and cost.

## Environments

An environment is a workspace with a repository checked out, a user to run as, and the runtimes you asked for: the agent CLIs, T3 Code, VS Code in the browser or an SSH server. Every environment has Islet's control runtime, which is what `islet shell` and `islet run` talk to.

Each environment has a name you choose (`my-app`) and an `envId` Islet chooses (`env-7f3k2q`). The name can change with `islet rename`; the `envId` never does, so links and preview URLs keep working.

An environment is in one of these states:

| State | What it means |
| --- | --- |
| `pending`, `provisioning` | The provider is making the machine, container or pod. |
| `bootstrapping` | The bundle is cloning the repository, writing secrets to tmpfs and starting runtimes. |
| `ready` | You can connect. |
| `pausing`, `paused` | It is going to, or is at, one of its pause levels. |
| `failed` | Something went wrong. `islet status` shows the problem and what Islet tried. |
| `deleted` | It is gone. A recent snapshot can still bring it back with `islet resume`. |

## Providers

A provider is where environments run. Islet ships five: Docker, SSH hosts, Kubernetes (OpenShift included), AWS and Hetzner Cloud. An operator configures shared providers in `broker.yaml`; people can add their own cluster, AWS account or Hetzner project when the instance allows it.

Providers speak a small protocol of JSON verbs over stdin and stdout, or HTTP, so you can write your own. `islet provider test` runs the conformance suite against any provider. [Choosing a provider](providers/index.md) compares the built-in ones.

## How the parts connect

You talk to the broker over its HTTPS API, from the CLI, the console, an SDK or Terraform. The broker drives a provider with the provider protocol's JSON verbs, and the provider makes the environment. Your connections into an environment go through the gateway, which checks a short-lived token the broker signed. [Architecture](architecture.md) has the contracts between the parts.

{{diagram-architecture}}

## Specs and templates

What an environment needs is its spec: a standard `devcontainer.json`, with Islet's own settings under `customizations.islet`. Islet resolves the spec from four layers, each over the one before:

1. The operator's defaults.
2. A template, which an operator or a person publishes (`islet template list`).
3. The repository's own `.islet/devcontainer.json`, or the usual `.devcontainer/` locations.
4. Your overrides and the options you pass to `islet new`.

A template can lock fields so later layers cannot change them. The operator's `policy.yaml` then decides what is allowed: images, network egress, MCP servers, secrets, sizes and zones all default to deny.

To see what Islet would make, and which providers can run it, without creating anything:

```sh
islet spec --repo https://github.com/Heknon/Islet
```

## Pause levels

A paused environment keeps more or less of itself, and costs more or less while it waits. Each provider offers the levels its platform supports, and Islet adds `archive` when snapshots are on:

| Level | What a resume gets back | What you pay for while paused |
| --- | --- | --- |
| `suspend` | Running processes, from memory | Storage, or compute on some platforms |
| `stop` | The whole disk | Storage |
| `park` | The whole disk, reattached to a new machine | Storage |
| `archive` | A light snapshot: the repository, uncommitted work and agent history | Snapshot storage |

What each built-in provider bills while it runs and at each level it offers, from the levels the providers declare:

{{diagram-pause}}

`islet status` shows the levels an environment has. `islet pause --level park` picks one; without `--level` Islet uses the provider's default or your policy's. A spec can also pause in steps as an environment stays idle, for example stop after two hours and archive after three days.

## Snapshots

Islet takes two kinds of snapshot:

- A **light snapshot** keeps what a fresh disk cannot rebuild: the repository's files with uncommitted work, agent CLI sessions, T3 Code's thread database and any `state` paths the spec lists. It works on every provider, and it is what lets `islet resume` bring back a deleted environment.
- A **disk snapshot** keeps the whole disk, where the provider can (Kubernetes and AWS).

Automatic snapshots run on a schedule and on every pause, when the operator turns snapshots on. Named snapshots are yours and stay until you delete them:

```sh
islet snapshot save my-app before-upgrade
islet snapshot restore my-app before-upgrade
```

Snapshots go to the broker's disk, an S3 bucket the operator configures, or a bucket you add for your own environments. `islet storage` shows what each environment's snapshots take.

## Forks and moves

`islet fork` makes a new environment with the same files and agent history. Where the provider can clone a disk (a volume clone on Kubernetes, an EBS snapshot on AWS), it copies the whole disk; elsewhere, and across providers, it copies the light snapshot. Running programs are not copied.

`islet move` puts an environment on another provider and keeps its `envId`, name, shares, exposed ports and networks. Islet starts it on the target from a light snapshot and deletes it from the source only once the target is ready. If the target fails, the environment stays where it was. `islet move --dry-run` says what will and will not be carried.

{{diagram-move}}

## Ports and previews

Islet's gateway carries every connection to an environment, so environments need no public address:

- `islet port preview` exposes a port at a preview URL. Only people who may connect to the environment can open it, unless you make a share link with `--link 2h`.
- `islet port forward` tunnels a port to your own machine and exposes nothing.
- `islet ssh` connects to the environment's SSH server through the gateway. `islet ssh setup` writes an entry to `~/.ssh/config` for VS Code and Cursor.

## Sharing and orgs

`islet share add` shares an environment with a person at a role. An org's environments belong to the org: its admins see them, and a fork of one stays in the org unless an admin makes it personal.

## Zones

A zone is governed capacity outside the environment, for deploying and testing what an agent builds: a Kubernetes namespace, a Docker Compose network, or whatever a [zone plugin](zone-plugins.md) provides. An agent asks for one from inside its environment with a reason; policy grants it at once or sends it to an approver; Islet applies only checked manifests and removes everything when the zone is released.

## Cost

Every create prints an estimate: the provider's hourly price for the size it picked, from live prices, bundled sample prices or the operator's rate card. Islet then records what each environment costs in each state it is in, running or paused, in a ledger. `islet cost` shows the month so far and a forecast, and `islet budget set` warns, or refuses new environments, past an amount. [Pricing and currencies](pricing.md) has the details.
