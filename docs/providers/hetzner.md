# The Hetzner Cloud provider

Environments on Hetzner Cloud servers in a project of your own. Each environment is one server with a Hetzner
Volume of its own for `$HOME` and the workspace. The Volume outlives pauses and server replacement, and is
deleted with the environment. Hangar works in the project with an API token and changes only what it labelled
`hangar-managed=true` under its own prefix.

The code is in [`providers/hetzner`](../../providers/hetzner). The design is next.md section 9, "Hetzner Cloud",
and "Common shape for VM clouds". Robot (dedicated servers), Kubernetes on Hetzner and zone verbs are not part
of it.

## Setting it up

There are two ways in:

- **A provider you add yourself** (console: Providers, Add, Hetzner Cloud; or `hangar provider add hetzner`).
  It needs `userProviders.enabled` in broker.yaml.
- **A shared provider in broker.yaml**, run with `hangar provider serve hetzner` as a CLI or HTTP provider (see
  below).

### 1. A project for Hangar alone

A Hetzner API token reaches its whole project: every server, Volume, firewall and key in it, Hangar's or not.
Make a project for Hangar alone in the Hetzner Cloud console, so the token can touch nothing else. The
connection test says how many servers, Volumes and primary IPs the project already holds, and warns when it is not
empty.

Hangar never touches a resource without its `hangar-managed=true` and `hangar-provider=<prefix>` labels, and
each provider has a prefix of its own (from the broker's key for a provider you add, from `HANGAR_HETZNER_KEY` for a shared
one), so two providers in one project never reap each other's servers. The project is still the boundary that
holds: a label is not a permission.

### 2. The token

In the project: Security, API tokens, Generate API token, with **Read & Write** permission. Paste it into the
form (or give it to `hangar provider add`). It is stored encrypted, like every provider credential, and never
written to a server's user data, a label or a log. To rotate it, make a new one, edit the provider with it,
then delete the old one: the environments stay the provider's, since its prefix does not depend on the token.

### 3. What to admit, and where

- **Allow from** (`allowFrom`, required): the CIDRs the servers accept SSH from, which are your gateway's and
  your broker's addresses (in `private` mode, the address your VPN or relay reaches the Network from). Each
  environment's firewall admits those alone, on port 22 (SSH) and 32768-60999 (the container's published ports,
  which the gateway dials). People reach ports through the gateway; nothing is open to the internet.
- **Region** (`networkZone`): `eu-central` (fsn1, nbg1, hel1), `us-east` (ash), `us-west` (hil) or `ap-southeast`
  (sin). **Locations** narrows it; the provider places each environment in the first of them that has room, and
  tries the next on `resource_unavailable`. Which locations sell which server types is read from the API, not
  assumed.
- **Address** (`address`): `ipv4` (the default; a primary IPv4 address is billed per hour), `ipv6` (the server
  has only an IPv6 address; a NAT server gives it IPv4 egress) or `private` (no public address; the broker and
  gateway reach it over a Hetzner Network, egress goes through the NAT server; a shared provider in broker.yaml
  only, since the broker's SSH to the servers is not behind its outbound guard). The NAT server is made when the
  first environment needs it and deleted once it has been idle for 15 minutes. The provider uses only a Network it
  made, with its own range (`10.88.0.0/16` by default); one of the same name with another range is refused.

### 4. The snapshot bucket (optional)

Forks and archive pauses keep a light snapshot (the files, not the disk) in a bucket. Give a bucket name and an
Object Storage S3 key pair (Hetzner console: Object Storage, Manage credentials). Hetzner Object Storage is used
in the region's first location by default; **Snapshot endpoint** points at any S3-compatible store instead.
**Create the bucket** makes it on the connection test, private, with a lifecycle rule that clears only what
nothing reads (unfinished uploads, old versions); snapshots' retention is the broker's.

### 5. The connection test

Before saving, the broker checks, through its outbound guard:

| Check | What it does |
| --- | --- |
| reads | lists the project's locations: a wrong or revoked token stops here |
| writes | makes and deletes a labelled SSH key: a read-only token stops here, rather than every create failing later |
| locations | which of the chosen locations exist and sell server types now |
| project | what the project already holds, and the warning that the token reaches all of it |
| snapshot bucket | reaches the bucket with the S3 keys (and makes it, when asked) |

Messages carry Hetzner's error code, never its text.

### A shared provider in broker.yaml

```yaml
# broker.yaml
providers:
  hetzner:
    cli: [hangar, provider, serve, hetzner]
    env:
      HANGAR_HETZNER_API_TOKEN: ...        # or HCLOUD_TOKEN
      HANGAR_HETZNER_KEY: ...              # a random secret, 16 characters or more, kept for this provider
      HANGAR_HETZNER_ALLOW_FROM: 203.0.113.10/32,203.0.113.11/32
      HANGAR_HETZNER_ZONE: eu-central
      HANGAR_HETZNER_BUNDLE_IMAGE: ghcr.io/heknon/hangar-bundle:0.1.0
```

`HANGAR_HETZNER_KEY` keys the owner labels (`hangar-owner` is a keyed hash, never a name), seals each
environment's definition and, unless `--name-prefix` is set, names the provider's prefix; the provider refuses
to start without it. Keep it the same for the provider's life: a new key is a new provider, which does not see
the environments the old one made. The API token can be rotated at any time (make a new one, update the
variable, then delete the old one in the console): the prefix does not depend on it. Every flag has a `HANGAR_HETZNER_*` variable (`--locations`,
`--address`, `--image`, `--disk-gb`, `--name-prefix`); the token is a variable only, never a flag. Long verbs
(create, pause, resume, delete) run in a detached worker, so the CLI call returns at once.

For providers people add, broker.yaml sets `userProviders.hetzner`: `endpoint` (the API, for a proxy or a
fake), `allowPrivate` (CIDRs the outbound guard allows though not public) and `sshBin` (the broker needs an
`ssh` client).

## Pause levels and what they cost

| Level | What happens | Billed while paused | Resume |
| --- | --- | --- | --- |
| `park` (default) | the server is deleted; the Volume is kept, detached | the Volume only | a new server in the Volume's location, the Volume attached (about a minute) |
| `stop` | the container stops and the server powers off | **everything**: Hetzner bills a powered-off server in full, and its IPv4 address | power on (seconds) |

`stop` carries a warning note, which the console and CLI show before it is chosen. Archive (a light snapshot to
the bucket, then nothing kept but the snapshot) works where a bucket is set.

## Prices and currencies

Prices are read live from `GET /v1/pricing` (held an hour by the provider, a day by the broker): server types
per location, Volumes per GB, the primary IPv4 address. Hetzner bills by the hour up to a monthly price per server, and estimates say so
(`computeMonthlyCap`). A bundled sheet is used when the API cannot be reached.

Hetzner prices in euros. Hangar keeps every amount in US dollars: a euro price is converted when it is read,
with the original amount and the rate kept beside it (the estimate's `original`). Rates are set in broker.yaml:

```yaml
# broker.yaml
cost:
  exchangeRates:
    source: ecb            # the ECB's daily reference rates (the default), fetched at most once a day
    # url, allowPrivate: a mirror inside your network
  # or, for an air-gapped broker:
  # exchangeRates: { source: fixed, asOf: 2026-12-01, perUsd: { EUR: 0.92, GBP: 0.79 } }
  # or none: euro prices stay unpriced
```

People choose the currency they see amounts in (console: Costs, Show amounts in; CLI: `hangar currency set
EUR`), and org admins choose one for the org's amounts. Converted amounts are marked `≈`; budgets, the ledger and
reports stay in dollars.

## How it works

- **Commands over SSH.** The broker reaches each server over SSH with a key of that environment's own, which
  `authorized_keys` forces to one command (`hangar-ssh-exec`, which runs Hangar's helpers and nothing else,
  never a shell). sshd takes keys only, no passwords.
- **The host key is pinned at create.** The server proves itself at first contact with a nonce the broker put
  in its user data (and the server scrubs), then its ed25519 host key is pinned; a changed key is refused.
- **Local state.** The environments' SSH keys (derived, so any process of the provider makes the same) and pinned
  host keys are written to `$XDG_STATE_HOME/hangar/hz-<hash>` (else `~/.local/state/hangar/…`), or the
  `stateDir` given. The provider uses the directory only if it is a real directory the user running it owns with
  mode 0700, and writes each file as a new 0600 file renamed into place, never through a link.
- **The firewall** admits SSH (22) and the published ports (32768-60999) from `allowFrom` alone. Environments
  cannot reach the metadata service (169.254.169.254), which holds the user data.
- **The private Network** (`ipv6` and `private`): Hetzner Firewalls do not filter traffic inside a Network, so
  each server's own nftables rules take from the Network only its gateway and `allowFrom`. With direct
  networking (`directNetwork`, on by default, next.md section 19) other environments of the same provider reach
  its published ports (32768-60999) directly, whoever owns them; never its SSH. Environments of different owners
  can therefore reach each other's published ports over the Network: for a provider you add that is you and
  those you share with; for a shared provider in broker.yaml it is everyone's, so set
  `HANGAR_HETZNER_DIRECT_NETWORK=false` (`--direct-network false`) there unless that is wanted, and environments
  then reach each other only through the gateway.
- **One Volume per environment**, in the server's location, attached without Hetzner's automount and mounted
  by Hangar's disk helper for the container's home and workspace.
- **Labels:** `hangar-managed`, `hangar-provider` (the prefix), `hangar-env`, `hangar-owner` (a keyed hash),
  `hangar-template` (an opaque id). An environment's definition is kept in its SSH key's labels, with no secrets.
- **Deletes are final across processes.** A delete renames the definition key (a tombstone) before anything
  else, and every writer checks for it, so a create running in another process stops and removes what it made.
  A create that fails removes what it made. The reaper removes resources whose environment is gone, and never
  touches one an operation is working on.
- **Names are hashed from the request**, so a retried create finds what the first made instead of making it
  twice.
- **Errors**: Hetzner's error text, and what a server prints, are never relayed to status, answers or logs;
  only the error's code and which step failed.
- **The rate limit** (3600 requests an hour per project): status shares the lists it reads, longer the more pages
  they have (an hour of status polling with 600 environments takes about 1250 calls), and longer again when
  little of the budget is left. Near the limit calls queue one per refill, concurrent ones included, and a 429
  backs off (1, 2, 4 seconds…, or longer when `RateLimit-Reset` says a call comes back later). The limit is per
  project, so two providers or brokers in one project share it.

## Tests

- `providers/hetzner/src/hetzner.test.ts`: conformance, the contract conformance and the cross-provider suite
  (paired with memory, and with docker when Docker is there) against a fake Hetzner Cloud API whose servers
  run the real user data and a fake `ssh` that checks host and client keys; delete races, the reaper, location
  fallback, the rate limit, IPv6 with the NAT server, prices and the probe.
- `providers/hetzner/src/server.test.ts`: the SSH lock-down on a real Ubuntu 24.04 container (needs Docker).
- `apps/broker/src/broker/hetzner-kind.test.ts`: the kind through the broker's API.
- `providers/hetzner/src/real-hetzner.e2e.test.ts`: against a real project, opt in with `HANGAR_HETZNER_E2E=1`,
  `HCLOUD_TOKEN`, `HANGAR_HETZNER_E2E_ALLOW_FROM` and `HANGAR_HETZNER_E2E_BUNDLE_IMAGE`. It creates real servers
  (a few cents a run) and is never part of `bun run check`.

### What the build assumed

There was no Hetzner account to build against; these come from Hetzner's API documentation and are what the
real e2e test should confirm first:

- Deleting a Volume that is still attached answers `locked`; a server's primary IPs are deleted with it.
- Volumes appear as `/dev/disk/by-id/scsi-0HC_Volume_<id>`.
- The metadata service is reachable from a server without a public address.
- A Network's gateway is its range's first address, and a `0.0.0.0/0` route through the NAT server works.
- Rootless Podman publishes on `::` for IPv6-only servers.
- The API has no endpoint for a project's limits; the probe reports what the project holds instead.
- Object Storage takes path-style requests and lifecycle rules.
- API tokens are 32 to 128 letters and digits.
