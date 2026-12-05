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
| `ISLET_INLINE_WAIT_SECONDS`, `ISLET_DB_MAX_CONNECTIONS`, `ISLET_INSTANCE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT` | you, optional | any | See `.env.example` |

Keep `ISLET_ENCRYPTION_SECRET` for the life of the database: data encrypted with it cannot be read with another one.

## Sign-in on previews

Google redirects only to the URIs you register, so a preview sends its sign-in through the dev deployment's callback (`AUTH_REDIRECT_PROXY_URL`). Dev sends the browser back to the preview only if the preview's origin is one it returns sign-ins to:

- The project's own previews: `https://<project>-<hash>-<team>.vercel.app` and `https://<project>-git-<branch>-<team>.vercel.app`, for a branch name without a dash. Dev reads the project's name and the team's slug from its own `VERCEL_URL` (and `VERCEL_BRANCH_URL` when Vercel sets it). A host from another team or another project is refused.
- Each origin in `ISLET_PREVIEW_ORIGINS`: exact `https` origins, or one `*` as in `https://<project>-*-<team>.vercel.app`. Set it when the project's name holds a 9-character label, so `VERCEL_URL` cannot say where it ends, or for a preview domain of your own.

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

Run the control plane on the Pro plan. The Hobby plan runs a cron job at most once a day, so the jobs above would run once a day: environments would stay up long after their idle timeout, agent calls would wait a day to expire, and a stuck environment would wait a day to be recovered.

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

The prices below are the published ones on 5 December 2026: [Vercel Fluid compute](https://vercel.com/docs/functions/usage-and-pricing) (Pro, on demand) and [Neon's Launch plan](https://neon.com/pricing). Check them against your plans' current rates. Each figure says whether it was measured, and where, or estimated, and from what. Your plans' own fees and storage are not included.

### What a month costs

| Per 30 days | fra1 (Frankfurt) | iad1 (Washington, D.C.) |
|---|---|---|
| Vercel, while any agent is online: one 2 GB instance up all month (1,440 GB-hours at $0.0152 or $0.0106) | $21.89 | $15.26 |
| Vercel Cron: 272,880 ticks ($0.60 per million invocations; 1.66 ms of CPU each, measured) | $0.19 | $0.18 |
| Each online agent: 129,600 requests (3 a minute, measured) and their CPU (estimated at 2 ms each) | $0.09 | $0.09 |
| 10 agents | $0.91 | $0.87 |
| 100 agents | $9.10 | $8.70 |
| Neon, while any agent is online: 0.25 CU × 720 hours = 180 CU-hours at $0.106 | $19.08 | $19.08 |
| **One agent online all month** | **$41.25** | **$34.61** |
| **No agent online all month** (estimated below) | $1.78 | $1.77 |

How the rows are worked out:

- **Memory is the floor.** Vercel bills provisioned memory for as long as an instance has a request in flight. An agent always has a poll open (each is held up to 25 s and the next follows at once), so while any agent is online one instance is up all month. The function runs at Vercel's Standard size, 2 GB with 1 vCPU: the default, and the smallest Fluid compute offers (it is set in the project's settings, not in `vercel.json`). The simulation runs each instance in 2 GB with no swap and 1 CPU, and measures its peak resident memory: 94 MB in the full run (`test/vercel.e2e.test.ts`, which fails above 1 GB).
- **Agents share that instance.** Fluid compute serves many requests at once on one instance, and a held poll waits on I/O, which costs no CPU time. So 10 or 100 agents add their requests and CPU, not memory (estimated: if Vercel runs a second instance for them, add the floor once more while it runs).
- **CPU is small.** Measured for one instance: 1.66 ms of CPU per tick, 0.96 ms per `/healthz`. A poll was not measured on its own; it is counted at 2 ms. At $0.184 (fra1) or $0.128 (iad1) per CPU-hour, 100 agents' polls come to about 7.2 CPU-hours, $1.32 or $0.92 a month.
- **Hobby.** Hobby includes 360 GB-hours of memory a month: one agent online all month needs 1,440. Use Pro for an agent that stays online.
- **No agent online.** Ticks answer from the S3 marker in milliseconds, so the Vercel cost is Cron's row. Neon wakes for about 5 minutes at least once an hour: 60 hours a month at 0.25 CU, 15 CU-hours, $1.59 (estimated). Each job that falls due in between adds about 5 minutes more.

### Neon sleeps while no agent is online

Every online agent keeps the database awake, on purpose: it polls the control plane for work, and each poll looks at the queue once a second. While no agent is online, the control plane leaves the database alone so Neon can suspend it:

- A Cron tick first reads a small marker in the bucket, `<S3_PREFIX>islet/idle.json`. When no agent has polled for its offline time plus six minutes and no job has work due, the tick answers `idle, skipped` without touching Postgres.
- The tick that last ran computed, from the database, when a job next has work: a queued agent call that expires, a webhook to retry, an environment's idle or TTL deadline, a token to refresh. At that time the ticks run again.
- Any API request that could make work marks the marker due, after its work is saved; the next tick then runs. Sign-ins, the console and `/readyz` use the database as they always do.
- If that mark cannot be written (S3 refuses it), the function instance keeps it: its own ticks run, and it writes the mark again before anything else. Other instances' ticks run within the hour (the next bullet).
- However long nothing is due, the ticks run at least every hour, so retention, budgets and cost estimates still catch up.
- An environment the jobs cannot move on, such as one whose agent is offline, backs off: the ticks for it run 1, 2, 4 and up to 60 minutes apart, not every minute. Any request about it runs the next tick at once.
- If the marker is missing or unreadable, every tick runs. Writes to it are conditional, so two writers racing cost at most one extra tick, never a skipped job.

Set `ISLET_IDLE_TICKS=off` to make every tick use Postgres.

In Neon's console, set the production branch's compute to autoscale between its minimum and at most 0.25 CU, and keep scale to zero on. Then:

| | Neon compute |
|---|---|
| No agent online, nothing due | Suspended: no compute hours, except about 5 minutes each time a job falls due and at least once an hour |
| One or more agents online | Awake all the time: 0.25 CU × 720 hours is 180 CU-hours, $19.08 at $0.106, whatever the number of agents |

### Vercel requests

**Cron.** The schedules in `vercel.json` make 272,880 tick requests per 30 days, whatever the number of agents: six jobs every minute (259,200), `budgets` (8,640), `retention` (4,320) and `cost-refresh` (720). Ticks answered from the marker take one S3 read and milliseconds of function time.

**Agents.** An online agent sends one kind of request while it is idle: a poll, held for up to `pollWaitSeconds` (25 s) while there is nothing to do. The poll also carries its gateway's revoked-access updates, so the gateway skips its own check every 10 seconds while polls keep it up to date. One idle agent, measured in the simulation (`test/vercel.e2e.test.ts`) over 2 minutes with Cron paused:

| | Per agent | 10 agents | 100 agents |
|---|---|---|---|
| Function requests (measured: 3 a minute, 2 polls and 1 revocation check) | 129,600 per 30 days | 1,296,000 | 12,960,000 |
| Function wall time held by polls (estimated: one poll always open) | 720 hours per 30 days | 7,200 hours | 72,000 hours |
| Postgres transactions (measured: 88 a minute in the latest run, 95 to 120 in four earlier runs; counted here at 110) | 4,752,000 per 30 days | 47,520,000 | 475,200,000 |

Before polls carried revocations, the same measurement was 8 requests a minute (2 polls and 6 revocation checks). A revoked token or session now reaches a gateway within one poll, at most 25 s, instead of 10 s.

**S3.** Each tick reads the marker once while no agent is online: at most 272,880 GET requests per 30 days. While an agent is online, an API request writes nothing: each function instance reads the marker at most every 30 seconds to see that, and the instance serving an agent's polls writes once every 5 minutes. While no agent is online, each API request reads and writes the marker once. Measured in `apps/broker/src/hosted/idle.test.ts` for 100 requests: with an agent online, at most 5 reads and no writes; with none, 101 reads and 100 writes.

**Requests that wait.** A create, pause, resume, delete or move holds a request for at most `ISLET_INLINE_WAIT_SECONDS` (20 s), then a retry every 5 s until it is done.

## What is verified where

The simulation in `test/vercel.e2e.test.ts` runs the deployment as Vercel would: instances in read-only containers with a tmpfs `/tmp`, a fresh instance for each batch of requests, killed at the 60 s limit, routing from `vercel.json`, Cron over HTTP with `CRON_SECRET`, PgBouncer in transaction mode, MinIO, the fake Google, a real `islet agent` with the Docker provider, and an instance killed in the middle of a 90 s create. `vercel build` was run offline against this `vercel.json` and produced the function (runtime `bun1.4.x`, 60 s) and the nine crons.

The idle marker's conditional writes were run against MinIO in the simulation, and against a stand-in for S3 in the unit tests (`apps/broker/src/hosted/idle.test.ts`), races included; the simulation's second production deployment, which no agent joins, shows no Postgres transaction while Cron calls every job.

Not verified until the first real deploy: Vercel's Bun runtime itself, the rewrites on Vercel's edge, Vercel's OIDC token reaching S3 through the role, AWS S3's own conditional writes (If-Match, If-None-Match), Neon's pooler and its suspend, and Google's own sign-in.
