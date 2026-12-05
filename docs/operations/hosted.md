# Hosted control plane

This page covers running the control plane (the API, the console, the landing page and these docs, at one origin) on Vercel as a [project-kit](https://github.com/Heknon/project-kit) app. GitHub Actions build and deploy it, Vercel Functions run it on the Bun runtime, Neon holds the database, S3 holds what the control plane stores, Vercel Cron runs the background jobs, and people sign in with Google. Providers run only on agents. A self-hosted `islet server start` is unchanged by any of this.

## What runs where

| Part | Runs on | Notes |
|---|---|---|
| API (`/v1`, `/internal`, `/.well-known`, `/healthz`, `/readyz`, `/api/auth`) | One Vercel Function, `api/islet.js` | Maximum duration 60 s. Each instance builds the broker on its first request. |
| Console, docs, landing page | Vercel's static output (`vercel-static/`) | No function time. `/` is the landing page, or the console with a session cookie. |
| Background jobs | Vercel Cron, production only | Calls `/internal/tick/<job>` with `CRON_SECRET`. See [Crons](#crons). |
| Database | Neon | Requests use the pooled `DATABASE_URL`; migrations use `DATABASE_URL_UNPOOLED`. |
| Control plane's own storage | S3, under `S3_PREFIX` | Reached with the function's Vercel OIDC token through `S3_ROLE_ARN`: no access keys exist. |
| Sign-in | Google | Verified emails only. Previews sign in through the dev deployment. |
| Providers, the gateway, environment snapshots | Your agents | `agents.custody: agent-only`: the control plane holds no provider credential. |

The function writes nothing outside `/tmp`, does no work after its response, and keeps nothing in memory that it cannot lose.

## Set it up

You need the `kit` command set up on your machine (`kit init`), a Vercel team on the Pro plan (see [Crons](#crons)), and a GitHub repository with this code. The control plane is an isolated app, so you manage it from your machine, not from a control repository.

1. Create the app. Replace `<owner>/<repo>` with the repository, and pick domains that are free on `vercel.app` (or your own):

   ```sh
   kit new islet --repo <owner>/<repo> --security isolated --with neon,s3,google,cron \
     --production-branch master --generate ISLET_ENCRYPTION_SECRET,ISLET_GATEWAY_SECRET \
     --domain <production domain> --dev-domain <dev domain> --starter none
   ```

   `kit new` asks for a Vercel token for this app (Account Settings, Tokens; name it after the app).

2. Create the Google OAuth clients. `kit google` guides you through one for production and one for dev and previews:

   ```sh
   kit google islet
   ```

   Add exactly these two redirect URIs, one to each client:

   | Client | Authorized redirect URI |
   |---|---|
   | Production | `https://<production domain>/api/auth/callback/google` |
   | Dev and previews | `https://<dev domain>/api/auth/callback/google` |

   Previews have no redirect URI of their own: Google sends them to the dev deployment, which checks the signed `state` and sends the browser on to the preview.

3. Make yourself an operator admin. Admins are named by their Google subject (the `sub` claim Google's userinfo endpoint returns for your account), never by email:

   ```sh
   kit settings islet --set env.production.ISLET_ADMINS=google:<your subject>
   kit apply islet
   ```

4. Push a `dev` branch, then `master`. Pushes to `dev` deploy the dev deployment, which previews need for sign-in; pushes to `master` deploy production. Each deploy migrates its database, deploys, and runs `kit:post-deploy` against the new deployment; production runs `test:full` first.

   ```sh
   git push origin master:dev
   git push origin master
   ```

   The kit's workflows skip pushes that change only Markdown or `docs/`. The docs are part of this deployment, so after a docs-only change, run the Deploy workflow by hand (Actions, Deploy, Run workflow) on `master`.

The repository already holds the caller workflows (`.github/workflows/preview.yml` and `deploy.yml`), pinned to a kit commit. When the kit moves on, merge Dependabot's pull request, or run:

```sh
kit sync islet
```

`kit check islet` reports drift and any committed identifier of your accounts. The repository also runs its own leak guard in `bun run check` (`deploy/account-ids.test.ts`): it finds Vercel, AWS, Neon and Google identifiers, bucket names, hostnames under domains of your own in docs, config and workflows, and secret-looking values in YAML and env files. Set `ISLET_ACCOUNT_DENYLIST` (comma-separated: your team slug, domains, bucket names, account numbers; two characters or more, matched as whole words) on your machine to have it look for those values too.

## Variables

The kit sets every variable; you set none by hand. `.env.example` lists them all, with what each one is for.

| Name | From | Scope | What the control plane does with it |
|---|---|---|---|
| `APP_ENV` | kit | all | `production`, `dev` or `preview`; names the instance outside production |
| `APP_URL` | kit | production, dev | The public origin. Previews have none: see [Sign-in on previews](#sign-in-on-previews) |
| `DATABASE_URL` | kit (Neon) | all | Pooled connections, in transaction mode |
| `DATABASE_URL_UNPOOLED` | kit (Neon) | all | `bun run db:migrate:deploy` only |
| `S3_BUCKET`, `S3_REGION`, `S3_ROLE_ARN` | kit | all | The bucket, and the role the function assumes |
| `S3_PREFIX` | kit | all | Before every key: empty in production, `dev/`, or `preview/pr-<n>/` |
| `CRON_SECRET` | kit (generated) | production | Vercel Cron's bearer secret for the ticks |
| `AUTH_SECRET` | kit (generated) | all | Signs the sign-in `state`; dev and previews share one |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | `kit google` | all | The Google client for that scope |
| `AUTH_URL` | kit | production, dev | Checked against `APP_URL` |
| `AUTH_REDIRECT_PROXY_URL` | kit | dev, previews | `https://<dev domain>/api/auth` |
| `ISLET_ENCRYPTION_SECRET` | kit (generated, `--generate`) | separate for production and non-production | Derives the key for everything encrypted at rest |
| `ISLET_GATEWAY_SECRET` | kit (generated, `--generate`) | separate for production and non-production | The shared secret of a gateway beside the control plane |
| `ISLET_ADMINS` | you (`--set env.…`) | production | Operator admins, as `google:<subject>` |
| `ISLET_POLICY` | you, optional | any | The [policy](configuration.md#templates-policy-and-images), as YAML or one line of JSON. Unset: everything allowed, light snapshots on |
| `ISLET_PREVIEW_ORIGINS` | you, optional | dev, previews | More preview origins dev returns sign-ins to. See [Sign-in on previews](#sign-in-on-previews) |
| `ISLET_IDLE_TICKS` | you, optional | production | `off` makes every tick use Postgres. See [Costs](#costs) |
| `ISLET_AGENT_POLL` | you, optional | all | `long` holds every agent poll open against Postgres. Default `adaptive`: idle agents poll every 30 s, answered from S3. See [Costs](#costs) |
| `ISLET_INLINE_WAIT_SECONDS`, `ISLET_DB_MAX_CONNECTIONS`, `ISLET_INSTANCE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT` | you, optional | any | See `.env.example` |

Keep `ISLET_ENCRYPTION_SECRET` for the life of the database: data encrypted with it cannot be read with another one.

## Sign-in on previews

Google redirects only to the URIs you register, so a preview sends its sign-in through the dev deployment's callback (`AUTH_REDIRECT_PROXY_URL`). Dev sends the browser back to the preview only if the preview's origin is one it returns sign-ins to:

- The project's own previews: `https://<project>-<hash>-<team>.vercel.app` and `https://<project>-git-<branch>-<team>.vercel.app`, for a branch name without a dash. Dev reads the project's name and the team's slug from its own `VERCEL_URL` (and `VERCEL_BRANCH_URL` when Vercel sets it). A host from another team or another project is refused.
- Each origin in `ISLET_PREVIEW_ORIGINS`: exact `https` origins, or one `*` as in `https://<project>-*-<team>.vercel.app`. Set it when the project's name holds a 9-character label, so `VERCEL_URL` cannot say where it ends, or for a preview domain of your own.

The pattern is a second check, not the main one: anyone can name a Vercel project so its production host has the same shape, such as `https://<project>-<9 characters>-<team>.vercel.app` or `https://<project>-git-<word>-<team>.vercel.app`, and dev's pattern would accept that host. What stops such a host from receiving a sign-in is the `state`: dev returns the browser only to the origin named in a `state` signed with `AUTH_SECRET`, and a deployment signs only its own deployment or branch URL. Keep `AUTH_SECRET` to this project's dev and previews.

A preview signs you in on the host you opened it on, its deployment URL or its branch URL. Open a branch whose name has a dash and the sign-in moves you to the deployment URL: `islet-git-main-x-acme` could be branch `main-x` of team `acme` or branch `main` of team `x-acme`, so dev refuses that shape.

## Requests that wait on an agent

A create, recreate, fork, pause, resume, delete or move runs on an agent and can take minutes on a real cloud. The function waits for the agent at most `ISLET_INLINE_WAIT_SECONDS` (20 s by default, at most 40), well under the 60 s limit, and then answers `202` with the operation pending:

```json
{ "pending": { "operation": "create", "requestId": "…", "retryAfterSeconds": 5, "message": "…" } }
```

Send the same request again after `retryAfterSeconds` to take the answer (a create, recreate or fork with the `requestId` it names: the same `requestId` always gets the same new environment). The CLI, the console and the TypeScript SDK do this for you. If nobody comes back, because the client gave up or the function instance stopped after answering, the `agent-calls` job finishes the operation from the agent's answer: a new environment is recorded, never deleted as an orphan.

A snapshot restore is not bounded this way: it stops, replaces and starts the environment under its lease, which cannot be cut short halfway. It waits on the agent for as long as the function may run (55 s); past that the request answers `503` and the restore may stop where it was. The environment's lease then runs out, and the `recover` job checks the environment against its agent. Check it with `islet status <name>` before you restore again.

The Python SDK and the Terraform provider do not repeat a pending request yet: they return the `202` answer.

## Crons

`vercel.json` schedules every job, and Vercel runs them on production only:

| Job | Schedule | What stops without it |
|---|---|---|
| `reap`, `recover`, `agent-calls`, `webhooks`, `offboarding`, `forge-refresh` | every minute | Idle environments are not paused, agent calls nobody took do not expire, pending operations nobody came back for are not finished, stuck environments are not recovered, webhooks are not delivered, forge tokens are not refreshed |
| `budgets` | every 5 minutes | Budget alerts |
| `retention` | every 10 minutes | Deleting what policy no longer keeps |
| `cost-refresh` | hourly | Cost estimates |

The control plane needs the Pro plan. On Hobby, Vercel runs a cron job at most once a day and fails a deployment whose cron expression would run more often ([Vercel's cron limits](https://vercel.com/docs/cron-jobs/usage-and-pricing)), so the six every-minute jobs above fail every Hobby deploy.

Dev and previews get no `CRON_SECRET`, so no job runs there. `/readyz` says which case you are in, in `ticks`:

| `ticks.state` | Meaning |
|---|---|
| `ok` | Every job has started within twice its interval |
| `stale` | Jobs in `ticks.stale` have not started for longer than twice their interval plus two minutes: Cron is not calling them |
| `idle` | Jobs have not run because nothing needs them: no agent is online and no job has work due (see [Costs](#costs)) |
| `off` | No `CRON_SECRET`: ticks are refused and no job runs |

`kit:post-deploy` prints this after each deploy. It checks production at `APP_URL`, since Standard Protection covers a production deployment's generated URL but not its domain. Where Vercel's Deployment Protection answers instead of the control plane, it prints a notice and skips the check; set `ISLET_CONTROL_PLANE_HEADERS` in the deploy job to check those deployments too. A 401 from the control plane itself fails the deploy.

## Agents and Deployment Protection

Point an agent at the production URL:

```sh
islet agent start --control-plane https://<production domain> --enroll <token>
```

Production needs no extra header. Dev and preview deployments sit behind Vercel's Deployment Protection. To use one from an agent or the CLI, create a "Protection Bypass for Automation" secret in the project's settings and pass it as an extra header:

```sh
export ISLET_CONTROL_PLANE_HEADERS='{"x-vercel-protection-bypass":"<secret>"}'
islet agent start --control-plane https://<dev domain> --enroll <token>
```

The agent and the CLI send these headers to the control plane's origin only, and never log their values. Environments' own calls to the control plane do not send them: run environments against dev or a preview only with protection off, or test them on production.

## Costs

The prices below are the published ones on 5 December 2026: [Vercel Fluid compute](https://vercel.com/docs/functions/usage-and-pricing) (Pro, on demand), [Neon's Launch plan](https://neon.com/pricing) and [Amazon S3](https://aws.amazon.com/s3/pricing/) (Standard, us-east-1). Check them against your plans' and your bucket's region's current rates. Each figure says whether it was measured, and where, or estimated, and from what. Your plans' own fees and storage are not included.

### What a month costs

An agent is **idle** while nobody uses it: it polls every 30 seconds and each poll is answered from S3, without Postgres. It is **hot** for 2 minutes after a call is queued for it (you create, run, snapshot or pause something on it): its polls then reach Postgres and are held there, so the next call starts at once.

| Per 30 days | fra1 (Frankfurt) | iad1 (Washington, D.C.) |
|---|---|---|
| Vercel Cron: 272,880 ticks ($0.60 per million invocations; 1.66 ms of CPU each, measured; 2 GB for 50 ms each, estimated) | $0.30 | $0.26 |
| S3: the ticks' 272,880 reads of the idle marker ($0.0004 per 1,000 GET requests) | $0.11 | $0.11 |
| Neon: awake about 5 minutes an hour for the ticks, 15 CU-hours at $0.106 (estimated) | $1.59 | $1.59 |
| **Floor, with or without agents** | **$2.00** | **$1.96** |
| Each idle agent (worked out below) | $0.28 | $0.26 |
| **1 idle agent all month** | **$2.28** | **$2.22** |
| **10 idle agents all month** | **$4.78** | **$4.60** |
| **100 idle agents all month** | **$29.79** | **$28.37** |
| Each hour that any agents are hot (worked out below) | $0.06 | $0.05 |

Before adaptive polling, one agent online all month cost $41.25 (fra1) or $34.61 (iad1), Cron included: its held polls kept one 2 GB instance and Neon awake all month.

**One idle agent, measured** in the simulation (`test/vercel.e2e.test.ts`, 2 minutes with Cron paused; Postgres logs every statement and MinIO counts every request):

| | Per minute | Per hour |
|---|---|---|
| Function requests: polls, all answered from S3 | 2 | 120 |
| Postgres statements | 0 | 0, and about 7 roughly once an hour (below) |
| S3 GET requests: the agent's signal and the newest revocation, one of each per poll | 4 | 240 |
| S3 PUT requests: the agent's last poll, written every fourth poll | 0.5 | 30, and 1 once an hour |
| Function time per poll | 5 to 6 ms (MinIO on the same host) | |

`apps/broker/src/hosted/presence.test.ts` measures the same in process: 4 idle polls in 4 seconds and no query.

**Picking up your call, measured** in the same test file, over four runs: an idle agent took a create 25.9 to 26.5 seconds after it was requested (at most one interval, 30 s). Hot, it took a snapshot's call 0.33 to 0.70 seconds after the call was queued, 1.4 to 2.8 seconds after the request began (the rest is the request's own work before it queues the call).

How the rows are worked out:

- **Each idle agent, $0.28 (fra1) or $0.26 (iad1).** 86,400 polls per 30 days: $0.05 of invocations. Memory: Vercel bills an instance's 2 GB while it has a request in flight; a poll is counted at 50 ms (estimated: two S3 reads from Vercel to the bucket; the simulation's 5 ms reads MinIO on the same host), 2.4 GB-hours, $0.04 or $0.03. CPU is counted at 2 ms a poll (estimated from the tick's measured 1.66 ms), under $0.01. S3: 172,800 GET requests, $0.07, and 22,320 PUT requests, $0.11 ($0.005 per 1,000). Postgres: nothing (the next bullet). Concurrent requests share an instance's memory, and an instance reads the newest revocation at most every 10 seconds for all its agents, so with many agents these are upper bounds: 100 agents' revocation reads come to at most 259,200 a month per instance, not 8,640,000.
- **About once an hour each agent's poll reaches Postgres**, so its last poll and its queue are looked at there: about 7 statements. It comes at least 50 minutes after the last one, and only within 2 minutes of a tick that ran against Postgres, so it comes while Neon is awake for that tick and never wakes it on its own (at most a day apart, whatever the ticks do). These polls do not keep the ticks running. Measured in a model of the ticks and the polls (`apps/broker/src/hosted/neon-wakes.test.ts`): with 0, 1, 4, 12 and 100 idle agents, Neon wakes once an hour and is awake 5 minutes of it, and each agent reaches Postgres 0.89 to 1 times an hour.
- **Hot.** While any agent is hot, one instance holds its polls (up to 25 s each, the next follows at once) and Postgres is awake: 2 GB for the hour, $0.03 (fra1) or $0.02 (iad1), and 0.25 CU for the hour and the 9 minutes after it, $0.03. Measured in the same model: after a hot agent's last poll that reached Postgres, the ticks use Postgres for 4 more minutes (its hot time, 2 minutes, then the minute between an instance's writes of the marker and a minute's margin), and Neon suspends 5 minutes after the last of them, 9.1 minutes after that poll. Agents hot at the same time share the instance and Neon's compute (estimated), adding only their requests and CPU, about $0.01 an hour for 100 agents. A team that works with its agents 2 hours each workday (44 hours a month) adds about $2.68 (fra1) or $2.27 (iad1).
- **Memory size.** The function runs at Vercel's Standard size, 2 GB with 1 vCPU: the default, and the smallest Fluid compute offers (it is set in the project's settings, not in `vercel.json`). The simulation runs each instance in 2 GB with no swap and measures its peak resident memory: 92 MB in the full run (`test/vercel.e2e.test.ts`, which fails above 1 GB).

### Neon sleeps while agents are idle

An idle agent's polls never reach Postgres, and while no agent is hot the control plane leaves the database alone so Neon can suspend it:

- An idle poll is answered from the agent's object in the bucket, `<S3_PREFIX>islet/agents/<agentId>.json`, and the newest revocation's, `.../agents/_revocations.json`. Anything in doubt sends the poll to Postgres instead: a missing or unreadable object, a credential that does not match, a call in flight or queued, the agent hot, 50 minutes since its last poll that reached Postgres while a tick has Neon awake, a revocation being written, or its gateway behind on revocations.
- A Cron tick first reads a small marker in the bucket, `<S3_PREFIX>islet/idle.json`. When no agent's poll reached Postgres for 4 minutes (its hot time, 2 minutes, plus 2; with `ISLET_AGENT_POLL=long`, its offline time plus six minutes) and no job has work due, the tick answers `idle, skipped` without touching Postgres.
- The tick that last ran computed, from the database, when a job next has work: a queued agent call that expires, a webhook to retry, an environment's idle or TTL deadline, a token to refresh. At that time the ticks run again.
- Any API request that could make work marks the marker due, after its work is saved; the next tick then runs. Sign-ins, the console and `/readyz` use the database as they always do.
- If that mark cannot be written (S3 refuses it), the function instance keeps it: its own ticks run, and it writes the mark again before anything else. Other instances' ticks run within the hour (the next bullet).
- However long nothing is due, the ticks run at least every hour, so retention, budgets and cost estimates still catch up.
- An environment the jobs cannot move on, such as one whose agent is offline, backs off: the ticks for it run 1, 2, 4 and up to 60 minutes apart, not every minute. Any request about it runs the next tick at once.
- If the marker is missing or unreadable, every tick runs. Writes to the marker and to the agents' objects are conditional, so two writers racing cost at most one extra tick or one poll that reaches Postgres, never a skipped job or a missed call.

Set `ISLET_IDLE_TICKS=off` to make every tick use Postgres, and `ISLET_AGENT_POLL=long` to make agents hold their polls in Postgres as a self-hosted control plane does (one instance and Neon then stay awake while any agent is online, the $41.25 or $34.61 a month above).

What adaptive polling changes for you:

- **An idle agent takes a call within 30 seconds**, then calls start at once for 2 minutes. Only queued calls make an agent hot: opening the console or listing environments does not. The control plane writes the wake to the agent's object before it queues the call, and before the `agent-calls` job or a poll makes a lapsed call claimable again. If S3 refuses that write twice, the request fails with `503 backend_unavailable` and queues nothing: send it again. The control plane logs `An agent signal could not be written`.
- **Revoking (deleting) or rotating an agent** writes its object in S3 first, and fails with `503` if S3 refuses, so a revoked agent's polls never pass on a stale object. A revoked agent's poll never recreates its object.
- **Offline means no poll for 5 minutes** (ten intervals; `agents.offlineAfterSeconds`), not 90 seconds. The console reads an agent's last poll from its object; the database's `last_seen_at`, and `islet_agents_online` in `/metrics`, move only with polls that reach Postgres.
- **A revoked token or session reaches a gateway within 40 seconds** (one interval and the 10 seconds an instance trusts the newest revocation it read), not 25. Before a request takes access away (removing a member or a share, deleting a network), the control plane marks a revocation as being written in S3, so polls go to Postgres until it is saved. If S3 refuses that mark, the request fails with `503` and changes nothing: send it again.

In Neon's console, set the production branch's compute to autoscale between its minimum and at most 0.25 CU, and keep scale to zero on. Then:

| | Neon compute |
|---|---|
| No agent online, or every agent idle, nothing due | Suspended: no compute hours, except about 5 minutes each time a job falls due and at least once an hour |
| Any agent hot | Awake while it is hot and about 9 minutes after (measured in the model above) |

### Vercel requests

**Cron.** The schedules in `vercel.json` make 272,880 tick requests per 30 days, whatever the number of agents: six jobs every minute (259,200), `budgets` (8,640), `retention` (4,320) and `cost-refresh` (720). Ticks answered from the marker take one S3 read and milliseconds of function time.

**Agents.** An idle agent sends one poll every 30 seconds, 86,400 per 30 days; the poll also carries its gateway's revoked-access updates, so the gateway makes no requests of its own while polls answer. A hot agent's polls are held up to 25 s each. Measured above: 2 requests a minute for an idle agent. Before adaptive polling the same measurement was 3 a minute (2 polls held 25 s and a revocation check), and 8 before polls carried revocations.

**S3.** Each tick reads the idle marker once while it has nothing to do: at most 272,880 GET requests per 30 days. Each idle poll reads its agent's object and, at most every 10 seconds per instance, the newest revocation, and writes the agent's object every fourth poll. API requests: with an agent's poll reaching Postgres in the last minutes, an API request writes nothing (each instance reads the marker at most every 30 seconds to see that); otherwise each API request reads and writes the marker once. Measured in `apps/broker/src/hosted/idle.test.ts` for 100 requests: with an agent online, at most 5 reads and no writes; with none, 101 reads and 100 writes.

**Requests that wait.** A create, pause, resume, delete or move holds a request for at most `ISLET_INLINE_WAIT_SECONDS` (20 s), then a retry every 5 s until it is done.

## What is verified where

The simulation in `test/vercel.e2e.test.ts` runs the deployment as Vercel would: instances in read-only containers with a tmpfs `/tmp`, a fresh instance for each batch of requests, killed at the 60 s limit, routing from `vercel.json`, Cron over HTTP with `CRON_SECRET`, PgBouncer in transaction mode, MinIO, the fake Google, a real `islet agent` with the Docker provider, and an instance killed in the middle of a 90 s create. `vercel build` was run offline against this `vercel.json` and produced the function (runtime `bun1.4.x`, 60 s) and the nine crons.

The idle marker's conditional writes were run against MinIO in the simulation, and against a stand-in for S3 in the unit tests (`apps/broker/src/hosted/idle.test.ts`), races included; the simulation's second production deployment, which no agent joins, shows no Postgres transaction while Cron calls every job.

Not verified until the first real deploy: Vercel's Bun runtime itself, the rewrites on Vercel's edge, Vercel's OIDC token reaching S3 through the role, AWS S3's own conditional writes (If-Match, If-None-Match), Neon's pooler and its suspend, and Google's own sign-in.
