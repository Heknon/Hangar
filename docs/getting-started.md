# Getting started

This page installs the `hangar` CLI, runs Hangar on your machine with the Docker provider, and creates, pauses and resumes a first environment. It then shows how to add a provider of your own and how to run Hangar for a team.

## Before you start

You need:

- [Bun](https://bun.com) 1.4.4 or later, to build Hangar from source.
- Docker, running, for the local quickstart.
- Linux or macOS. The CLI also builds for Windows, but the local quickstart is tested on Linux.

## Install the CLI

Hangar does not publish release binaries yet, so you build the CLI from a checkout. The build compiles one executable per platform, with the web console and these docs inside it.

```sh
git clone https://github.com/Heknon/Hangar && cd Hangar
bun install
bun run build:local
```

`bun run build:local` builds the bundle, which Hangar mounts read-only at `/opt/hangar` in every environment, and then writes `apps/cli/dist/hangar-<os>-<arch>` for each platform, with a copy of your machine's as `apps/cli/dist/hangar`. Put that one on your `PATH`:

```sh
sudo install apps/cli/dist/hangar /usr/local/bin/hangar
hangar --version
```

## Run Hangar on your machine

```sh
hangar server start --local
```

This runs the broker and the gateway on localhost, with the Docker provider and an embedded Postgres in `~/.local/share/hangar/local`. It serves the console at `http://127.0.0.1:7080` and signs your CLI in as you. Run it from the checkout so it finds the bundle you built; from anywhere else, pass `--bundle <dir>`.

Leave it running and open a second terminal.

## Create your first environment

```sh
hangar new my-app --repo https://github.com/Heknon/Hangar
```

Hangar resolves the spec (the operator's defaults, a template, the repository's own `devcontainer.json` if it has one, and your options), checks it against policy, and waits until the environment is ready. Without `--repo` you get an empty workspace.

On AWS and Hetzner, `hangar new` also prints what the environment is estimated to cost an hour. Docker, Kubernetes and SSH have no price list, so they print one only when the operator's policy has a rate card for them; the local server has none. [Pricing](pricing.md#cost-estimates) explains where estimates come from.

Run a command in it, or open a shell:

```sh
hangar run my-app -- git log --oneline -3
hangar shell my-app
```

`hangar run` exits with the command's own exit code, so scripts can use it like a local command. `hangar shell` reconnects on its own if your network drops.

## Open a port

Start a server inside the environment on port 3000, then expose it:

```sh
hangar port preview my-app 3000
```

The preview URL goes through Hangar's gateway. Only people who may connect to the environment can open it. To reach a port from your own machine without exposing anything, forward it instead:

```sh
hangar port forward my-app 3000
```

## Pause, fork and resume

```sh
hangar pause my-app
hangar resume my-app
hangar fork my-app my-app-try
```

A pause keeps the disk and stops the compute; `hangar status my-app` shows the pause levels the provider offers. A fork is a new environment from the same repository, with its uncommitted changes and the agents' history, to try something without touching the original. The local server keeps these snapshots in its data directory.

## Delete it

```sh
hangar delete my-app-try
```

Hangar shows what goes and asks you to type the name. In a script, or anywhere it cannot ask, add `--yes`.

Snapshots stay for a while after a delete. `hangar list --all` shows the deleted environments a snapshot can bring back, and `hangar resume` brings one back:

```sh
hangar list --all
hangar resume my-app-try
```

## Add a provider of your own

On an instance that allows it (`userProviders.enabled` in `broker.yaml`), you can add your own Kubernetes cluster, AWS account or Hetzner Cloud project. List the kinds the instance offers and the fields one needs:

```sh
hangar provider add
hangar provider add hetzner --setup
```

Then add it. Hangar tests the connection before it saves anything:

```sh
hangar provider add hetzner my-hetzner --set auth.token=@hetzner-token.txt --set allowFrom=203.0.113.10/32
hangar new my-app --provider my-hetzner
```

The console has the same flow under **Providers**, with each kind's setup steps. The [provider guides](providers/index.md) explain what each kind needs.

## Run Hangar for a team

A team instance keeps its state in Postgres and reads its settings from `broker.yaml`. To try one on your machine, start a Postgres and the example configuration from the checkout:

```sh
docker run -d --name hangar-postgres -p 127.0.0.1:5432:5432 -e POSTGRES_USER=hangar -e POSTGRES_PASSWORD=hangar mirror.gcr.io/library/postgres:16
hangar server start --config examples/local/broker.yaml
```

In another terminal, sign in with the example's static token:

```sh
hangar login http://127.0.0.1:8080 --token dev-token-change-me-0123456789
```

Change that token before anyone else can reach the broker. [Configuration](operations/configuration.md) explains each section of `broker.yaml`, including LDAP and OIDC sign-in.

## Next steps

- Read [Concepts](concepts.md) for how environments, providers and templates fit together.
- Write `.hangar/devcontainer.json` for your repository with `hangar init`.
- Run your tests in a fresh environment per CI job with the [CI recipes](ci.md).
