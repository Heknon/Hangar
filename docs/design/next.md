# Design: Hangar beyond T3 Code

Status: draft. Built phase by phase following [build-guide.md](build-guide.md). Builds on `master` after `ccr-76213630-qd5qbu` and `claude/pensive-euler-4bs5b8` are
merged. Billing and plans are in [billing.md](billing.md).

## Goal

Hangar should be as easy to use as a hosted sandbox product and useful without any particular
harness. T3 Code is one runtime among several: a plain shell, headless commands, SSH (VS Code and
Cursor Remote-SSH), `code-server`, agent CLIs (Claude Code, Codex, OpenCode), or a custom app.

The goal of the whole plan is a complete product: every pillar below ships, and every provider in
section 9 is first-class. The phases at the end only set the order, and each may be split further.

Nothing has shipped and there are no customers, so this design changes the protocol and CLI freely:
it stays `hangar/1`, nothing is kept only for backward compatibility, and old names are renamed, not
aliased.

The rules that already hold stay:

- Small protocols. New provider abilities are **optional capabilities**, not required verbs.
- Policy belongs to the operator.
- Secrets never appear in status, logs, traces or the resolved spec.
- **Clients are provider-agnostic.** The console, CLI and SDKs never branch on a provider's kind or
  carry provider-specific wording. Anything a user needs to know about a provider's behaviour
  (billing while paused, what survives, why a capability is missing, how long a resume takes)
  arrives as data from the provider through the broker, and clients render it as-is. Adding a
  provider never needs a UI change.
- **Uniform environments.** An environment is the same on every provider: size, region, user,
  paths, variables, runtimes, lifecycle and network names (section 19). A provider may do less, but
  never differently, and says what it can't do as data before anything is created. Uniformity is
  what makes environments on different clouds work together.
- **One CLI.** Everything a person or script runs is a `hangar` subcommand (section 16). No more
  `hangar-*` binaries, and every command uses whole words.
- Every feature works in both connected and air-gapped deployments. A feature that needs the internet
  (live pricing, payments, Google sign-in) turns off cleanly when the network is not there.

## What already exists (after the merge)

So this design only describes the delta:

- Providers `memory`, `docker`, `ssh`, `kubernetes` (native, warm pools, storage volumes), `devpod`,
  with 8 environment verbs and optional zone verbs advertised through `capabilities.zoneKinds`.
- Broker: Postgres store, LDAP sign-in, API tokens, user providers (`kubernetes`, `openshift`),
  template catalog, recovery loop, idle reaper, forge credentials, zones and approvals,
  Artifactory and `hangar-pkg`.
- Gateway: stateless, ES256 JWT, `X-Hangar-Gateway: token-rejected | upstream-unavailable`,
  host routing `<envId>--<runtime>.<suffix>`.
- Snapshots: a small archive (runtime-declared paths, git bundle and working tree) in a directory or
  S3, and resume of a deleted environment (`/v1/environments:resumable`, `restoreFrom`).
- CLI: `create`, `list`, `status`, `events`, `start`, `stop`, `delete`, `connect`, `mirror`, `import`,
  `provider conformance`, and direct mode against a CLI provider.

## 1. Names

Every environment keeps its `envId`, which stays the canonical key in the protocol, the gateway and
provider calls. It can also have a **name**.

- A name is unique per owner among environments that are not deleted. It is
  `[a-z0-9][a-z0-9-]{0,38}`, cannot contain `--`, and cannot look like an envId.
- Anyone else addresses it as `owner/name`. This is the same convention templates use
  (`author/name`). `alice/my-app` works only if alice shared it with you.
- Every API route that takes `{id}` also accepts `name` or `owner/name`. Resolution order: an envId,
  then the caller's live environment with that name, then (for `resume` only) the caller's newest
  deleted environment with that name and a snapshot.
- Deleting an environment frees its name for `new`. `resume <name>` still finds the deleted one as
  long as no live environment has the name.
- If you don't give a name, the CLI generates one (`brisk-otter`), so the name column is never empty.
- Renaming is allowed (`PATCH /v1/environments/{id}` with `{ name }`). Share links use the envId, so
  renames don't break them.

## 2. CLI

One `hangar` binary (section 16). The command set is designed like a UI: whole words, one obvious
command per intent, the same shape everywhere.

### Shape

- **The environment is the main object,** so its verbs are top level: `hangar new my-app`,
  `hangar pause my-app`. Everything else is a group: a noun followed by a verb
  (`hangar snapshot save`, `hangar share add`). A group never acts without its verb, so environment
  names can never collide with group verbs.
- **Whole words.** `shell`, not `sh`; `delete`, not `rm`; `package`, not `pkg`; `--memory`, not `-m`.
  The only short flags are the universal ones: `-h`, `-f` (follow) and `-y` (yes).
- **`<env>` is a name, `owner/name`, or an envId.** Inside an environment it defaults to that
  environment, so `hangar zone list` needs no argument there.
- **Missing arguments are asked for, not errors.** In a terminal, `hangar shell` with no name offers a
  pick list of your environments. With no terminal (CI, `--json`), it fails with the usage line.
- **Every command takes `--json`.** Its output is the same object the API returns, and it is stable.
- **Destructive commands confirm** by showing what goes (environment, disk, snapshots kept or not) and
  asking for the name. `--yes` skips the prompt.
- **Every result names the next step.** After `new`: how to open a shell, and the preview URL if a
  port is forwarded. After an error: the command that fixes it.
- **Typos get a suggestion:** `hangar snapshto` prints `Did you mean "hangar snapshot"?`.
- **Exit codes:** 0 success; 1 failure; 2 usage; 3 not found; 4 permission or plan; 5 provider
  unavailable. `hangar run` exits with the command's own code.

### Commands

`hangar help` lists the commands in these groups, in this order. Commands that only work inside an
environment are listed only there.

**Environments**

| Command | Does |
| --- | --- |
| `hangar new <name> [--cpus 4] [--memory 8gb] [--disk 20gb] [--arch arm64] [--region eu] [--provider aws] [--capacity spot] [--repo URL] [--template T]` | print the hourly estimate on that provider before creating (`estimate: $0.0416/hr on aws (sample prices as of 2026-11-01)`; `hangar spec` shows it for each provider), then create and wait until ready; print the spec, the provider and the hourly rate |
| `hangar list [--all]` | your environments (`--all`: also those shared with you, and deleted ones that can be resumed) |
| `hangar status <env> [--watch]` | state, pause level, cost so far, problem and recent events |
| `hangar logs <env> [-f] [--runtime NAME]` | bootstrap and runtime logs |
| `hangar pause <env> [--level suspend\|stop\|park\|archive]` | pause (section 5); print `my-app paused (Park) · disk kept · billed for storage · $0.0011/hr`, then `so far $0.0014 (estimate)` on its own line |
| `hangar resume <env>` | from any pause level, or restore a deleted environment; print `my-app is running again, same files`, then `cost: $0.0416/hr (estimate, sample prices as of 2026-11-01) · so far $0.0014` |
| `hangar fork <env> <new-name> [--from SNAPSHOT] [--personal] [--provider P]` | section 6; to another provider, section 19. A fork of an org's environment is the org's; `--personal` (the org's admins only) makes it yours |
| `hangar move <env> --provider <name> [--region eu]` | move to another provider (`--region`: a region there), keeping the envId, name, shares and networks (section 19) |
| `hangar rename <env> <new-name>` | rename |
| `hangar delete <env> [--keep-snapshots]` | delete |

**Work inside**

| Command | Does |
| --- | --- |
| `hangar shell <env>` | interactive shell (section 3); reconnects on its own |
| `hangar run <env> -- <command…>` | run one command, stream its output, exit with its code |
| `hangar run --temporary [--repo URL] [--template T] -- <command…>` | create an environment, run, delete it afterwards whatever happens (Ctrl-C included); for CI and agent pipelines |
| `hangar open <env> [runtime]` | open T3 Code, code-server or another runtime in the browser |
| `hangar ssh <env>` | SSH through the gateway |
| `hangar ssh setup <env>` | add a `Host` entry to `~/.ssh/config` for VS Code and Cursor Remote-SSH |

`hangar ssh <env> --stdio` is the `ProxyCommand` that `ssh setup` writes. It is hidden from help.

**Ports**

| Command | Does |
| --- | --- |
| `hangar port preview <env> <port> [--link 1h \| --private]` | a preview URL; `--link` makes a share link that expires, `--private` revokes them |
| `hangar port forward <env> <port> [--local-port N]` | tunnel to `localhost`, nothing public |
| `hangar port list <env>` / `hangar port close <env> <port>` | |

**Networks**

| Command | Does |
| --- | --- |
| `hangar network create <name>` / `list` / `delete <name>` | environment networks across providers (section 19) |
| `hangar network add <network> <env>` / `remove <network> <env>` | |
| `hangar network expose <env> <port>` / `unexpose <env> <port>` | let members of the environment's networks reach this port |
| `hangar network status <network>` | members, names, and each pair's path (`direct` or `relay`) and latency |

**Snapshots**

| Command | Does |
| --- | --- |
| `hangar snapshot save <env> <label> [--disk]` | named snapshot (section 6) |
| `hangar snapshot list <env>` / `restore <env> <label>` / `delete <env> <label>` | |

**Sharing** (Team in cloud mode, see billing.md)

| Command | Does |
| --- | --- |
| `hangar share add <env> <user> --role viewer\|user\|admin` | section 17 |
| `hangar share list [<env>]` / `hangar share remove <env> <user>` | without `<env>`: what is shared with you |

**Cost and storage**

| Command | Does |
| --- | --- |
| `hangar cost [<env>] [--month 2026-11] [--org <slug>]` | accrued and forecast, by environment and provider; with `<env>`, its ledger |
| `hangar storage` | snapshot storage per environment, largest first, against your quota (section 6) |
| `hangar budget list` / `hangar budget set <scope> <amount>` / `hangar budget remove <scope>` | section 10; scope is `user`, `user:<id>`, `org:<slug>` or `template:<name>` |

**Account**

| Command | Does |
| --- | --- |
| `hangar login [<url>]` | sign in; with a URL, also adds that Hangar instance and switches to it |
| `hangar logout` / `hangar whoami` | |
| `hangar instance list` / `use <name>` / `remove <name>` | the Hangar instances this CLI knows |
| `hangar token create --scope envs:run --template ci --expires 7d` / `list` / `revoke <id>` | scoped tokens (section 17) |

**Project**

| Command | Does |
| --- | --- |
| `hangar init` | write `.hangar/devcontainer.json` for the current repository, asking a few questions |
| `hangar spec [--repo URL] [--template T] [--provider P \| --portable]` | show the resolved spec, whether policy allows it, what a provider (or each one) cannot meet (section 19), and, where something prices environments, each provider's hourly estimate and the prices it comes from |
| `hangar template list` / `show <name>` / `publish <file>` | templates |

**Administration**

| Command | Does |
| --- | --- |
| `hangar provider add <kind>` / `list` / `check <name>` / `remove <name>` | user and operator providers; `check` re-runs the probe (section 6) |
| `hangar provider test <command…>` | run the conformance suite against any provider |
| `hangar webhook add <url> --events env.ready,env.failed` / `list` / `test <id>` / `deliveries <id>` / `redeliver <id> <delivery>` / `rotate <id>` / `remove <id>` | section 12 |
| `hangar airgap mirror <manifest>` / `hangar airgap import <archive>` | carry a release across an air gap |
| `hangar server start [--local]` | run the broker and gateway (`--local`: on this machine with Docker, the quickstart) |
| `hangar gateway start --broker <url>` | run a gateway on its own (section 11) |

**Inside an environment**

| Command | Does |
| --- | --- |
| `hangar zone request <kind>` / `list` / `deploy <zone> <file>` / `logs <zone>` / `release <zone>` | zones |
| `hangar package find <name>` / `setup` / `doctor` / `mcp` | Artifactory package sources |
| `hangar network hosts` | peer names and addresses, when they could not be written to `/etc/hosts` |
| `hangar identity token [--audience AUD]` | a workload identity token for this environment (section 19) |

Output is short by default: one progress line that updates in place, then one summary line. Cost
appears only when the provider gives an estimate (section 10).

## 3. Shell, run and SSH without sshd

`hangar environment boot` (the environment's entrypoint, section 16) gets a built-in **control runtime** (`control`). It is always present, needs no root,
and works under OpenShift's restricted SCC. It listens on one port inside the environment and the
gateway proxies it like any other runtime, so it works on every provider with no provider changes.

It serves one WebSocket protocol with binary frames tagged by channel: `stdin`, `stdout`, `stderr`,
`resize`, `signal`, `exit`.

- **run**: `{ argv, cwd?, env?, tty: false, timeout? }` runs as `remoteUser` and streams output.
  The final `exit` frame carries the code. The broker exposes it as `POST /v1/environments/{id}:run`.
  That route returns a streaming response, or a WebSocket on upgrade.
- **shell**: `{ tty: true, cols, rows }` opens a login shell on a PTY. Each shell gets a session id and a ring
  buffer (default 256 KiB). A client that reconnects with the session id within 10 minutes gets the
  output it missed and keeps the same shell. This is required: on Vercel every WebSocket ends at the
  function's max duration, and laptops sleep.
- **tcp**: `{ port }` opens a raw byte stream to `127.0.0.1:<port>` inside the environment. This is
  what `hangar port forward` and `hangar ssh` use.

**SSH without exposing SSH.** `hangar ssh <env> --stdio` is an OpenSSH `ProxyCommand` that tunnels
over the control runtime's `tcp` channel to the environment's `sshd`. VS Code and Cursor Remote-SSH
then work through the gateway on any deployment, including Vercel, where raw TCP is impossible.
`hangar ssh setup <env>` writes the `Host` block for it. Providers that return a direct `ssh` endpoint
(the `ssh` provider, in-VPC AWS) keep doing so, and the CLI prefers that path when it can reach it.

Activity: an open shell, a running command, and bytes moving on a tcp channel all count as client traffic
for the idle reaper. A long `run` also touches the busy-signal file.

## 4. Ports and previews

- `POST /v1/environments/{id}/ports` with `{ port, protocol: "http", visibility: "private" | "link" }`
  registers an exposed port. `devcontainer.json` `forwardPorts` registers ports automatically at
  create time.
- Preview URLs use the existing host form with a reserved runtime name, `p<port>`:
  `https://<envId>--p3000.<gatewayHostSuffix>/`. Path form: `https://<gateway>/e/<envId>/p3000/`.
  Runtime manifests may not be named `p` followed by digits. Host form is preferred, because many dev
  servers (Vite, Next.js) assume they are served at `/`.
- `private`: the gateway's normal token and cookie flow, so only users who can connect to the
  environment get in.
- `link`: a signed share link with an expiry (default 1 h, policy caps it). It lets anyone with the
  URL in until the link expires or is revoked (`DELETE /v1/environments/{id}/ports/{port}/links`).
  Policy can turn `link` off entirely.
- `hangar port forward <env> 5432 --local-port 15432` opens a local listener and tunnels each connection over the
  control runtime's `tcp` channel. Nothing is exposed publicly.

Built in phase 2e as above (docs/architecture.md, "Ports and previews"), with these decisions: a preview is the
control runtime's `tcp` channel (its token is scoped to its port), so it needs no provider change; a browser
without a token on a private preview is sent to the console's `/open/<envId>/p<port>`; share links need
`gatewayHostSuffix` (a path shares the gateway's origin), and with a suffix set previews are served at their
hostnames only; a link's secret is redeemed by the gateway, which keeps the token, so revoking takes at most 30 s,
for open WebSockets and streams too (rechecked on the same clock), and every preview tunnel ends after 12 h;
share links' visitors share one pool of 16 channels per environment; policy is `ports.links` and
`ports.linkMaxTtl` (24h); `forwardPorts` is met by the broker on every provider (create, recreate, resume of a
deleted environment) and no longer reaches providers, and an entry it cannot preview is refused at create; the
gateway's cross-origin check never trusts a client's `X-Forwarded-Host`, nor with a suffix the gateway's public
host, where a browser then opens no runtime at all (the path form takes header tokens only, for programs). The operator's `gatewayHostSuffix` must
be a domain of its own, ideally on the Public Suffix List, since previews' pages can set cookies for all of it.

## 5. Pause and resume

**Pause** is the user-facing verb for "stop paying for this, but keep it". Each provider offers some
of the levels below, and pause goes as deep as policy allows. Resume works from every level, and
from a deleted environment that has a snapshot.

| Level | What happens | What survives | Cost while paused | Resume |
| --- | --- | --- | --- | --- |
| `suspend` | memory saved to disk, compute released: EC2 hibernate, Boat native pause, a VM memory snapshot | running processes, open shells, agent mid-turn | disk only | seconds; same processes |
| `stop` | compute released, disk attached and kept: Kubernetes deletes the pod and keeps the PVC (today's behaviour), EC2 stop, Docker stop | the whole disk | disk only (Docker and SSH: nothing extra) | the time to schedule a pod or boot a VM |
| `park` | compute deleted, disk kept detached: Hetzner deletes the server and keeps the Volume | the whole disk | disk only | create a server, reattach |
| `archive` | light snapshot taken, then compute and disk deleted | the light snapshot (section 6) | snapshot storage only, cents per month | fresh disk, restore |

- Providers describe each level they support in `capabilities.pause`. The broker adds `archive`
  itself when snapshots are on. Clients build the pause menu, labels and warnings only from this
  data:

  ```jsonc
  "pause": [
    {
      "level": "park",
      "default": true,
      "label": "Park",
      "billing": "storage",                  // none | storage | compute (compute = still billed as running)
      "survives": "disk",                    // memory | disk | snapshot
      "resumeSeconds": { "typical": 45 },
      "notes": []
    },
    {
      "level": "stop",
      "label": "Power off",
      "billing": "compute",
      "survives": "disk",
      "resumeSeconds": { "typical": 15 },
      "notes": [{ "severity": "warning", "text": "This provider bills powered-off servers at the full hourly rate." }]
    }
  ]
  ```

  `billing` and `survives` are fixed enums, so clients can sort levels and pick icons without
  knowing the provider. `label` and `notes` are the provider's own words, shown verbatim. The
  estimate (section 10) adds `costHourly` per level for the environment's actual spec, so the
  console can show "Park · $0.0011/hr · disk kept" for any provider.
- `probe` (section 6) checks the levels per scope and can mark one unavailable with a reason, which
  is also shown verbatim. EC2 hibernation, for example, needs a supported instance
  type, an encrypted root volume large enough for RAM, and the option set at launch. `archive` needs
  only snapshots to be on, so it works on every provider.
- `hangar pause` uses the policy default, then the provider's `default`, then the cheapest level
  whose `survives` is `memory` or `disk`, by `billing` and then `costHourly`. `--mode` picks one; `archive` must be asked for or set by
  policy.
- Policy escalates over time with `lifecycle.pause`. For example
  `{ idle: 2h → stop, after: 3d → archive }` means "stop 2 h after you leave, archive after 3 days
  stopped". The existing `idleTimeout` becomes shorthand for the first step, and `ttl` still deletes.
  Named snapshots and shared storage volumes are never removed by archiving.
- Status: `paused` becomes a protocol state, replacing `stopped`. A `pause` field
  carries `{ level, label, billing, survives, since, costHourly?, resumeSeconds, notes }`, copied from
  the descriptor at pause time. The CLI and console render it generically, for example
  `paused (Park) · disk kept · $0.0011/hr`.
- The cost ledger (section 10) records each pause level as its own interval with its own rate, so
  `so far` is exact across pauses.
- Kubernetes warm pools: a paused environment's pod is never returned to the pool; it is deleted as
  today. A Kubernetes `suspend` level could come later with checkpoint/restore (CRIU) where the
  cluster allows it. It is not in the first version.

## 6. Snapshots and fork

Two things are easy to mix up, so the design names them separately:

| Kind | What it holds | Where | Always available |
| --- | --- | --- | --- |
| **light** | the existing snapshot archive: runtime-declared paths, git bundle, working tree | broker snapshot store (directory, S3, MinIO, or the provider's bucket, section 9) | yes, when snapshots are on |
| **disk** | the whole data disk | provider-native: Kubernetes VolumeSnapshot or PVC clone, EBS snapshot, Hetzner volume snapshot (via server image), Boat fork | only where the provider and the cluster allow it |

Neither kind captures running processes. A fork has the same files and the same agent history stored
on disk, and its runtimes start fresh.

**Capabilities.** Providers advertise what they can do:

```jsonc
"capabilities": {
  "snapshots": { "disk": true },             // supports disk snapshots
  "fork": { "methods": ["volume-clone", "volume-snapshot"] }   // best first
}
```

Each is optional. A provider that lists nothing still gets light snapshots and light fork from the
broker, because those only need the bundle and the snapshot store.

What a provider *can* do and what works *for this user* are different questions. One cluster gives
alice's namespace a `VolumeSnapshotClass` and RBAC on `volumesnapshots`; another cluster, or bob's
namespace on the same one, has neither. So the broker finds out when the provider is hooked up,
not when someone runs `fork`.

**Probing (new optional verb `probe`).** The provider is given its config and credentials, plus a
scope: a namespace, a storage class, a region. It actually checks each capability it advertises and
returns what works:

```jsonc
{
  "checkedAt": "2026-11-28T10:00:00Z",
  "scope": { "namespace": "hangar-alice", "storageClass": "ceph-rbd" },
  "results": {
    "fork.volume-clone":    { "available": true },
    "fork.volume-snapshot": { "available": false, "reason": "no VolumeSnapshotClass for driver rbd.csi.ceph.com" },
    "snapshots.disk":       { "available": false, "reason": "RBAC: cannot create volumesnapshots in hangar-alice" },
    "estimate":             { "available": true, "source": "ratecard" },
    "snapshotStore":        { "available": true, "store": "s3://hangar-snapshots-…" }
  }
}
```

Checks never touch user data. Most are read-only: `SelfSubjectAccessReview`, listing CRDs and
`VolumeSnapshotClass` objects, IAM `SimulatePrincipalPolicy`, describe calls. When a read-only check
can't prove anything, the probe creates a tiny labelled test object and deletes it: a 1 GiB PVC
cloned from a 1 GiB PVC, or an S3 put/get/delete.

**When probes run:**

- in `/v1/providers:test`, before a provider is saved, so the wizard shows a capability table before
  you commit;
- on save;
- daily;
- whenever the provider's config or credentials change;
- the first time a new scope is used, such as a template that picks a different storage class or a
  user with their own namespace on a shared provider;
- on demand: a "Re-check" button in the console, and `hangar provider check <name>`.

Results are stored per `(provider, scope)` in Postgres. The console's provider page lists them with
the provider's `reason` text, unchanged. Capability names map to generic labels in one shared table
in `@hangar/protocol`, not in the UI. The CLI's `hangar new` and `hangar fork` print the fork and snapshot fidelity ahead of time
when it is lower than disk.

**Choosing a method.** The broker reads the stored results for the environment's scope and picks the
best available method. Light is always last. There's no trial and error on the user's request.

**The safety net.** A check can go stale: RBAC revoked an hour later, a snapshot class deleted. A
provider that hits a method it can't use returns `unsupported` with `retryable: false` and a reason.
That is a new `ErrorCode`, distinct from `failed`. The broker marks that result unavailable,
schedules a re-probe of the scope, and falls back to the next method in the same request. That
should be rare, and it is logged and counted
(`hangar_capability_drift_total{provider,kind}`).

**The response says what happened:** `{ envId, name, method: "volume-clone" | "light" | …,
fidelity: "disk" | "workspace", notes: [...] }`.

**Fork API.** `POST /v1/environments/{id}:fork` with `{ name, snapshot?, overrides? }`. A source
environment that is running is snapshotted first: a light snapshot via the bundle, or a disk snapshot
via the provider (crash-consistent, the same as a power cut). The new environment gets its own
envId, disk, credentials and secrets. Secrets are re-resolved for the caller, and zones are not
copied. A fork of an org's environment lands in that org, as does a create restoring one of its
snapshots: an org's data stays in the org. `personal: true` makes it the caller's own instead, and only
the org's admins and owners may (built in phase 3; architecture.md, "An org's data stays in the org").

**Named snapshots.** `POST /v1/environments/{id}/snapshots` with `{ name, kind?: "light" | "disk" }`.
Named snapshots are never pruned by retention. They are removed only explicitly, or when their
environment is deleted and the user chooses to delete its snapshots. A quota per user is set in
policy (`snapshots.named.max`, `snapshots.named.maxBytes`). `snap restore` on a running environment
stops it, restores, and starts it again. For a light snapshot that means a fresh disk plus the
restore step bootstrap already has.

### Storage usage

Users see what their snapshots take, so they can keep it in check themselves:

- The console's **Storage** page lists every environment (live, paused, archived or deleted with
  snapshots kept), with:
  - its snapshot count;
  - its total compressed size;
  - which store holds it;
  - the date of its last snapshot.

  It sorts by size by default, largest first. From the row you can delete the environment, or
  only its snapshots. A bar at the top shows use against the hosted quota (billing.md) when the
  hosted store is in use.
- `hangar storage` prints the same table; `hangar list --sort storage` sorts environments by it.
- Each environment's detail view shows its snapshot sizes next to its cost.
- At 80% of a quota, owners get a warning (console banner, webhook `storage.warning`). At 100%:
  - nothing already saved is deleted;
  - automatic snapshots keep only the newest per environment;
  - `snapshot save` and the `archive` pause level are refused with `quota_exceeded`, which says how
    much to free and links to the Storage page.

## 7. Runtimes

Bundle components ship only when a runtime asks for them (already the direction on `pensive`). The
built-in manifests are:

| Runtime | Root needed | Notes |
| --- | --- | --- |
| `control` | no | always on, section 3; never listed in `connect` |
| `agents` | no | Claude Code, Codex and OpenCode CLIs, with config materialized as today |
| `sshd` | yes | skipped with a message when the entrypoint is not root; `hangar ssh` reaches it |
| `code-server` | no | browser VS Code at `<envId>--code-server.<suffix>` (one name in the URL and the runtime, so the gateway needs no alias); its component is opt-in at bundle build (`--code-server`, about 740 MB) |
| `t3-server` | no | T3 Code; opt-in, no longer a default |

The default runtime set for a new environment is `agents` (plus `control`). Templates and
`customizations.hangar.runtimes` choose others; a create's `runtimes` replaces what they chose. An empty list
in a template or repo is control alone; in a create request it chooses nothing (the template, repo or default
set decide), and `["control"]` (`hangar new --runtime control`) asks for control alone. A runtime needing root is refused before create where the provider's
entrypoint is not root (`capabilities.root`), and skipped with a reason where a provider cannot tell. Built in
phase 2d; [architecture.md](../architecture.md#runtimes) has the details.

## 8. Auth providers

Sign-in becomes a list of configured providers rather than LDAP only. Set it in `broker.yaml` or
through `HANGAR_AUTH_PROVIDERS`, with per-provider settings in env vars or files for secrets.

```yaml
auth:
  providers:
    - { kind: ldap, id: corp, ... }               # existing
    - { kind: oidc, id: google, issuer: https://accounts.google.com, clientId: ..., clientSecretFile: ... }
    - { kind: oidc, id: adfs, issuer: https://adfs.example.com/adfs, ... }   # ADFS 2016+, Entra ID, Okta, Keycloak, Authentik
    - { kind: password, signup: true, requireEmailVerification: true }
```

- `oidc` covers Google, GitHub (through its OAuth flow with a small adapter), ADFS, Entra ID, Okta and
  Keycloak. Users are keyed by `(providerId, subject)` and linked to one Hangar user by verified email
  when the operator allows linking.
- **No SAML.** SAML depends on XML signature verification, which has a long history of
  authentication bypasses. In March 2025, two critical bugs in ruby-saml (CVE-2025-25291 and
  CVE-2025-25292, CVSS 9.8) let attackers sign in as any user, because two XML parsers disagreed about
  the same document. Hangar stays OIDC-only. An organisation whose identity provider speaks only SAML
  puts Keycloak, Entra ID or Okta in front of it to bridge SAML to OIDC, and the docs show how.
- `password`: local accounts with argon2id hashes, rate limits in Postgres, and optional self-signup.
  Email verification and password reset need SMTP. Without SMTP, signup is off and admins invite
  users with one-time links.
- The cloud deployment enables `google` and `password`. Self-hosted enables whatever the operator
  configures. LDAP remains the air-gap default.
- Login rate limiting moves from process memory into Postgres, because the broker may run as many
  instances (section 11).
- SCIM provisioning is listed in billing.md under Team, and is self-hosted-free like everything else.

Built in phase 4: `oidc` (authorization code with PKCE, state, nonce and a browser-bound flow cookie;
issuer, audience and clock-skew checks; `linkByEmail` for verified emails), `ldap` and `password` (argon2id,
admin invites), in any combination and order, plus static tokens; the console signs in with an HttpOnly
cookie and a CSRF header, the CLI with a bearer token (`hangar login --provider <id>`). The Postgres
limiter counts per username and address and per username alone. Not built: GitHub's OAuth adapter,
self-signup, email verification and password reset (all wait for SMTP), SCIM. architecture.md, "Broker
state, accounts and tokens", has the details.

## 9. Providers

`ProviderKind` in `packages/protocol/src/console.ts` grows from `kubernetes | openshift` to
`kubernetes | openshift | aws | gcp | azure | hetzner | digitalocean | fly | boat`. Each kind has a
Zod-discriminated config and credential shape, encrypted as in section 11, and is validated by
`/v1/providers:test` before saving. That route checks both the connection and `probe` (section 6),
so the wizard ends with a table of what works with these credentials, and why anything doesn't. The
console provider form is one generic wizard driven by a form schema the provider returns, so a new
kind needs no console code. Probing applies to the existing `kubernetes` and `openshift` kinds too.

**Scope for now: AWS and Hetzner are the clouds built.** Phase 6b builds `aws` fully and phase 6c
builds `hetzner` (docs/hetzner.md). GCP, Azure, DigitalOcean, Fly.io and Boat stay designed below so
the interfaces keep room for them, but they are deferred: no code, fakes or modules until they are
scheduled again. `ProviderKind` gains only `aws` and `hetzner` for now.

Every provider below is first-class once built. Each one:

- implements the 8 environment verbs through `@hangar/provider-kit`, in-process and as a CLI;
- meets the environment contract (section 19): portable sizes, regions and arch, the same user,
  paths and variables, and says before create what it cannot meet;
- describes in `capabilities.network.direct` which scopes its environments can reach directly, for
  environment networks (section 19);
- describes its pause levels, fork methods, estimate and notes as data (sections 5 and 6);
- creates a snapshot bucket in one click where its cloud has object storage;
- ships a fake API for tests, passes the conformance suite (including its cross-provider part,
  section 19), and has an opt-in real-cloud e2e test that is gated by env vars, runs paired with
  `docker`, and never runs in `bun run check`;
- tags or labels everything it creates with `hangar-managed`, `hangar-env`, `hangar-owner` and
  `hangar-template` (in each cloud's own label syntax), so cleanup and cost reports find it.

Zone verbs are optional and not part of the first version of any of these.

**Common shape for VM clouds** (AWS, GCP, Azure, Hetzner, DigitalOcean): a VM runs rootless Docker
or Podman and the bundle, and a separate data disk per persistent environment holds `$HOME` and the
workspace. Inputs are delivered over the control channel or the cloud's own run-command service,
never in user data or metadata, so secrets never reach console output or a metadata server.
Networking is the same for all of them: private IPs when the broker and gateway share the network or
a tailnet (section 11), otherwise a public address that accepts only the gateway's signed traffic.
Environments in one VPC or private network reach each other's control runtimes directly for
environment networks; everything else uses the relay (section 19).

### AWS (EC2 + EBS)

- **Auth:** an IAM role created from a CloudFormation template Hangar generates, linked with a
  Quick-Create URL. Hangar assumes it with a unique `ExternalId`. Write actions are scoped to
  resources tagged `hangar-managed=true`. Describe, Pricing and Cost Explorer actions cannot be scoped
  by tag. The template and the docs say so plainly, and the provider returns that as a note in its
  connection-test result, so the wizard shows it like any other note. The connection test checks `AssumeRole` and
  simulates each required action. IAM Identity Center device flow is an option for interactive use,
  with a warning note, returned by the provider, that the reaper and recovery stop working when the
  session expires.
- **Compute:** `cpus`, `memory` and arch map to an instance type table (`t3`, `c7i`, `c6i`, `c7g`, …).
  `capacity: on-demand | spot | spot-with-fallback`. User data installs rootless Docker or Podman and
  the bundle. Inputs are delivered over SSM or the control channel, never in user data, so secrets
  never reach the console output or the instance metadata service.
- **Disk:** one encrypted `gp3` data volume per persistent environment (`DeleteOnTermination: false`,
  tagged `hangar-env`, `hangar-owner`, `hangar-template`) holding `$HOME` and the workspace.
  Pause levels: `suspend` (EC2 hibernate, where `probe` confirms the instance type and root volume
  allow it) and `stop` (stop the instance). Neither bills compute. A Spot interruption maps to `evicted`; recovery launches a replacement in
  the volume's AZ and reattaches it.
- **Fork and disk snapshots:** EBS snapshot, then a new volume from it.
- **Snapshot bucket:** either **use an existing bucket** (checked with a put, get and delete through
  the assumed role) or **create one for me**: `hangar-snapshots-<account>-<region>-<suffix>` with
  Block Public Access, SSE-S3 (or a KMS key), a TLS-only bucket policy, and a lifecycle rule
  matching `snapshots.retention` that leaves named snapshots alone (they use their own prefix).
- **Pricing:** `live` from the Price List API and Spot price history. Billed cost from Cost Explorer
  (section 10).

### Google Cloud (Compute Engine + Persistent Disk)

- **Auth:** Workload Identity Federation, so Hangar holds no key: the broker's identity is trusted
  by a service account in the customer's project. A service-account key is an option when federation
  isn't possible. Hangar generates a setup script (`gcloud`) and a Terraform module that create the
  service account with a custom role limited to the Hangar resources.
- **Compute:** `e2`, `n2`, `c3` and `t2a` (Arm) types by cpus, memory and arch. Spot VMs for
  `capacity: spot`.
- **Disk:** a `pd-balanced` data disk per persistent environment.
- **Pause levels:**
  - `suspend`: memory is kept; there is no CPU charge, and the saved memory is billed as storage.
    Google ends a suspension after 60 days, so the provider describes that limit as a note, and the
    broker moves the environment to `stop` before it.
  - `stop`.
- **Fork:** disk snapshot, then a new disk.
- **Snapshot bucket:** a GCS bucket with uniform access, public access prevention and a lifecycle
  rule, through the native API.
- **Pricing:** `live` from the Cloud Billing Catalog API. Billed cost from the customer's billing
  export, if they have one.

### Azure (Virtual Machines + Managed Disks)

- **Auth:** a service principal with a federated credential, so there is no secret. A client secret
  is an option. A "Deploy to Azure" template creates a resource group and a role assignment scoped
  to it. Everything Hangar makes lives in that group, which is a tighter boundary than tags.
- **Compute:** `B`, `D` and `Dp` (Arm) series by cpus, memory and arch. Spot for `capacity: spot`.
- **Disk:** a Premium SSD v2 or Standard SSD data disk per persistent environment.
- **Pause levels:**
  - `suspend` is hibernation, on sizes where `probe` confirms it.
  - `stop` always *deallocates*. A VM that is only stopped keeps billing compute, so the provider
    never leaves one in that state.
- **Fork:** disk snapshot, then a new disk.
- **Snapshot bucket:** a Blob Storage container in a new storage account, with public access off,
  TLS only and a lifecycle policy. Blob Storage is not S3-compatible, so the snapshot store gets a
  native Azure Blob adapter (see "Snapshot stores" below).
- **Pricing:** `live` from the public Retail Prices API. Billed cost from the Cost Management query
  API.

### Hetzner Cloud

Built in phase 6c (docs/hetzner.md).

- An API token, tested and encrypted. `cx`, `cpx`, `cax` and `ccx` types by cpus, memory and arch,
  across locations (fsn1, nbg1, hel1, ash, hil, sin), with what each location sells read from the API.
- A Hetzner Volume per persistent environment for `$HOME` and the workspace.
- Commands over SSH with a key per environment forced to Hangar's helpers, the host key pinned at
  create; a firewall admitting the gateway and broker alone; environments cut off from the metadata
  service. IPv4, or IPv6-only or private with a NAT server.
- Hetzner bills powered-off servers at the full rate, so the provider describes `park` as its
  default level (delete the server, keep the Volume, `billing: storage`). It also describes `stop`
  (power off, `billing: compute`) with a warning note for users who want the faster resume. The
  console needs no Hetzner-specific code to show any of this.
- Snapshots go to Hetzner Object Storage, created for you in one click, or any S3-compatible bucket.
- Pricing: `live` from `/v1/pricing`, billed by the hour up to a monthly cap, in euros converted to
  US dollars (section 10, "Currencies").

### DigitalOcean (Droplets + Volumes)

- **Auth:** a scoped API token, tested and encrypted.
- **Compute:** Basic, General Purpose and CPU-Optimized sizes by cpus and memory.
- **Disk:** a Volume per persistent environment.
- **Pause levels:** DigitalOcean bills powered-off Droplets at the full rate, so:
  - `park` is the default: destroy the Droplet, keep the Volume (`billing: storage`);
  - `stop` (power off) is offered, with a warning note.
- **Fork:** volume snapshot, then a new volume.
- **Snapshot bucket:** a Spaces bucket (S3-compatible), created in one click.
- **Pricing:** `live` from the sizes API, which returns hourly prices.

### Fly.io (Machines + Volumes)

- **Auth:** an org-scoped Fly API token. The provider creates one Fly app per owner to hold that
  owner's Machines.
- **Compute:** Machines sized by cpus, memory and CPU kind (`shared`, `performance`), in any region.
- **Disk:** a Fly Volume per persistent environment. Fly bills volumes, and a stopped Machine's root
  filesystem, in every state. The provider describes that in each level's `billing` and in notes.
- **Pause levels:**
  - `suspend`: only for Machines with 2 GB of memory or less. Fly does not guarantee a resume
    instead of a cold boot, so the provider adds a note.
  - `stop`.
- **Fork:** Fly volume fork, then a new Machine.
- **Snapshot bucket:** Tigris (S3-compatible, integrated with Fly), created in one click.
- **Networking:** the gateway reaches Machines over Fly's private network when it runs on Fly too.
  Otherwise it goes through Fly's proxy with the gateway's signed traffic only. Machines in the same
  Fly org reach each other directly for environment networks (section 19).
- **Pricing:** Fly's published rates, shipped as `bundled` and refreshed with each release, because
  there is no pricing API.

### Boat (boat.dev)

Checked against Boat's API docs and terms (effective 2026-10-12).

- **API:** a bearer API key at `https://boat.dev/api/v1`. It offers create, stop, resume, fork,
  delete, list and status; a commands endpoint (sync up to 600 s, or detached); SSH key upload; port
  hosting with a public URL; and saved snapshots.
- **Sizes:** four fixed sizes (`small`, `default` 4 vCPU / 8 GB, `large`, `xlarge`), no custom size,
  so the provider rounds up and says so in a note. Regions are EU only (Germany, Finland, France) and
  cannot be chosen, which is also a note.
- **Bootstrap:** no custom images and no user data. The provider installs the bundle with Boat's
  setup file, and runs `hangar environment boot` as a systemd service, which Boat restarts on
  resume. So the image is always Boat's Ubuntu: `devcontainer.json` `image` is unsupported (an
  `unsupported_field` error), and features and lifecycle hooks still apply.
- **Pause levels:** only `stop`. It removes the machine and keeps the disk, with no machine time
  billed. Boat says a resume within about 10 minutes often gets the same machine with memory intact,
  but this isn't guaranteed, so Hangar describes it as `survives: disk`, with a note.
- **Fork:** native. A fork of a running sandbox uses its last automatic snapshot (taken every
  minute), so the provider stops the source first or uses a saved snapshot, and reports which.
- **Pricing:** per-second rates, shipped as `bundled`. Boat also has a $20 monthly minimum and
  charges for extra saved snapshots, both stated as notes.
- **Terms.** Hangar is a client acting on the customer's own Boat account with the customer's own
  credentials. It never resells Boat compute or hands one customer's access to another. That matches
  TOS section 8 (building on top of Boat). Two practical rules follow from the terms:
  - Hangar asks for a dedicated account key with an expiry, and uses Boat OAuth instead if Boat
    offers it. The wizard shows how to create the key and when it expires, and the probe warns
    before it does.
  - The provider stays within Boat's rate limits (TOS section 6) and queues instead of retrying hard.

### Snapshot stores

The snapshot store interface gets three adapters. Only S3-compatible is built now; the GCS and
Azure Blob adapters are deferred with their clouds:

- **S3-compatible:** AWS S3, MinIO, Ceph, Hetzner Object Storage, DigitalOcean Spaces, Tigris,
  Cloudflare R2. This is the existing SigV4 client.
- **Google Cloud Storage:** native, with service-account or federated credentials.
- **Azure Blob Storage:** native, with service-principal credentials.

The store is chosen per environment: the provider's bucket if it has one and the provider's owner
owns the environment, otherwise the owner's bucket, otherwise the hosted store in cloud mode
(billing.md), otherwise the broker's `snapshots.store`. The chosen store is recorded on each snapshot
row, so a later config change does not move existing archives. A store can still stop answering
(keys revoked, a bucket deleted outside Hangar): its snapshots are then kept and marked unreachable
until the keys are fixed, or until someone forgets them, confirming that the archive may remain.
A restore streams its archive from the store; an upload and a hosted save's copy still hold one
whole archive (up to `snapshots.maxSize`) in the broker's memory each. Streaming those too (an
upload straight to its store, a copy store to store) is left for later.
Credentials for provider buckets come from the provider's own credentials, never from the broker's
keys.

## 10. Cost

- **`estimate` capability (optional):** for a resolved spec the provider returns
  `{ currency, computeHourly, spotHourly?, storageMonthly, estimatedMonthly, pricingSource, updatedAt }`.
- **Pricing sources:**
  - `live`: each cloud's pricing API where it has one (section 9). Cached daily in Postgres.
  - `bundled`: prices shipped in the release, labelled "sample prices as of <date>". Used when the
    broker detects no internet access, and for the public calculator.
  - `ratecard`: `policy.yaml` rates for on-prem Kubernetes, SSH or Docker chargeback.

  The broker picks the first that works, in the order configured, and the UI always shows which
  source it used. In an air-gapped install, public clouds are normally not configured at all, so
  there is nothing to fetch.
- **Ledger:** one row per state interval: `(envId, state, startedAt, endedAt, computeRate,
  storageRate, diskGb, source)`. Accrued cost is computed from that, which is where
  `so far $0.0014` comes from. The UI and CLI label it an estimate.
- **Billed cost (optional):** a daily sync of what the cloud actually charged for resources with Hangar's
  labels, so the console shows estimated next to billed. Sources:
  - AWS: Cost Explorer `GetCostAndUsage`, per environment by the `hangar-env` tag. Its `GetCostForecast` cannot
    filter by tag, so it would forecast the whole account: the billed forecast is the owner's billed days, plus
    each environment's ledger amounts since its own last billed day, plus the current rate from now to the
    month's end, of the environments a cloud bills;
  - Azure: the Cost Management query API;
  - GCP: the customer's billing export.

  Other providers show estimates only. Only the AWS source is built now; Azure and GCP are
  deferred with their providers.
- **Budgets:** monthly budgets per user, team or template, with warning thresholds (a webhook plus a
  console banner) and an optional hard cap that blocks new creates and starts. Running environments
  are never stopped by a cap unless policy says so.
- **UI:** live estimates in New Environment and the Template Builder, and a Costs page broken down by
  provider, user, template and zones.
- **Currencies (phase 6c):** every amount is stored and computed in US dollars: the ledger, budgets and
  reports. A source pricing in another currency (Hetzner's euros) is converted when its prices are read,
  keeping the original amounts, currency and rate beside them (`Estimate.original`). Rates are the
  ECB's daily reference rates, fetched at most once a day through the outbound guard and kept a week
  while it cannot be reached, or rates the operator sets for an air gap (broker.yaml
  `cost.exchangeRates`). A person, and an org for its amounts, chooses a display currency (any ISO
  4217 code); the console and CLI convert to it only to show amounts, marked `≈` (`GET /v1/currency`,
  `PUT /v1/me/currency`, `PUT /v1/orgs/{slug}/currency`). A policy in another currency than dollars
  converts nothing, as before.

## 11. Deployment modes and background work

- `HANGAR_MODE=self-hosted` (default) or `cloud`. Section 14 covers what differs; the rest is in
  billing.md.
- **Background loops** (reaper, recovery, OAuth refresh, webhook delivery, pricing refresh, billing
  sync) become plain functions, each run under a Postgres advisory lock:
  - `background.mode: in-process` (default): timers in the broker process, as today.
  - `background.mode: external`: `POST /internal/tick/<job>` (GET too, as Vercel Cron calls),
    authenticated with `CRON_SECRET`, called by Vercel Cron or any scheduler. Recovery's 15 s cadence
    becomes "at most every N seconds per tick", and a tick processes a bounded batch.
  - Built in phase 4 for `reap`, `recover`, `forge-refresh`, `offboarding` and `retention`. The lock is a
    claim row taken with the database's clock rather than an advisory lock, which is tied to one
    connection (PGlite has one). Webhook delivery, pricing refresh and billing sync join when they exist.
    The end-to-end suite runs with two brokers behind one URL and with external ticks
    (`HANGAR_E2E_BROKERS=2`, `HANGAR_E2E_BACKGROUND=external`).
- **Gateway on Vercel:** WebSockets are supported on Vercel Functions, with each connection ending at
  the function's max duration. That is acceptable because:
  - the gateway already gives clean reconnect signals (`X-Hangar-Gateway`);
  - the control runtime's shell sessions resume with replay (section 3);
  - gateway JWTs (15 min) are refreshed on reconnect.

  Raw SSH is never needed, because `hangar ssh` tunnels over the WebSocket. Proxy bandwidth is metered per owner for guardrails,
  because on the hosted service it is the main cost.
- **What the gateway carries.** The broker API (create, list, pause) never goes through it. The
  gateway carries every connection between a client and the inside of an environment:
  - T3 Code's WebSocket, which carries chat, diffs, the files you attach, and its terminal;
  - `code-server`;
  - `hangar shell`, `run`, `ssh` and `port forward`;
  - preview URLs.

  So whoever runs the gateway sees that traffic (inside TLS) and pays for the bandwidth.
- **Bring your own gateway.** The gateway is stateless: it only verifies the broker's JWTs against its
  JWKS and proxies. So a user or org can run their own: `hangar gateway start --broker
  https://hangar.example`, one container, anywhere that can reach their environments. Register it with
  `POST /v1/gateways` (`{ url, hostSuffix }`) and attach it to providers. `connect` then returns URLs
  on that gateway.

  This gives three things:
  - their traffic never touches the hosted service;
  - it costs us no bandwidth;
  - environments can stay fully private. A gateway inside a VPC or on a tailnet reaches private IPs
    that the hosted gateway cannot.

  The broker checks a registered gateway with a signed round trip before using it. If it stops
  answering, `connect` fails with `upstream-unavailable` rather than silently falling back to the
  hosted gateway.
- **Private infrastructure: recommend Tailscale, build nothing.** A broker or gateway that must reach a
  private cluster API or VPC joins the customer's tailnet (or any VPN they already run). The docs
  carry a Tailscale guide for:
  - a self-hosted broker on the tailnet;
  - a customer gateway on the tailnet;
  - a private Kubernetes API exposed to the hosted broker through Tailscale.

  The hosted broker on Vercel cannot join a tailnet itself. Those customers either expose the
  cluster API with authentication, or run their own broker.
- **Secrets at rest (cloud mode).** Each owner (user or org) gets its own data key, and every data
  key is wrapped by a key that never leaves a cloud KMS. So:
  - a stolen database dump plus the app's config decrypts nothing without live, logged and
    revocable KMS access;
  - deleting an owner's data key makes their secrets unrecoverable, even in backups;
  - keys rotate per owner.

  Unwrapped data keys are cached in memory for at most 5 minutes. Self-hosted keeps the single file
  key, which can optionally be backed by Vault or a KMS.
- Any broker state kept in process memory (login rate limits, caches that must agree across
  instances) moves to Postgres.

## 12. SDKs and webhooks

- **OpenAPI 3.1** (`docs/api/openapi.json`) is generated from the broker's route table (`API_ROUTES`) and
  the `@hangar/protocol` Zod schemas: no path is written by hand. Each route's auth (bearer token with its
  scope, console session plus CSRF header, gateway or cron secret, environment credential, or none) comes
  from the same code that enforces it. The broker serves the document at `GET /v1/openapi.json`, without
  credentials. `bun run generate` writes it and the generated SDK code; `bun run check` fails when any of
  them drifts (`bun run generate:check` alone).
- **`@hangar/sdk` (TypeScript, `packages/sdk`):** `new Hangar({ url, token })`, with `environments`
  (`create`, `list`, `get`, `run`, `runStream`, `waitFor`, `pause`, `resume`, `fork`, `snapshot`, `restore`,
  `share`, `preview`, `ports`, ...), `zones`, `webhooks`, `templates` and `providers`, a typed `call(operation,
  args)` for every other route, `HangarError` (status, code, retryable, path, request id), and
  `verifyWebhook`. The types and the operation table are generated from the document; the layer on top is
  hand-written. `env.shell()`, `env.forward(port)`, `env.move()` and `hangar.networks` are not built (they
  need the control channel's WebSocket and phase 4b).
- **`hangar-sdk` (Python, `sdks/python`):** `Hangar` and `AsyncHangar`, the same layer, standard library
  only (`urllib`; the async client runs it in a thread), with `TypedDict`s generated from the document.
  No `httpx` or `pydantic`: one less thing to pin in CI images and air gaps.
- **Webhooks:** per user (personal) or per org (its admins manage it, and it gets the org's events). Each
  one has a URL, an event filter, and a secret (`whsec_...`, shown when it is made or rotated, never
  again). Deliveries are signed `X-Hangar-Signature: t=<ts>,v1=<hmac-sha256(secret, ts.body)>` and carry
  `X-Hangar-Event`, `X-Hangar-Delivery` and `X-Hangar-Webhook`. A delivery that does not get a 2xx is
  retried with exponential backoff (30 s doubling to 6 h, 14 attempts, a little over a day); a test
  delivery (`webhook.test`) is sent once. Each attempt is logged (kept 30 days), and a failed or waiting
  delivery can be sent again by hand. Deliveries go only to public addresses, checked after DNS and
  dialled at the address checked, unless broker.yaml allows a range (`webhooks.allowPrivate`). Events:
  `env.ready`, `env.paused` (with the level), `env.resumed`, `env.archived`, `env.failed`, `env.deleted`,
  `env.snapshot`, `env.forked`, `env.moved`, `network.path_changed`, `zone.requested`, `zone.approved`,
  `zone.released`, `budget.warning`, `budget.exceeded`, `storage.warning`. Payloads never contain
  secrets. `examples/webhooks` has receivers in TypeScript, Python and Go that check the signature and
  say to drop a repeated event id. After a rotation the old secret signs too (a second `v1=`) for
  `webhooks.rotationOverlapHours` (24 h). A webhook whose last 3 events (`webhooks.disableAfterFailedEvents`)
  failed every attempt is paused, saying why on the console's Webhooks page; so is an org's whose maker
  left the org or is no longer an admin. At most 25 per owner (`webhooks.maxPerOwner`), one per URL.
- **Managed from** `hangar webhook` (section 2), the console's Webhooks page, the SDKs and
  `hangar_webhook` (section 18).

## 13. Observability (`packages/telemetry`)

- **Logs:** structured JSON, one logger shared by the broker, gateway, providers and bundle. Context
  comes from `AsyncLocalStorage` (`service`, `version`, `trace_id`, `span_id`, `request_id`,
  `env_id`, `user_id`, `org_id`, `provider`, `zone_id`). A central redactor removes bearer tokens,
  `hgv_`, `hgs_` and `hgr_` tokens, cloud, payment-provider and OAuth keys, and any `secrets` map. Tests feed
  known secrets through every log, trace and error path and assert that none come out.
- **Traces:** OpenTelemetry spans from HTTP through the resolver, policy, Postgres, provider calls,
  bootstrap steps, gateway upgrades, runs, snapshots, zones, webhooks and billing. W3C `traceparent`
  is passed to CLI providers through an env var and to `hangar environment boot` through inputs. Tracing does
  nothing when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset.
- **Metrics:** Prometheus `GET /metrics` and an optional OTLP push. Request and gateway latency by
  route and error code, active WebSockets, bytes proxied, environments by state and provider,
  create-to-ready time (warm or cold), bootstrap step time, recovery attempts by `problem.code`,
  reaper actions, Spot interruptions, run duration and exit codes, snapshot bytes and time, active
  zones, approval wait, estimated burn, budget use, webhook and payment-provider delivery results.
- **Health:** `/healthz`, plus `/readyz` checking Postgres, the encryption key and the snapshot store.
- **No personal data.** Logs, span attributes, metrics and everything exported carry no personal
  data. One central function, next to the secret redactor, decides what may leave:
  - never sent: email addresses, display names, usernames and LDAP DNs, OIDC subjects, raw IP
    addresses and User-Agent strings, repository URLs, git authors, environment and template names
    (users choose them), home directories in paths (`/home/<user>` becomes `/home/~`), and the
    arguments, environment and output of commands users run;
  - `user_id` and `org_id` are keyed hashes (HMAC-SHA256 with a deployment telemetry key, 16 hex
    characters), so one user's requests can be followed without knowing who they are;
  - IP addresses are hashed the same way with a key that rotates daily, so an address cannot be
    tracked from one day to the next;
  - metric labels hold only bounded values (provider kind, route template, status, error code,
    state), never ids or names;
  - HTTP paths are logged as route templates (`/v1/environments/{id}`), because names appear in raw
    paths;
  - error messages that echo user input are scrubbed on the way out.

  A personal-data leak test runs next to the secret-leak test: a known email, name, username, IPv4
  and IPv6 address, repository URL, environment name and home path go through every log, span,
  metric and error path, and none may come out.
- **Audit:** an optional sink (JSONL file, HTTP, OTLP logs). The audit log is not telemetry: it is
  the operator's record of who did what, so it holds real user ids, but never secrets. It is written
  only when the operator configures it, and follows the retention the owner chooses (section 17).
- `deploy/observability/`: Grafana dashboards and Prometheus alert rules.

## 14. Air gap and connected mode

| Concern | Connected | Air-gapped |
| --- | --- | --- |
| Pricing | `live`, then `bundled` | `ratecard` or `bundled`, labelled |
| Sign-in | Google, password, any OIDC | LDAP, internal OIDC (ADFS, Keycloak), password |
| Billing | `cloud` mode only: free beta by default, or a payment provider (Paddle) when configured | never loaded |
| Telemetry | to whatever OTLP endpoint is configured, with no personal data | internal collector or off; nothing phones home |
| Docs | `/docs`, bundled | the same static build, served by the broker |

An offline test suite runs the broker in `self-hosted` mode with outbound network blocked. It asserts
that no request leaves the host, every entitlement check allows, and `/docs` serves.

## 15. Public site and docs

- `/` in `cloud` mode: the landing page. It has a three-step terminal demo (`new`, then
  `run`/`port preview`/`fork`, then `resume` with the accrued-cost line) and a cost calculator using
  `bundled` prices. Pricing follows billing.md, including the note that self-hosting unlocks
  everything. The design is Hangar's own, matching the console. No external CDNs.
- `/docs` in both modes: a static build shipped with the broker. It covers getting started, the CLI
  reference, the API reference rendered from the OpenAPI spec (curl, TS and Python tabs), SDKs,
  webhooks, CI recipes, provider guides, air gap, zone plugins and operations. Client-side search
  (Cmd/Ctrl-K), a table of contents, and copy buttons. CI checks links and OpenAPI drift.
- In `self-hosted` mode, `/` stays the sign-in page.

## 16. One binary

Everything a person, script or container runs is the one `hangar` binary. The command tree is in
section 2.

**Runtime: Bun, everywhere.** The broker, gateway, providers, CLI, environment bundle and tests all
run on Bun. Packages are installed with `bun install` (workspaces), tests run with `bun test`, and
the repository's check is `bun run check`. Shipped binaries are built with `bun build --compile`
for linux x64 and arm64, macOS x64 and arm64, and Windows x64, from one machine. The environment
bundle ships that compiled binary instead of a Node runtime plus scripts.

- No native add-ons unless there is no portable way. Interactive shells (section 3) use Bun's own
  terminal support where it is enough, and a small static helper only if it is not; the move to
  Bun decides which, with a test.
- Code prefers Web APIs (fetch, streams, Web Crypto) and the parts of `node:` modules that Bun
  implements fully.
- The privacy filtering in section 13 depends on request scope (`AsyncLocalStorage`) carrying
  through every await, timer and stream. The leak test and its mutation checks must pass on Bun
  before anything else moves.
- The hosted broker runs on Vercel's Bun runtime. If a Vercel feature the broker needs (WebSockets,
  cron) is missing there, the gap is recorded and the broker keeps a path that works, without
  forking the code.

| Today | Becomes |
| --- | --- |
| `hangar-broker` | `hangar server start` |
| (the gateway inside the broker) | `hangar gateway start`, or inside `hangar server start` as today |
| `hangar-provider-docker`, `-kubernetes`, `-ssh`, `-devpod` | built into `hangar server`; `hangar provider serve <kind>` runs one as a standalone CLI or HTTP provider |
| `hangar-zone` | `hangar zone` |
| `hangar-pkg` | `hangar package` (its MCP server: `hangar package mcp`) |
| `hangar-init` (the container entrypoint) | `hangar environment boot`, hidden from help. `hangar init` is the project setup command people expect |
| `hangar mirror`, `hangar import` | `hangar airgap mirror`, `hangar airgap import` |
| `hangar create`, `delete`, `start`, `connect`, `events` | `new`, `delete`, `resume`, `open`, and `status` (which now shows events) |
| `--provider` direct mode | removed; `hangar server start --local` replaces it |

- The environment bundle ships a slim build of the same binary: the same tree without `server`,
  `gateway`, `provider` and `airgap`.
- Third-party providers stay whatever executable speaks the provider protocol; that is the point of
  the protocol.
- `hangar server start --local` runs a broker and gateway on localhost with the Docker provider and
  an embedded Postgres. That is the 2-minute quickstart, and every feature is present.

## 17. Sharing, orgs, tokens and retention

**Sharing is by user, with three roles.** Owners share an environment with specific users:

| Role | Can |
| --- | --- |
| `viewer` | see status, logs, cost and its exposed ports (no previews, no runtime) |
| `user` | everything a viewer can, plus open its private previews, `shell`, `run`, `ssh`, `port forward`, exposing and closing ports privately, and connect to its runtimes (T3 Code, code-server) |
| `admin` | everything a user can, plus pause, resume, fork, snapshots, port share links (opening a port to links, making and revoking them), re-sharing (up to `user`), delete |

**Ports and roles (decided when ports landed, changed in phase 4 review).** A private preview,
`:connect {runtime: "p<port>"}`, gives a token whose scope is `port`, which the control runtime lets open
a tcp channel to that one exposed port and nothing else, and the gateway speaks only HTTP over it. It
needs the user role, like connecting to a runtime, and an API token needs `envs:run` for it, like every
`:connect` (a read-only token gets 403 by design). It was the viewer's at first, as no shell and no
channel of the viewer's choosing; but what a port serves is the environment's to decide, and it can be
a shell (code-server, a dev server's console, an app that runs what it is sent) running as its Linux
user. So a viewer sees the exposed ports and opens none. A viewer may not expose, close or forward a port either:
`hangar port forward` is a tcp channel into the environment through the control runtime (`:connect
{runtime: "control"}`, the user role). Share links put a preview in front of anyone holding one, so
making a port `link`-visible, and making or revoking its links, are the admin role's, and a scoped API
token needs `admin` for the links routes (exposing and closing need `envs:run`).

- Shared environments are addressed as `owner/name` (section 1).
- Granting `user` or `admin` lets that person run commands as the environment's Linux user, so
  they can read the owner's secrets on its disk, and read, write into and kill the owner's shells
  (one uid: a shell's session id keeps only reattaching to its own user). The share API returns that as
  a warning note, and clients show it verbatim when sharing.
- **Decided in phase 4: no share leaves out the control runtime and keeps the account.** A share
  that allowed the runtimes (T3 Code, code-server) but not shell, run, ssh or port would still share
  the account: code-server's terminal is a shell, T3 Code and the agents run commands, and all of them
  run as the environment's Linux user, the same uid as the control runtime (the end-to-end suite checks
  code-server's uid). Separating them would need a second Linux user per person and per runtime, which
  no provider's contract offers today. So `viewer` is the share that keeps the account: status,
  events, logs, cost and the list of its ports, no preview, no runtime and no control channel. `user` and `admin` say what they
  give away in the share's notes, every time.
- Inside the environment, the forge credential agent serves each person's *own* forge token to the
  shells they open. The control runtime tags each shell and command with the gateway's verified user. So
  bob's `git push` is bob's, even in alice's environment.
- Policy can forbid sharing, cap the role, or limit it to members of the same org.
- In cloud mode, sharing is a Team feature: both people must be members of the same paying org.
  Personal accounts cannot share. Self-hosted has no such limit.

**Orgs are optional.** A person never needs one: they own environments, templates and providers
themselves, and share with other users directly. An org is a group of users that adds:

- sharing with the whole org at a role;
- shared templates and providers;
- org policy, budgets and cost views;
- in cloud mode, one bill (billing.md).

Ownership stays with a user or an org, so sharing and resolution work the same in both modes.
Self-hosted needs no orgs at all; an operator can create them for teams.

**Member leaves an org.** Their org-owned environments are paused at once. They are archived after
`orgs.offboarding.archiveAfter` (default 7 days) and deleted after `deleteAfter` (default 30 days).
An org admin can take over or delete any of them earlier. Environments the person owns personally
stay theirs.

**Scoped tokens.** API tokens carry:

- scopes (`envs:read`, `envs:create`, `envs:run`, `envs:pause`, `envs:delete`, `snapshots:write`,
  `zones:request`, `webhooks:manage`, `admin`);
- optional limits: a template, a provider, or a name prefix such as `ci-*`;
- a required expiry (maximum set by policy).

The token shows its scopes when listed, and every audit entry records which token acted. A CI token
for `hangar run --temporary` is `envs:create,envs:run,envs:delete` limited to one template. An
`envs:create` token can fork (with the `snapshots` role on the source), and the fresh light snapshot a fork
takes of a running source needs no `snapshots:write`. Roles and scopes are checked when a fork starts,
not during it.

**Retention is the user's choice.** Users, and orgs for what they own, choose how long deleted
environments' snapshots, the cost ledger and the audit log are kept. Self-hosted operators can set a
floor and a ceiling in policy. The cloud service applies no retention of its own, beyond deleting
everything 30 days after an account is closed.

**Cross-provider resume.** A light snapshot holds the workspace (git state, including uncommitted
work) and the paths runtimes declare: agent histories, `CLAUDE.md` and agent config, T3 Code's thread
database. None of that depends on the provider, so a snapshot taken on Docker resumes on AWS. Build
output in those paths (`node_modules`, virtualenvs) is excluded, and `postCreateCommand` rebuilds
it. `hangar move` and `fork --provider` build on this (section 19). When source and target differ in architecture, the broker returns a note saying anything in
`$HOME` compiled for the old one may need rebuilding.

## 18. Infrastructure as code

Platform teams set up Hangar and its backends the same way they set up everything else. Terraform is
the main path. Helm and each cloud's native template are offered where people expect them.

### Setting up a backend

Each provider publishes what it needs from the backend as data: verbs and resources for Kubernetes,
IAM actions for AWS, roles for GCP and Azure. That same list drives three things:

- the provider's `probe` (section 6), which checks the permissions against a live account;
- the generated setup artifacts below;
- the provider's docs page.

A CI check regenerates the artifacts from the list and fails on any difference, so a setup file can
never grant less (or more) than the provider uses.

| Backend | Terraform module | Also |
| --- | --- | --- |
| Kubernetes, OpenShift | `hangar-kubernetes`: namespace, service account, Role and RoleBinding from `access.ts`, plus optional ClusterRole for dynamic zone namespaces, optional `VolumeSnapshotClass`, optional NetworkPolicy for the broker and gateway | Helm chart `hangar-kubernetes` with the same values; plain YAML via `helm template` |
| AWS | `hangar-aws`: the IAM role with `ExternalId`, optional snapshot bucket, optional VPC and security group | CloudFormation template and Quick-Create link (section 9) |
| GCP (deferred) | `hangar-gcp`: service account, custom role, Workload Identity Federation binding, optional GCS bucket | `gcloud` setup script |
| Azure (deferred) | `hangar-azure`: resource group, service principal with federated credential, role assignment, optional storage account | "Deploy to Azure" template |
| Hetzner | none needed beyond a token in a project of Hangar's own; the bucket is made on the connection test when asked | |
| DigitalOcean, Fly.io, Boat (deferred) | none needed beyond a token; modules for the optional bucket where the cloud has one | |

Every module outputs exactly what the matching `hangar_provider` resource needs, so the two chain
together in one plan.

### Configuring Hangar: the `hangar/hangar` Terraform provider

A thin client over the REST API. It is generated from the same OpenAPI spec as the SDKs (section 12)
and published to the Terraform Registry. For air gaps, `hangar airgap mirror` includes it as a
filesystem mirror.

Resources:

- `hangar_provider` (credentials from variables, marked sensitive, never in plan output);
- `hangar_template`;
- `hangar_policy` (the operator `policy.yaml`, in self-hosted mode);
- `hangar_storage_volume`;
- `hangar_zone_rule`;
- `hangar_webhook`;
- `hangar_budget`;
- `hangar_org`, `hangar_org_member`;
- `hangar_share`;
- `hangar_token` (scoped, with expiry; the secret is output once);
- `hangar_gateway` (section 11);
- `hangar_network` and `hangar_network_member` (section 19), so a network's membership is declared next to the providers it spans.

Data sources: `hangar_provider_probe`, so a plan can fail when a needed capability is missing;
`hangar_template`; `hangar_user`.

Built in phase 5 (`sdks/terraform`, terraform-plugin-framework, its client generated from the OpenAPI
document): `hangar_template`, `hangar_provider`, `hangar_token`, `hangar_share`, `hangar_org`,
`hangar_org_member`, `hangar_webhook` and `hangar_gateway`, and the data sources `hangar_environment`,
`hangar_template`, `hangar_user` and `hangar_provider_probe`. Not built, each waiting for what it manages:
`hangar_policy` (policy is a file the operator deploys; there is no policy API), `hangar_storage_volume`
(no volume API), `hangar_zone_rule` (zone rules live in policy), `hangar_budget` (phase 7),
`hangar_network` and `hangar_network_member` (phase 4b). Tokens and gateways cannot be changed, so any
change makes a new one; secrets (a token, a webhook's secret, a gateway token) are in the state when
Terraform makes them and null after an import. A provider's credentials are never read back, so a
credential changed outside Terraform is not seen as drift. An org deleted outside Terraform cannot be
made again under the same slug (slugs are not reused), so the plan shows it and the apply is refused.

- Every resource supports `terraform import`: by name (template, provider), slug (org), id (token,
  webhook, gateway), or `<org>/<user>` and `<environment>/<with>` (org member, share).
- Every resource is read back from the API on refresh, so changes made in the console show up as
  drift.
- In cloud mode, resources respect entitlements. A `hangar_zone_rule` on a Personal account fails at
  plan time with the same `plan_required` message the CLI shows.

**Environments are not Terraform resources.** They change state all day (pause, resume, fork) and are
often short-lived, so Terraform would report constant drift. Long-lived shared environments are
modelled as templates plus `hangar new` in automation. The provider has a read-only
`hangar_environment` data source for referencing an existing one.

**Hangar never runs Terraform itself.** Providers call cloud and Kubernetes APIs directly. Running
Terraform per environment would mean state files to store and lock, slower create and pause, and a
Terraform binary in the broker and in air-gapped installs.

### An example

```hcl
module "cluster" {
  source    = "hangar/kubernetes/hangar"
  namespace = "hangar-envs"
  zones     = { dynamic = true }
}

resource "hangar_provider" "prod_k8s" {
  name       = "prod-k8s"
  kind       = "kubernetes"
  cluster    = module.cluster.connection   # API URL, CA, service-account token
  warm_pools = { default = 2 }
}

data "hangar_provider_probe" "prod_k8s" {
  provider_id = hangar_provider.prod_k8s.id
  require     = ["fork.volume-clone", "pause.stop"]
}
```

As built, `hangar_provider` takes the connection as attributes (`api_server`, `namespace`,
`ca_certificate`, and one of `token`, `kubeconfig` or `client_certificate` with `client_key`) until the
module exists (phase 6a), and warm pools are not settable. `hangar_provider_probe` takes `provider_name`
and answers `available` (a set) and `unavailable` (each with its reason); a plan that needs a
capability checks it with a `precondition`:

```hcl
data "hangar_provider_probe" "lab" {
  provider_name = hangar_provider.lab.name
}

resource "hangar_template" "ci" {
  name   = "ci"
  source = file("ci.devcontainer.json")
  lifecycle {
    precondition {
      condition     = contains(data.hangar_provider_probe.lab.available, "fork.volume-clone")
      error_message = lookup(data.hangar_provider_probe.lab.unavailable, "fork.volume-clone", "the probe did not report fork.volume-clone")
    }
  }
}
```

## 19. Uniformity

An environment is the same thing on every provider. The same template gives the same size, user,
paths, variables, commands and network names on Docker, Kubernetes, AWS or Boat. Uniformity is what
lets environments on different clouds talk to each other, lets work move between clouds, and lets a
script written against one provider run against all of them.

The rule: **a provider may do less, but never differently.** Where a provider cannot do something,
it says so as data (capabilities, `probe` results, `unsupported` errors and notes, sections 5 and 6),
before anything is created. It never quietly gives a smaller machine, another path or another user.
Neither clients nor the code running inside an environment ever check which provider they are on.

### The environment contract

Every provider gives every environment the items below. Conformance checks each one, so a provider
that breaks one fails conformance (section 9).

| Item | Contract |
| --- | --- |
| Size | `cpus`, `memory`, `disk`, `arch` (`amd64` or `arm64`) and `capacity` (`on-demand`, `spot` or `spot-with-fallback`) mean the same everywhere. A provider picks the smallest size that meets every value. When it rounds up, it returns the real size and a note. It never gives less. |
| Region | A portable region: `eu`, `us`, `asia`, or a country such as `eu-de` or `us-east`. Each provider maps it to its own locations and returns the one it picked. A provider's own location name is accepted too, but makes the template work only there, and `hangar spec` says so. |
| Image | The devcontainer image, features and lifecycle hooks run as written. A provider that cannot run them (Boat cannot run a custom image) fails at `hangar spec` and in the New Environment form, with `unsupported_field`, not halfway through a create. |
| User | `remoteUser`, uid 1000 unless the image says otherwise, home `/home/<user>`. Never root unless the template asks and policy allows. |
| Paths | The workspace is `/workspaces/<repo>` (or `/workspace`); `$HOME` persists. The same paths survive pause, fork and move. |
| Variables | `HANGAR_ENV_ID`, `HANGAR_ENV_NAME`, `HANGAR_OWNER`, `HANGAR_URL`, `HANGAR_REGION`, `HANGAR_NETWORKS`, and `TZ=UTC` unless the template sets it. No variable names the provider. |
| Egress | Outbound traffic follows the policy's network profile. When a proxy is in use, `HTTPS_PROXY`, `NO_PROXY` and the CA bundle are set the same way on every provider. |
| Runtimes | The control runtime and the template's runtimes listen on the same ports and get the same URLs. |
| Lifecycle | The same states, the same pause enums (section 5), the same error codes, the same webhook events. |
| Labels | `hangar-managed`, `hangar-env`, `hangar-owner`, `hangar-template`, in each cloud's own syntax. |

`hangar spec --provider <name>` checks a template against a provider before anything is created, and
lists every item the provider cannot meet. `hangar spec --portable` checks it against every provider
you can use, and prints a table of where it runs and why not elsewhere.

### Environment networks

Environments can reach each other across providers and clouds: an API on Hetzner talks to its
database on AWS, a test runner on Kubernetes calls a service on Fly.io.

- **A network** is a named group of environments owned by a user or an org:
  `hangar network create staging`, `hangar network add staging api`. An environment can be in more
  than one. Adding one needs the `admin` role on it (section 17). In cloud mode, org networks are a
  Team feature, and personal networks are free.
- **Nothing is reachable by default.** A member publishes a port to its networks with
  `hangar network expose api 8080`. Only published ports are reachable, and only by members.
- **Names.** Each member is `<env-name>.<network>.hangar` inside the others. Each peer gets its own
  loopback address (`127.77.x.y`), so ports keep their real numbers: `psql -h db.staging.hangar` works
  unchanged. Binding a loopback address needs no root. Writing the names to `/etc/hosts` does, so when
  bootstrap is not root (OpenShift restricted), the names are in `HANGAR_PEERS` and
  `hangar network hosts` instead. The environment's status says which applies, as data.
- **Transport.** The control runtimes connect to each other with the `tcp` channel (section 3). The
  broker picks the path for each pair, best first:
  - `direct`: both ends share a private network (the same cluster, VPC, Fly org or tailnet). The
    provider describes which scopes it can reach directly in `capabilities.network.direct`, and
    `probe` checks it. The Kubernetes provider adds the NetworkPolicy rule for the control port;
    Docker puts the containers on one network.
  - `relay`: through the gateway. It works on every provider, because it uses the same path as
    `hangar shell`.

  Traffic is encrypted end to end between the two control runtimes (Noise, with keys registered with
  the broker), so neither the gateway nor the private network sees the bytes.
- **Connections survive relay reconnects.** An application's TCP connection ends at its own control
  runtime. The stream between the control runtimes has sequence numbers and a buffer, like shell
  replay, so when a relay WebSocket ends (Vercel's function limit, a gateway restart), the runtimes
  reconnect and the application's connection stays open.
- **Cost and limits.** Relayed bytes count toward the owner's proxy quota (billing.md). The network's
  status shows each pair's path, its latency and whether it is relayed, so users can see why a call
  is slow and fix it with a shared network or their own gateway (section 11).
- **Policy** can turn networks off, limit them to one org, or forbid networks that cross zones or
  providers.

### Workload identity

Every environment gets a short-lived identity token that clouds accept directly, so code on any
provider can call any cloud without a stored key.

- The broker is an OIDC issuer (`/.well-known/openid-configuration` and a JWKS, with its own key,
  not the gateway's). The control runtime keeps a fresh token at `$HANGAR_HOME/identity/token`
  (15 minutes, refreshed at 10), and `hangar identity token --audience <aud>` prints one for any
  audience.
- Claims: `sub` = `env:<owner>/<envId>` (the envId moves with the environment, stays through a rename and is never reused, so a new environment with a deleted one's name is another subject), plus `env_id`, `env_name` (its name now), `owner`, `org`, `template` and `networks`.
  There is no provider claim, so a trust policy written for an environment keeps working when the
  environment moves.
- It works with AWS `AssumeRoleWithWebIdentity`, GCP Workload Identity Federation, Azure federated
  credentials, Vault's JWT auth and Kubernetes service account issuers. `/docs` shows a trust policy
  for each.
- A cloud must be able to fetch the JWKS. Behind a firewall, the broker can publish its JWKS to a
  bucket, or use Vault, and says so in a note when neither is set up.

### Moving between providers

`hangar move <env> --provider gcp [--region eu]` moves an environment: a light snapshot, a resume on
the target, then the old compute and disk are deleted once the target is ready. The envId, name,
shares, ports, network memberships and identity `sub` stay, so links, peers and trust policies keep
working. If the target fails, the source is untouched and resumes as before. `hangar fork <env> <new>
--provider aws` does the same into a new environment and keeps the source.

Light snapshots carry the workspace and the runtime paths only (cross-provider resume, section 17),
so the result says what was not carried over, such as build output that `postCreateCommand` rebuilds.

### Conformance across providers

The conformance suite grows a cross-provider part that runs every pair of providers it is given:

- each item of the environment contract, from inside the environment;
- `move` and cross-provider `fork`, comparing the workspace before and after;
- a network with one member on each provider: names resolve, published ports answer, unpublished
  ports do not, and a relay reconnect leaves an open connection working;
- a workload identity token, verified against the fake clouds' federation endpoints.

`bun run check` runs it on `memory`, `docker` and `ssh`. Each cloud provider's opt-in e2e runs it paired
with `docker`.

What each pair checks today (phase 4b). The provider-pair suite cannot carry a workspace, reach a port or mint a
token: the broker and the bundle do those, so `test/networks.e2e.test.ts` checks them with real ones.

| Pair | Checked | Not checked yet |
| --- | --- | --- |
| memory × memory | labels; inside (the memory provider's own view: user, workspace, CPUs, memory, variables); move and back | anything a machine does: it has none |
| docker × docker, real bundle (`packages/bundle/src/contract.test.ts`) | labels; inside by `exec`: user, workspace, CPU and memory limits (cgroup v1 or v2), the contract's and the spec's variables, the same on both and after the move | |
| docker × docker, networks e2e | names; direct on a shared bridge and relayed otherwise; published ports answer, unpublished ones are refused (direct and relayed); a relayed connection across a gateway restart; identity token claims and a role assumed on the fake AWS; a move that carries what was written up to its pause | |
| docker × kubernetes (k3s) | names (`/etc/hosts`, and `HANGAR_PEERS` in a restricted pod); relayed both ways; a move from docker to kubernetes keeping envId, shares, network ports and files; then direct inside the cluster | unpublished ports refused, a relay reconnect, the identity token from a pod, and the inside checks paired (the single-provider contract suite covers user and variables on a real cluster) |
| docker × memory, ssh × memory | labels; move and back at the provider level | inside checks (not wired for these runs); ssh takes no moved environment (`adoptsEnvId: false`) and names no private network, so its members always relay and it is not in the networks e2e |
| any pair, fork | a cross-provider fork runs the move's light path into a new environment | comparing the workspace before and after a cross-provider fork end to end (the move's file checks cover the same path) |

## Phases

Each phase ends with the repository's check (`bun run check` after phase B) green, conformance passing for every provider, and
`docs/architecture.md` updated. Each phase is a separate piece of work, and its prompt is the phase
row plus [build-guide.md](build-guide.md), which every phase follows (UI and UX iteration,
protections against AI slop, verification).

| Phase | Scope | Done when |
| --- | --- | --- |
| 0 | Merge both branches into `master` | one history, all tests green |
| 1 | Telemetry: logs, redaction, traces, metrics, `/readyz`, no personal data | a secret-leak test and a personal-data leak test cover every path; a trace runs from the API through to a bootstrap step |
| B | Move to Bun: runtime, `bun install` workspaces, `bun test`, `bun build --compile` for the CLI and the bundle, the build guide's commands | `bun run check` green with Docker, the leak test and its mutation checks green on Bun, k3s conformance green with the compiled bundle |
| 2 | Names, pause levels (`stop` and `archive` on existing providers, `lifecycle.pause`), the control runtime (run, shell and tcp channels), the single `hangar` binary and the section 2 command set, `hangar ssh`, ports and previews, runtimes made opt-in, the environment contract (section 19) and its conformance checks | `hangar new`, `run`, `shell`, `ssh` and `port` work on docker, ssh and kubernetes restricted, as non-root |
| 3 | Light named snapshots and fork; `snapshots`/`fork` capabilities; the `probe` verb and stored results per scope; the `unsupported` safety net; Kubernetes VolumeSnapshot and PVC clone | probe on a cluster without VolumeSnapshot reports it unavailable with a reason, and fork picks light without a failed attempt; revoking RBAC after a probe still forks via fallback and triggers a re-probe |
| 4 | Auth providers (OIDC, password, LDAP), sharing roles, scoped tokens, optional orgs, retention settings, state moved from memory to Postgres, deployment modes, external ticks, bring-your-own gateway | two broker instances behind one URL pass the e2e suite; the same suite passes with external ticks |
| 4b | Environment networks, workload identity, `move` and cross-provider fork, the cross-provider conformance suite (section 19) | an environment on docker and one on kubernetes in one network reach each other by name, directly and through the relay, and an open connection survives a gateway restart; `move` from docker to kubernetes keeps the envId, shares and network; an identity token assumes a role on the fake AWS |
| 5 | OpenAPI generation, TS and Python SDKs, the `hangar/hangar` Terraform provider (the resources whose APIs exist, section 18), webhooks (API, `hangar webhook`, the console's Webhooks page) | SDK e2e tests against the docker provider; the Terraform provider's acceptance tests create, import and drift-check every resource; signature verification examples tested |
| 6a | Generalized user providers (schema-driven wizard), the permission lists as data, the generated Kubernetes Terraform module and Helm chart, snapshot store routing (the S3-compatible adapter only), hosted store and storage usage | the wizard adds a provider kind with no console change; the module and chart applied to k3s give exactly the access the probe requires, and CI fails on drift; the Storage page lists and sorts real snapshots |
| 6b | `aws` in full: EC2 + EBS, every verb and pause level, snapshots and fork, spot with fallback, placement, the probe, live pricing, the IAM permission list, its Terraform module and CloudFormation template | conformance green on the fake, including the cross-provider part paired with docker; opt-in real e2e passes when credentials are given; the module and CloudFormation template are generated from the same list. Built (docs/aws.md); what the build machine could not run is under Known follow-ups |
| 6c | `hetzner` in full: servers and Volumes over SSH, park and stop, IPv4, IPv6-only and private addresses with a NAT server, light snapshots and fork to Object Storage, the probe, live pricing; amounts kept in US dollars with ECB or operator rates and a display currency per person and org | conformance green on the fake, including the cross-provider part paired with docker; the SSH lock-down checked on a real container; opt-in real e2e passes when a token is given. Built (docs/hetzner.md); what the build machine could not run is under Known follow-ups |
| 7 | `estimate`, pricing sources, ledger, budgets, Costs UI, Cost Explorer (AWS) | `so far` matches the ledger; the offline suite shows `bundled` prices |
| 8 | Entitlements, the free beta, the `PaymentProvider` interface and the Paddle adapter (billing.md) | the self-hosted offline suite passes; the beta tests pass in `cloud` mode; the Paddle adapter passes against its fake; the opt-in Paddle sandbox e2e passes when credentials are given |
| 9 | Landing page and `/docs` | `/docs` serves with network blocked; link and drift checks run in CI |

Deferred, not scheduled: the `gcp` and `azure` providers with their modules, `digitalocean`, `fly`
and `boat`, and the GCS and Azure Blob snapshot adapters. Their designs above
stay, so nothing built now closes them off.

## Known follow-ups

Found in review, not blocking, each owned by the phase named:

- Phase 5: `env.moved`, `network.path_changed`, `budget.warning`, `budget.exceeded` and `storage.warning` are
  events a webhook can ask for, but nothing sends them yet: they come with `move` and networks (4b), budgets
  (7) and storage usage (6a). An event is written once per webhook that wants it, in the request that caused
  it; a broker that dies between the change and that write loses the event (no outbox).
- Phase 5: the OpenAPI document describes NDJSON and SSE streams, the gzip snapshot upload and the WebSocket
  routes by their media type only; their messages are in `@hangar/protocol`, not in the document.
  Responses are open (`additionalProperties` is not false) so new fields do not break generated clients;
  requests are closed. The SDKs have no `shell()` or `forward()` (they need the control channel's
  WebSocket, which the CLI has).
- Phase 5: the Terraform provider is not published to the registry, and `hangar airgap mirror` does not
  carry it yet. Its acceptance tests are opt-in (`HANGAR_TF_ACC=1` with a Terraform binary; they fetch Go
  modules) and run against the memory provider and a fake Kubernetes API, not a real cluster.
- Phase 5: the console's Webhooks page has no edit form for a webhook's URL, events or description (pause,
  resume, rotate, test and remove are there); `hangar webhook` has none either. The API, the SDKs and
  Terraform change them.

- Phase 3, not built: `hangar new` does not print the snapshot and fork fidelity ahead of time (section 6);
  `hangar fork` and the console's fork do, from a dry run. `ForkRequest.overrides` (section 6, Fork API) is
  not taken: a fork has its source's spec; with `move` (4b), which needs the same "a copy, but changed"
  path. Docker and ssh advertise no disk methods, so they fork and snapshot light only; a disk copy of
  their own would be theirs to add.
- Phase 3: the console offers "Whole disk" on Save snapshot whatever the provider's probe says, and shows
  the broker's refusal (with the probe's reason) when it cannot; it could read the stored probe first.
  The provider test's "Connection works · 1 minute ago" is when the test started, so after a probe that
  waited for a test disk it reads older than the probe's "Checked just now".
- Phase 3: a Kubernetes probe whose identity cannot read StorageClasses waits up to 60 s for its test
  claim, and with a `WaitForFirstConsumer` class that claim never binds, so it reports the clone
  unavailable with that reason (granting get and list on storageclasses gives the real answer). Run in
  the provider test, that minute is part of Test connection.
- Phase 3: a fork takes no `org` field (create does), so `org` on a fork is dropped and the fork lands in its
  source's org. Rejecting unknown fields, or taking `org` as create does, would be clearer. A fork copy's
  "confirmed" means its archive was served, not that the fork booted from it.
- Phase 3, for account deletion (section 17, not built): named snapshots kept with `--keep-snapshots` stay
  until their owner deletes them and count toward the quota meanwhile; deleting an account must delete them
  (archives and provider disk snapshots) with the deleted environments' rows they keep. A list of a user's
  kept snapshots across environments (beyond `environments:resumable`) would help a quota-full user.
- Phase 6a, not built: the zone ClusterRole and NetworkPolicy of section 18 (the generated chart and module
  hold the provider's namespaced Role and its optional read-only ClusterRole only); the `storage.warning`
  webhook (phase 5: the 80% level is in `GET /v1/storage` and on the Storage page, not a console-wide
  banner); snapshot sizes in an environment's detail view next to its cost (phase 7); the wizard's
  kubeconfig context is a text field, not a list read from the pasted kubeconfig. A bucket is per owner
  (one for a person, one per org). A provider's own bucket comes from its kind's `snapshotBucket` (the `aws`
  kind has one since 6b). The hosted quota is broker.yaml's until phase 8's
  `limit(subject, "hosted_storage_bytes")` is passed as `hostedLimit`.
- Phase 6b (docs/aws.md) built `aws`:
  - as a provider (providers/aws) and as a built-in kind given as data (apps/broker/src/broker/aws-kind.ts);
  - a shared @hangar/aws signer and client, used by the snapshot store, billed cost and the provider;
  - keyless sign-in, the default: AssumeRoleWithWebIdentity with a token from the broker's identity issuer
    (subject `provider:<ExternalId>`), and the issuer's key optionally in AWS KMS (broker.yaml
    `identitySigning.kms`);
  - the connection test (keyless, or AssumeRole with a per-user ExternalId, then IAM's simulator for every action);
  - the generated Terraform module, CloudFormation template and permissions page, with a drift check;
  - live pricing, and `hangar provider serve aws`.

  Not built, or not verified here:
  - The tests that need Docker were skipped on the build machine: conformance and the contract inside real
    containers, and the cross-provider part paired with docker. The fake's own engine passed conformance and
    the cross-provider part paired with memory.
  - The real-account e2e has never run, because there was no account. Everything was built from the AWS
    docs, and the assumptions are in code comments.
  - `terraform validate` and cfn-lint were not available offline, so the artifacts have a structural test only.
  - Signing in through IAM Identity Center is design-only.
  - Keyless sign-in needs the issuer public over https; it was proven against the fake STS only. Whether
    CloudFormation takes the keyless trust policy as a JSON string (an `Fn::Sub` over it, since its condition
    keys name the issuer) is unverified. KMS signing was proven against a fake KMS only, and the broker does not
    rotate a KMS key.
  - A spot interruption is noticed on the next status poll, not from the two-minute warning (EventBridge).
  - The Quick-Create link needs the operator to publish the template to S3 (`userProviders.aws.templateUrl`).
  - The `hangar-*` tags must be activated as cost allocation tags in Billing before Cost Explorer splits by them.
  - One provider is one region, and GPU types are not in the size table.

- Phase 6c (docs/hetzner.md) built `hetzner`:
  - as a provider (providers/hetzner) and as a built-in kind given as data (apps/broker/src/broker/hetzner-kind.ts);
  - commands over SSH with the host key pinned at create, a per-environment key forced to Hangar's helpers, and
    the engine's output never relayed (the docker engine's `quietOutput`);
  - park and stop, location fallback, IPv6-only and private addresses with a NAT server, light snapshots to
    Object Storage or any S3-compatible bucket, the probe, live pricing;
  - currencies: US dollars as the base, ECB or operator rates, a display currency per person and org in the
    console and CLI (migration 44).

  Not built, or not verified here:
  - The real-project e2e has never run, because there was no account. Everything was built from Hetzner's API
    docs; the assumptions are listed in docs/hetzner.md, "What the build assumed".
  - Disk snapshots (Hetzner's server images) are not used: forks and archive are light snapshots only.
  - The broker reaches servers with its own `ssh` client, which does not go through the outbound guard; the
    addresses come from Hetzner's API, never from a person, and a provider a person adds may use only public
    ones (no `private` mode; a Network is used only with the provider's own range). A broker image needs `ssh`
    installed.
  - With direct networking (on by default) environments of one provider reach each other's published ports
    over its Network, whoever owns them; never SSH. Per-owner filtering inside a Network is not built; a shared
    provider can turn direct networking off.
  - Hetzner's API does not say a project's limits, so the connection test reports what the project holds and a
    create that hits a limit says so (`quota_exceeded`).
  - The ECB is fetched only when a price or GET /v1/currency needs rates; the leak test runs with no rates.
  - Budgets are entered in US dollars in the console and CLI even when amounts are shown converted.
  - The docker engine's `quietOutput` is on for Hetzner only; AWS's instance still relays the engine's output
    for failures other than its helper's own refusals.

- Phase 2d: the sshd runtime needs root, so a restricted environment has no sshd for `hangar ssh`
  (phase 2b tests it against an sshd the user starts); sshd also refuses an assigned uid without a
  passwd entry, which shell, run and tcp do not need.
- Tests (from phase B): some depend on running in file order and fail under `bun test --randomize`
  (the console's NewEnvironment test, the kubernetes fake-API tests, keys.test); they fail with
  vitest's shuffle on master too. `http.test` and `metrics.test` fail when `apps/web/dist` exists.
- Bundle (from phase B): the components (Node, Python, uv, the agents, T3 Code, gh, glab) are
  linux-x64 builds, so an arm64 environment gets Hangar's program alone; the arm64 bundle image has
  been built and inspected but not run on arm64 hardware. musl images (Alpine) are not supported.
- Phase 2e: one tcp channel (a WebSocket to the control runtime) per preview request; a page of many small
  files pays a handshake each. Pooling channels per token would cut it. Sharing roles (phase 4) should decide
  who may expose ports and make share links (today anyone who may connect).
- Phase 2b (from 2c): `shell`, `run`, `ssh` and `logs` (the `port` verbs came in 2e) are `planned(...)` lines in
  `apps/cli/src/commands/planned.ts`; each is replaced by its command in place, and `new`, `resume` and
  `status` then name `hangar shell` as the next step on their own (`workNext`). The old `connect --ssh`
  (a direct ssh endpoint with its certificate, `sshArgs` and `writeSshFiles` in
  `apps/cli/src/commands/env.ts` at abe89cf) went with `connect`; `hangar ssh` brings the direct path back.
- CLI (from 2c): every command listed is built. (`webhook` came with phase 5; `provider add` and `storage` with
  phase 6a; the hourly rate in `new` and `pause`, `cost` and `budget` with phase 7; `fork`, `snapshot save|restore|delete`
  and `delete --keep-snapshots` with phase 3; `move`, `network`, `fork --provider`, and inside an environment
  `network hosts` and `identity token`, with phase 4b.) `hangar init` asks only for
  the image and the user.
  `recreate` (a deleted environment's spec, without its snapshot) left the CLI; the route and the console
  keep it. `list --everyone` (admins) is not in section 2.
- `hangar server start --local` (from 2c) uses PGlite: one connection, so one person on one machine. Outside
  a checkout it mounts the published bundle image, which is not published yet (it says so and stops before
  serving; `--bundle` names another). Each CLI provider call now loads the CLI's command tree first, about
  25 ms more per verb than the old provider binary. Its Docker provider has no egress control, so only the
  `open` network profile is mapped: a spec asking for `restricted` is refused before create, not run open.
- `hangar list --all` (from 2c) adds the deleted environments a snapshot can bring back and, since phase 4,
  environments shared with you; plain `list` asks for your own only (`scope=own`).
- Phase 2b (from 2c review): inside an environment the user CLI cannot sign in by itself. HANGAR_URL is in
  hooks', runtimes' and login shells' environments (not `docker exec`'s), and the environment credential
  only reaches `/v1/environment/*`; `hangar status` there needs `hangar login`, or a route that lets the
  environment read itself.
- Contract (found in the 2c review, same on master, not reproduced in 2c): on Docker, a remoteUser uid with no passwd entry (uid 1000 in
  a plain image) gets HOME=/ and boot fails with EACCES on `mkdir /.local`; Kubernetes restricted passes.
  Bootstrap should give such a user `/home/<user>` as the contract says.
- Phase 4 (resolved there): the lifecycle generation for observation writes, `assertLeaseHeld` keyed by
  envId, reaper and recovery counters under several brokers (one broker runs each pass), audit retention
  (the `postgres` audit sink follows each owner's `auditDays`), and the standalone gateway's
  `telemetry.hashKey` (it asks the broker for the deployment's key).
- From phase 4, not built: orgs have no CLI commands yet (the console and the API only); org-shared
  templates and providers, org policy and budgets (section 17's list) wait for their phases; per-owner
  KMS data keys (section 11) are not built, self-hosted keeps the single key; on user clusters the
  kubernetes provider's network policy admits one gateway selector for all of them
  (`userProviders.gateway`), not one per registered gateway, so a registered gateway's pods must match it. The cost ledger
  and its retention came with phase 7 (org budgets too). Port exposure and preview share links (phase 2e) are gated by
  sharing roles once 2e is merged.
- Phase 7, not built:
  - Budget alerts reach a `BudgetNotifier` and the console's banner; delivering them as `budget.warning` and
    `budget.exceeded` webhooks waits for webhooks (phase 5). Until then a deployment without a notifier
    has the banner, the log line and the metric.
  - Section 10's Costs page lists zones as a breakdown; zones are not priced, so the page has none. The
    Template Builder shows no live estimate (New environment does).
  - Billed cost is AWS only (Cost Explorer, tested against a fake); Azure's Cost Management query and GCP's
    billing export come with their providers. The tags must be activated as cost allocation tags in the
    AWS billing console, or every group comes back untagged. `GetCostForecast` is not used (it cannot filter by
    tag, so it forecasts the whole account).
  - A deployment that changed currency keeps the old amounts, and anything billed in another currency, apart
    (`otherCurrencies`), not converted. Its environments are priced again in the new currency, or stop being
    priced (and say why) where nothing prices them in it. Budgets keep their currency until set again; a hard
    cap refuses for the rest of that month, as the old currency's spend cannot be counted against it, unless
    the cap is dropped.
  - Upgrading a deployment that ran phase 7 before this follow-up, for the rest of that month: alerts already
    sent are recorded with the budget's amount then, not what was spent, so a threshold of a budget raised
    since may not warn again until next month; and every environment nothing priced is asked once more (the
    key it was decided under changed).
  - The bundled sheet covers AWS in four regions; other clouds' sheets come with their providers (6b's
    live pricing replaces it for AWS). A rate card prices everything else.
  - Budgets and costs are not gated by plan; entitlements are phase 8's.
  - A team budget (section 10 says "user, team or template") is an org budget: there are no teams.
  - The console's Costs page shows your own and your orgs' months; another person's (operator admins) is
    the CLI's `--owner` and the API's `?owner=` only.
- From the wave 5 reviews (2e, 3, 4), not blocking:
  - The docker provider and testkit removed containers with `docker rm -f` and no `-v`, which left
    anonymous volumes behind (testkit fixed in fbeec71). Check the docker provider does the same.
  - A registered gateway's `hostSuffix` is not checked against the console's domain.
  - `guardProcess` keeps the broker up on a stray error by logging it, so errors are only seen in the logs.
  - Invites need `reset: true` to reset an existing user's password (R6b), which is a breaking API change.
  - A private preview tunnel's access is not rechecked while it is open (the 12 h cap ends it).
  - The control e2e runs without a `hostSuffix`.
  - The `linkChannels` cap (16) is per gateway process, not per deployment.
- From phase 8 (billing.md "As built"), not built: owner emails about the notice and failed payments
  (no mailer), `usage_events` and the proxy quota, upgrade prompts at the point of use in the console,
  and the Stripe adapter. Webhooks, cost dashboards, budgets, SSO, audit export and the storage quota
  call `entitlements.check` and `limit` when their phases build them. `billing_conflicts` has no
  operator page or alert yet (a warning by kind only). When an org loses Team, tunnels its owners and
  admins already hold to others' environments run until their tokens expire (15 minutes); new ones
  are refused.

- Phase 4b, as built (docs/architecture.md, "Environment networks", "Workload identity", "Move and cross-provider
  fork"), where it differs from section 19:
  - The peer channel is Noise_KK_25519_AESGCM_SHA256, not ChaChaPoly: WebCrypto has AES-GCM, and the bundle adds
    no dependency for it.
  - The identity token file is `/run/hangar/identity/token` (`HANGAR_IDENTITY_TOKEN_FILE`), not
    `$HANGAR_HOME/identity/token` (`$HANGAR_HOME` is the read-only bundle), and is for the audience `hangar`,
    refreshed when 5 minutes of it remain; other audiences come from the broker each time.
  - The identity subject is the owner and the envId (`env:<owner>/<envId>`), not the name, so a name reused after a
    delete does not inherit a trust policy written for the old environment, and a rename keeps it; the name is the
    `env_name` claim.
  - `HANGAR_PEERS` is always set (the file is always written), whether or not `/etc/hosts` is too.
  - A move to another region of the same provider is refused with a pointer at `hangar fork --region`: one
    provider cannot hold one envId twice while the target starts.
  - A move onto ssh from another provider is refused (`unsupported`): ssh envIds name their host. Fork there.
    Moving off ssh works: providers say which envIds they adopt (`envIds`: the ssh form too, and how long), and
    docker, Kubernetes and DevPod take ssh's; a target that would refuse an envId is refused before anything is
    made there, the dry run included, and the console does not offer it.
  - A rolled-back move revokes the credential its target was given, and retries the target's delete
    (`target_delete`) as it does the old copy's after a move. The rollback records `rolling_back` before it
    revokes or moves anything, so a broker that dies in it leaves a move that is only ever rolled back, and the
    target's delete is bounded (2 minutes). Identity tokens the target minted before the rollback stay valid until
    they expire (15 minutes at most). A copy whose provider is no longer configured is abandoned only once it has
    been missing for `policy.moves.abandonAfter` (24 h), audited as `move.abandon` naming the provider (in the
    audit log, not the logs); one on a user's own provider shows them a problem.
  - Taking a member out cuts its relayed connections at the gateways at once; a direct session already open between
    two private addresses lasts until it closes (new ones are refused, since the peer is no longer in the directory).
  - ssh names no private network, so ssh members always relay. Docker and Kubernetes name one only when configured
    (`directNetwork`), since only the operator knows which providers share one.
  - Relayed bytes are not yet counted toward the owner's proxy quota (billing.md); the pairs' paths and latency are
    shown.
  - Not built: publishing the JWKS to a bucket or Vault for issuers behind a firewall, and `/docs` trust policies
    for each cloud (phase 9). Org networks are not yet a Team-only feature in cloud mode.

- From the wave 6 reviews and merges (4b, 5, 6a, 7, 8), not blocking:
  - `apps/cli` local server: `local.test.ts` "holds one data directory per local server" failed once under heavy
    load (two racers both took the lock) and passes alone; look at the data-directory lock for a real race.
  - Billing: an operator's bind runs its Paddle checkout closes inside the database transaction; fine for a rare
    operator action, but move the provider calls out if binds ever become frequent.
  - Snapshot storage: uploads and hosted-save copies still hold one whole archive in memory (restores stream).
  - Hosted saves take an advisory lock on a separate pool (16 connections per broker); size Postgres
    `max_connections` for the main pool + probe pool + lock pool per broker.
  - Cost: a budget raised while spend is still above it is not alerted again until spend passes the new amount
    (by design); the report and budget agree per currency.

## Open questions

None right now. Billing questions are in billing.md.
