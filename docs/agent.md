# Run providers on your own agent

An agent is the `islet agent` process you run where your provider credentials already are: a laptop, a server, or a pod in your cluster. It runs your providers, holds their credentials, runs the gateway your shells and ports go through, and connects out to the Islet control plane over HTTPS. The control plane (the API, the console and its database) never holds a cloud credential and never opens a connection to you.

| Runs on the control plane | Runs on your agent |
| --- | --- |
| The API and the console | Your providers (Docker, Kubernetes, AWS, anything `broker.yaml` can declare) |
| The database: environments, policy, audit, the call queue | Their credentials, in `agent.yaml` and its environment |
| Background jobs (reaping, recovery, the agent-call queue) | The gateway: shells, `islet run`, ports, SSH |
| | Its own policy, and an audit log of every call it ran |

## How a call reaches your agent

1. You ask the control plane for something: `islet new api --provider laptop-docker`.
2. The control plane writes a call (a provider verb such as `create`, with its request) to the `agent_calls` table, encrypted with the control plane's key.
3. Your agent holds a poll open (`POST /v1/agent/poll`, up to 25 seconds). Whichever control plane instance answers it reads the queue and hands the call over with a lease.
4. The agent checks its policy, runs the verb on its provider, writes a line to its audit log, and posts the answer (`POST /v1/agent/calls/<id>/result`).
5. The instance waiting for that answer reads the row and returns it to you.

Every step is a short HTTPS request your agent starts, and every piece of state is in the database, so the control plane runs as many short-lived instances, Vercel functions included. A call has an id, and the first answer to it wins: an agent that restarts in the middle of a call posts the answer it kept, or runs the call again when the lease lapses, and a second answer changes nothing. The same create asked twice (a retry, or a background job's next pass) is one call.

## Enroll an agent

In the console, open **Agents** and choose **Add agent**. Islet shows one command, with a one-time token in it. From the CLI:

```sh
islet agent enroll
```

```console
Run this where your provider credentials are (it works once, until 2026-12-05T09:15:00.000Z):

  islet agent start --control-plane https://islet.example.com --enroll isle_7Qm…

Add --config agent.yaml for its providers; see /docs/agent.
```

The token starts with `isle_`, works once, and expires after 15 minutes (`--minutes`, at most 60). Islet keeps only its SHA-256.

On the machine with your credentials, write `agent.yaml` and run the command with `--config`:

```yaml
# agent.yaml
providers:
  laptop-docker:
    cli: ["islet", "provider", "serve", "docker"]
    env:
      ISLET_DOCKER_BUNDLE_DIR: /opt/islet-bundle
      ISLET_DOCKER_NETWORKS: '{"open": "bridge"}'
  # Optional: a Kubernetes cluster. Needs /etc/islet/kubernetes.yaml (the kubernetes provider's config, with a
  # kubeconfig the agent can read) and the cluster set up as the Kubernetes provider guide says. Leave it out otherwise.
  cluster:
    cli: ["islet", "provider", "serve", "kubernetes", "--config", "/etc/islet/kubernetes.yaml"]
gateway:
  listen: { host: 127.0.0.1, port: 7480 }
snapshots:                                # optional: light snapshots in a store of yours (see Snapshots)
  url: http://172.17.0.1:7481             # Docker's bridge on Linux; host.docker.internal on Docker Desktop
  listen: { host: 0.0.0.0, port: 7481 }
  store: { name: laptop, filesystem: { dir: /var/lib/islet-agent/snapshots } }
policy:
  deny: [delete]
```

```sh
islet agent start --control-plane https://islet.example.com --enroll isle_7Qm… --config agent.yaml
```

A provider in `agent.yaml` is declared exactly as in `broker.yaml` ([Configuration](operations/configuration.md)): a `cli` command with its `env`, or an `http` provider with its `token`. Its credentials stay in that file and in the agent's environment. Two docker providers on one Docker daemon need different `ISLET_DOCKER_NAME_PREFIX` values in their `env` (the default is `islet`): with one prefix each takes the other's containers for its own, so the agent refuses to start with them. The control plane sees each provider's name and capabilities (regions, pause levels, what it can fork), which the agent registers at every start.

The agent trades the token for its own credential (`isla_…`, stored by the control plane as SHA-256) and keeps it in its state directory. Later starts need no token:

```sh
islet agent start --config agent.yaml
```

Your providers now show in `islet provider list` (kind `agent`) and on the console's **Providers** page as "On an agent", and you create environments on them by name, as on any provider:

```sh
islet new api --provider laptop-docker
```

## The state directory

The agent keeps its state in `$XDG_STATE_HOME/islet/agent` (`~/.local/state/islet/agent` when that is unset), or the directory `--state-dir`, `ISLET_AGENT_STATE_DIR` or `stateDir` in `agent.yaml` names. The directory is mode 0700 and every file in it 0600, written whole and renamed into place.

| File | What it holds |
| --- | --- |
| `credential.json` | The control plane's URL, the agent's id, owner and name, and its `isla_` credential |
| `gateway.json` | Its gateway's `islw_` token |
| `status.json` | What `islet agent status` prints: when it last polled, its providers, its calls |
| `pending/<call>.json` | An answer the agent has not posted yet; it posts it first after a restart |
| `audit.jsonl` | Every call it ran or refused (`audit` in `agent.yaml` puts it elsewhere) |

Anyone who can read `credential.json` can act as the agent. Back the directory up as you would an SSH key, or not at all: a lost credential costs a new enrollment.

## Run it as a service

On Linux, with systemd, keep everything the agent needs in `/etc/islet/agent.yaml`, its state directory included:

```yaml
# agent.yaml
controlPlane: https://islet.example.com
stateDir: /var/lib/islet-agent
providers:
  laptop-docker:
    cli: ["islet", "provider", "serve", "docker"]
gateway:
  listen: { host: 127.0.0.1, port: 7480 }
```

The unit (`/etc/systemd/system/islet-agent.service`) names only that file:

```ini
[Unit]
Description=Islet agent
After=network-online.target
Wants=network-online.target

[Service]
User=islet
StateDirectory=islet-agent
StateDirectoryMode=0700
ExecStart=/usr/local/bin/islet agent start --config /etc/islet/agent.yaml
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enroll once as that user. The command enrolls the agent and then runs it; stop it with Ctrl-C once it logs `Agent running`, then start the service:

```sh
sudo install -d -o islet -m 0700 /var/lib/islet-agent
sudo -u islet islet agent start --config /etc/islet/agent.yaml --enroll isle_7Qm…
sudo systemctl enable --now islet-agent
sudo -u islet islet agent status --config /etc/islet/agent.yaml
```

`islet agent status` and `islet agent rotate` find the state directory as `start` does: `--state-dir`, then `ISLET_AGENT_STATE_DIR`, then `stateDir` in the `agent.yaml` that `--config` or `ISLET_AGENT_CONFIG` names, then the default.

On macOS, with launchd (`~/Library/LaunchAgents/com.example.islet-agent.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.islet-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/islet</string><string>agent</string><string>start</string>
    <string>--config</string><string>/Users/you/.config/islet/agent.yaml</string>
  </array>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/islet-agent.log</string>
</dict>
</plist>
```

```sh
launchctl load ~/Library/LaunchAgents/com.example.islet-agent.plist
```

In a container, mount the state directory and `agent.yaml`, and pass the token once through the environment (`ISLET_AGENT_CONTROL_PLANE`, `ISLET_AGENT_ENROLL`); a restart with the same state volume does not enroll again. In Kubernetes, run it as a Deployment with one replica and the state directory on a PersistentVolumeClaim. Each environment's NetworkPolicy lets in only the pods the kubernetes provider's `gateway` selector names (by default, label `app.kubernetes.io/name: islet-gateway` in namespace `islet`), so run the agent there with that label, or point the selector at it.

## Check on it

On the agent's machine, from its state directory alone (add `--config agent.yaml` when that file sets `stateDir`):

```sh
islet agent status
```

```console
agent          ag-4f2c9a01b3d7 (laptop)
owner          alice
control plane  https://islet.example.com
state          running (pid 41213)
last poll      2s ago
providers      laptop-docker, cluster
gateway        http://127.0.0.1:7480
calls          0 running, 37 done, 1 failed, 2 refused
state dir      /home/alice/.local/state/islet/agent
```

From anywhere you are signed in:

```sh
islet agent list
```

`islet list` and `islet status <env>` say when an environment's agent is offline, and the console's **Agents** page shows each agent's state, last poll, providers, gateway and the calls waiting for it. The control plane's `/metrics` has `islet_agent_call_duration_seconds` (each call from queueing to its answer, by verb and outcome), `islet_agent_queue_depth` (calls queued or running, across agents) and `islet_agents_online`.

## When the agent is offline

An agent that has not polled for 90 seconds (`agents.offlineAfterSeconds`; 5 minutes on a hosted control plane, where an idle agent polls every 30 seconds) is offline. Then:

- Anything you ask of its environments fails at once with the agent's name and what to do: `agent laptop (ag-4f2c9a01b3d7) is offline (last seen 2026-12-05T08:31:02.000Z); start it (islet agent start on the machine it runs on) and try again`. Nothing waits.
- `islet list` shows `laptop-docker (agent offline)` for its environments, and the console marks them.
- Background work (reaping idle environments, recovery) never waits for it. A change it makes (a pause, a delete) stays queued for up to an hour (`agents.callTtlSeconds`), and the agent runs it when it returns; an expired call is tried again on the job's next pass. A status check is not queued at all: the job asks again once the agent is back, so the agent finds no pile of them.
- Environments keep running on your side. Only the control plane's view of them stops changing.

When the agent polls again, everything works again; there is nothing to reset.

## Your agent's policy

The `policy` in `agent.yaml` is checked before every call, whatever the control plane asks:

```yaml
# agent.yaml
policy:
  providers: [laptop-docker]        # calls may use only these providers (default: all of agent.yaml's)
  allow: [capabilities, create, list, connect, pause, resume, status, probe, control.run]  # only these verbs (default: all)
  deny: [delete]             # never these, whatever allow says
```

A verb is a provider verb (`create`, `delete`, `pause`, `resume`, `snapshotCreate`, …), one of the two control calls (`control.run`, a command run through `POST :run`, and `control.context`, pushing a new name into a running environment), or one of the two calls on the agent's snapshot store: `snapshots.delete` and `snapshots.copy`. `providers` does not apply to the store calls, which name no provider. A refused call is answered with `policy_denied` and the reason, which the person who asked sees. `deny: [delete]` keeps every environment on the agent from being deleted through the control plane.

Each call adds one line to `audit.jsonl`:

```json
{"ts":"2026-12-05T08:04:51.120Z","call":"call-7dnVIX72eAXk","provider":"laptop-docker","verb":"delete","envId":"env-8b7683593b68","outcome":"refused","code":"policy_denied","reason":"the agent's policy refuses delete (policy.deny)"}
```

What was asked (a spec, a command line, a command's output) stays out of the line; the call id finds the request in the control plane's own audit.

## The gateway

With a `gateway` section, the agent runs the gateway and registers its URL. Shells (`islet shell`), `islet run`, `islet open`, ports and SSH connect to it directly: the control plane hands out its URL and a token for the one environment and runtime, and never carries the traffic. Without a `gateway` section the agent's environments take no shells, runs or ports. `GET /v1/gateways` lists the agent's gateway with the agent that registered it: the registration, made with the agent's credential, is what verifies it, so the control plane never dials it, and a check (`POST /v1/gateways/<id>:check`) reports it verified rather than trying.

By default it listens on `127.0.0.1:7480`, which is enough on the machine itself. For anyone else to reach it, put it behind something you control and set the URL clients should use:

```yaml
# agent.yaml
gateway:
  listen: { host: 127.0.0.1, port: 7480 }
  publicUrl: https://envs.example.com    # your ingress, reverse proxy or tunnel
  hostSuffix: envs.example.com           # with wildcard DNS *.envs.example.com: preview hosts
```

`POST /v1/environments/<env>:run` without a WebSocket upgrade goes through the queue as a `control.run` call: the agent dials its own gateway, runs the command and posts its exit code with at most 1 MiB of stdout and 1 MiB of stderr, saying so when it cut either. The WebSocket form of `:run` is refused for an agent's environment: open a session at its gateway with `POST :connect`, as `islet run` and `islet shell` do. A rename reaches a running environment as a `control.context` call.

## Snapshots

A light snapshot is an environment's uncommitted work, agent history and declared state paths, packed into an archive. It is what the archive pause level keeps, what a move and a light fork carry, and what a deleted environment is resumed from. With a `snapshots` section, the agent keeps these archives in a store of yours, and they never pass through the control plane:

```yaml
# agent.yaml
snapshots:
  url: http://172.17.0.1:7481     # where environments reach the agent: Docker's bridge on Linux (default http://<listen>)
  listen: { host: 0.0.0.0, port: 7481 }
  store:
    name: laptop
    filesystem: { dir: /var/lib/islet-agent/snapshots }
```

Or an S3 bucket, with its keys in the agent's environment:

```yaml
# agent.yaml
snapshots:
  url: https://snapshots.example.com
  store:
    name: team-bucket
    s3:
      endpoint: https://s3.eu-west-1.amazonaws.com
      region: eu-west-1
      bucket: acme-islet
      prefix: snapshots/
      accessKeyIdEnv: AWS_ACCESS_KEY_ID           # the defaults
      secretAccessKeyEnv: AWS_SECRET_ACCESS_KEY
```

An environment on one of the agent's providers is told the agent's `url` and puts its archive there with its own credential. The agent asks the control plane whether to take it and under which key, writes it to the store, and records its id, size and SHA-256. A restore goes the same way back, checked against that SHA-256: an archive that changed in the store is cut short, never handed over as if whole. The agent spools an upload to a temporary file (`spoolDir`, default the system's temporary directory) rather than holding it in memory, and moves at most `concurrency` archives at once (default 4); the next is answered 503 and the environment tries again. The control plane keeps no bytes, keys, bucket names or paths: it knows the store by its name and a hash of where it is (the endpoint, bucket and prefix, or the random id the directory holds). Two machines with the same host name and path are two places: each directory gets its own id.

Two stores with the same location are one place. So:

- Agents that share a store (the same bucket and prefix, or the same directory, which holds the store's id in `.islet-store-id`, written on first use) move, fork and resume each other's environments: `islet move api --provider other-agent-docker` restores on the other agent from the shared store. A copy for a fork or a named snapshot is made in the store by an agent (`snapshots.copy`), and a deleted snapshot's archive is deleted there (`snapshots.delete`); both are calls in the queue like any other.
- With `custody: broker`, add the same bucket as your store (the **Storage** page, or `POST /v1/stores`) and the control plane reads and writes it too: environments move and fork between the agent's providers and the control plane's.
- With `custody: broker`, an agent's environment also restores a snapshot the control plane keeps (its own store, a bucket of yours): the agent fetches it from the control plane for the environment.

What cannot restore is refused before anything changes, with what to configure: a move or fork of an environment whose snapshots are in an agent's store onto a provider that cannot read that store, for example, says `snapshot snap-… is in agent store laptop, and provider local runs on no agent with that store: use a provider on an agent whose agent.yaml has the same store, or add that bucket to Islet as a store of yours`.

Without a `snapshots` section, the agent's environments keep their light snapshots on the control plane as before (`custody: broker`), or take none (`custody: agent-only`).

## Custody: agent-only

`agents.custody` in the control plane's `broker.yaml` says where provider credentials may live. In cloud mode it is `agent-only`; elsewhere it is `broker` unless set. Under `agent-only`:

- Defining a provider through the API or the console (`POST /v1/providers`, its test and its changes) is refused (403, `policy_denied`) with a message that points to `islet agent enroll`. So is giving a bucket's keys (`POST /v1/stores`, `POST /v1/stores:test`, `PATCH /v1/stores/<id>`).
- The control plane refuses to start with providers in its `broker.yaml`.
- Light snapshots go only to agents' own stores ([Snapshots](#snapshots)), since an archive stored by the control plane would carry your data through it. On an agent without a `snapshots` section, a light snapshot, the archive pause level, a move and a light fork are refused with `add a snapshots section to that agent's agent.yaml`, and the archive level is not offered. Disk snapshots and forks (`islet snapshot save --disk`, `islet fork`) run on the agent's provider either way.

What does pass through the control plane: each call's request (an environment's spec, its secrets and its credential, for the provider to put in the environment) and each answer (environment ids, states, endpoints; no provider credential). Both are encrypted in `agent_calls` with the control plane's key and deleted 24 hours after they finish (`agents.keepCallsHours`). A provider error is redacted of the call's own secrets on the agent, and again on the control plane, before it is stored, logged or returned.

## Several agents

You may run as many agents as you like, each with its own enrollment. Provider names are yours across all of them: an agent that registers a provider name another of your live agents already registered is refused, with that agent's id (`provider laptop-docker is already registered by your agent laptop (ag-4f2c9a01b3d7)`). Rename the provider in one `agent.yaml`, or revoke the other agent. A provider name you already defined on the control plane is refused the same way, and so is the name of one of the control plane's own providers (its `broker.yaml`), which yours would hide. An agent that restarts registers its own names again without conflict.

## Rotate and revoke

```sh
islet agent rotate
```

`rotate` runs on the agent's machine. It gives the agent a new credential, writes it to the state directory and makes the old one stop working; a running agent picks the new one up when the old one is refused.

```sh
islet agent revoke ag-4f2c9a01b3d7
```

`revoke` stops the credential at once, fails the calls waiting for that agent, and unregisters its gateway. The agent exits with "the control plane refused this agent's credential". Its environments stay listed, and `islet status <env>` says the agent was revoked; calls to them fail until an agent registers their provider again. To bring the same machine back, make a new token with `islet agent enroll` and start the agent with it and the same state directory: the agent sees its old credential refused and enrolls again.

```sh
islet agent start --config agent.yaml --enroll isle_9Xb…
```

## Cost of an online agent

Against a self-hosted control plane, a held poll looks at the queue once a second (`agents.pollIntervalMs`), with one indexed query that finds nothing when there is no work. While any agent is online, that database is therefore never idle: on a Postgres that scales to zero, an online agent keeps its compute awake. Stop agents you do not use, or raise `pollIntervalMs` to trade how fast calls are picked up for fewer queries.

Against the hosted control plane, the agent polls adaptively (`agents.pollIdleSeconds`, set by the hosted profile). While nobody uses it, it polls every 30 seconds and each poll is answered from a small object in the control plane's bucket, without the database. A call queued for it (you create, run or snapshot something on it) makes its next poll go to the database, so it starts within 30 seconds, and keeps it hot for 2 minutes: polls are then held and calls start at once. See [Costs](operations/hosted.md#costs).
