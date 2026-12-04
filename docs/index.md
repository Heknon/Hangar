# Hangar docs

Hangar runs development environments on machines and accounts you already have: a Docker host, SSH machines, a Kubernetes namespace, an AWS account or a Hetzner Cloud project. You create, pause, fork and move them with one CLI, a web console or the HTTP API.

These pages are served by every Hangar broker at `/docs`, so they work without an internet connection, inside an air gap included.

## Where to start

- [Getting started](getting-started.md) runs Hangar on your machine and creates a first environment.
- [Concepts](concepts.md) explains environments, providers, templates, pause levels, snapshots, forks and moves.
- [Choosing a provider](providers/index.md) compares what each provider can do.

## Using Hangar from code

- [CI recipes](ci.md) create an environment per job, run the tests in it and delete it.
- [SDKs](sdks.md) cover the TypeScript and Python clients.
- [Webhooks](webhooks.md) send environment, zone and budget events to a URL of yours.
- The [API reference](/docs/api/) lists every operation, generated from the API document the broker serves.
- The [CLI reference](reference/cli.md) lists every command, generated from the CLI itself.

## Running Hangar for a team

- [Configuration](operations/configuration.md) walks through `broker.yaml`.
- [Telemetry and privacy](operations/telemetry.md) says what Hangar logs and what leaves the process.
- [Backups](operations/backups.md) and [upgrades](operations/upgrades.md) cover the database and the encryption key.
- [Air-gapped installs](air-gap.md) move a release across the gap and verify every file.
- [Zone plugins](zone-plugins.md) add your own kinds of test capacity.

Hangar is pre-alpha. The `hangar/1` protocol and these pages may change before 1.0.
