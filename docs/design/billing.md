# Design: plans, entitlements and billing

Status: built in phase 8 (see "As built" at the end for what differs from the draft below). Part of
[next.md](next.md), phase 8.

## Principles

- **Self-hosted is the whole product, free.** MIT, no license key, no seat limit, no feature gated,
  and no call to any payment provider. Billing code is not even loaded unless `HANGAR_MODE=cloud`.
- **The hosted service charges for teams, not for usage.** Nobody pays per session, per environment
  or per hour of compute. Compute runs in the customer's own cloud (BYOC) and they pay that provider
  directly. Hangar adds no markup.
- **Personal use is free.** One person gets the full developer product. The paid line falls on
  collaboration and governance: things a team needs and an individual does not.
- **Payments are a plug-in.** Hangar talks to one small `PaymentProvider` interface. The default is
  `none`: the hosted service runs as a free beta and nobody is charged. Paddle is the first real
  provider, because it is a merchant of record (it sells to the customer and handles VAT and sales
  tax in every country) and it pays out to sellers where Stripe does not operate. Stripe can be added
  later behind the same interface.
- **Losing a paid plan never breaks running work.** Team features stop accepting new actions. They
  never stop, delete or lock existing environments.

## Plans (cloud mode)

Prices are config (`billing.plans` in broker.yaml, mirrored to the payment provider's prices), so they can change
without a release.

| | Personal | Team | Enterprise |
| --- | --- | --- | --- |
| Price | $0 | **$5 per seat per month**, no minimum | custom |
| Users | 1 | 1 or more | any |
| Environments, sessions, compute hours | unlimited | unlimited | unlimited |
| BYOC providers (AWS, GCP, Azure, Hetzner, DigitalOcean, Fly.io, Boat, Kubernetes, Docker, SSH) | yes | yes | yes |
| CLI, API, TS and Python SDKs | yes | yes | yes |
| `shell`, `run`, `ssh`, port previews and forwarding | yes | yes | yes |
| Named snapshots and fork | yes | yes | yes |
| Hosted snapshot storage | 1 GB | 25 GB per seat, pooled across the org | custom |
| BYO snapshot bucket, 1-click bucket on clouds with object storage | yes | yes | yes |
| Storage page: size per environment, largest first, delete from the list | yes | yes | yes |
| Cost estimates and accrued cost per environment | yes | yes | yes |
| Environment networks between your own environments, across providers | yes | yes | yes |
| Org networks, with members from several people | no | yes | yes |
| Sharing environments with other users (viewer, user, admin) and shared templates | no | yes | yes |
| Zones and approvals | no | yes | yes |
| Team cost dashboards, forecasts, budgets and caps | no | yes | yes |
| Workload identity tokens, `move` between providers | yes | yes | yes |
| Webhook endpoints | 2 | unlimited | unlimited |
| SSO (Google Workspace domain, OIDC, ADFS, Entra) | no | yes | yes |
| Audit log export | no | yes | yes |
| SCIM, SIEM streaming, custom zone plugins, SLA | no | no | yes |

The price is $5 per seat and nothing else: no flat fee, no tiers, no seat minimum. One person who
wants Team features pays $5, and a five-person team pays $25 per month. That is in line with what
small teams already pay for dev tools. It is low enough to approve without a procurement process,
and high enough to cover the hosted cost per team (below). Yearly billing is $4 per seat per month, charged once a year ($48
per seat).

A merchant of record takes a fixed fee per charge on top of a percentage, which weighs most on small
monthly charges: at 5% + 50¢, one seat billed monthly loses about 15%, and the same seat billed
yearly about 6%. The console offers yearly billing first for that reason.

## Free beta

Until a payment provider is configured, the hosted service is a free beta (`payments.provider: none`,
the default):

- Every account gets the Team column, with no seat count and nothing to buy. Quotas still apply,
  because they protect the hosted service's own costs: each user gets the Team per-seat quotas
  (storage and proxy bandwidth, below), set in config.
- The console's plan page says "Free during beta" and states the planned price ($5 per seat per month
  for Team). Nothing asks for a card. There are no upgrade prompts.
- When payments are switched on, every org owner gets at least 30 days' notice by email and a
  console banner before Team features need a subscription. Until then nothing changes. Personal
  accounts stay free, and losing Team features follows "Grace and downgrade" below, so no work is
  stopped or deleted.
- The beta needs no business registration, no payment account and no tax setup. Turning payments on
  is a config change plus a provider account, not a release.

**Self-hosted** gets every row above, including the Enterprise column.

## What it costs to run the hosted service

This sets the floor for pricing and the guardrails on the free plan.

| Cost | Driver | Guardrail |
| --- | --- | --- |
| Gateway bandwidth | shell, preview, port and relayed environment-network traffic proxied through Vercel | per-org monthly proxy quota (Personal 20 GB, Team 100 GB per seat, pooled); over the quota, previews slow down and shells keep working; in-VPC or direct endpoints, and direct network paths, bypass the gateway |
| Postgres | rows per environment, ledger, events | events and ledger rows compacted after 90 days |
| Function time | API calls, cron ticks, open WebSockets | WebSocket idle timeout; ticks process bounded batches |
| Snapshot storage | hosted quota: 1 GB Personal, 25 GB per Team seat | object storage is about $0.015 to $0.023 per GB-month, so a full Team seat costs us $0.40 to $0.60 of its $5, and a full Personal account about 2 cents; light snapshots are compressed text and git data, so most accounts use a fraction; quota behaviour is in next.md section 6; BYO buckets cost us nothing |

## Entitlements

There is one checker that every gated code path calls:

```ts
interface Entitlements {
  check(subject: { userId: string; orgId?: string }, feature: Feature): Promise<Decision>;
}
type Feature = "shared_envs" | "shared_templates" | "zones" | "team_costs" | "budgets"
  | "webhooks" | "sso" | "audit_export" | "scim" | "siem" | "custom_zone_plugins";
type Decision = { allowed: true } | { allowed: false; reason: "plan" | "grace_expired"; upgradeUrl?: string };

interface Entitlements {
  limit(subject: { userId: string; orgId?: string }, quota: Quota): Promise<number>;   // Infinity when unlimited
}
type Quota = "webhook_endpoints" | "hosted_storage_bytes";
```

Quotas use the same checker. Self-hosted returns `Infinity` for every quota; it has no hosted store,
because snapshots go to the operator's own.

- `self-hosted` mode binds `AllowAll`, a constant that returns `{ allowed: true }` and never touches
  the database or the network. A unit test asserts that in this mode the billing module is never
  imported.
- `cloud` mode binds `PlanEntitlements`, which reads `subscriptions` (cached per request).
- A denial is a `HangarError` with code `plan_required` (new, not retryable). It carries the feature
  name, so the CLI and console can say "Zones are part of Team" with a link.
- Checks run at the action, not in the UI: creating a zone request, sharing an environment, adding a
  webhook, enabling SSO. The console hides what is unavailable, but the API is the gate.

## Data model

```
orgs               id, slug, name, createdAt, plan, billingEmail
org_members        orgId, userId, role (owner | admin | member), invitedAt, joinedAt, removedAt
subscriptions      orgId, paymentProvider, customerRef, subscriptionRef, status, plan, seats,
                   interval (month | year), currentPeriodEnd, cancelAtPeriodEnd, graceUntil, updatedAt
usage_events       id, orgId, kind (proxy_bytes | seat_change | ...), quantity, at
billing_webhook_events  (paymentProvider, eventId) (pk), type, receivedAt, processedAt, error
```

- `customerRef` and `subscriptionRef` are the payment provider's own ids, stored as opaque strings.
  Nothing outside the provider adapter reads them.
- A personal user has no org row. Everything they own is scoped to `userId`. Creating an org for a
  team moves nothing automatically. The user chooses which environments and templates to move into
  the org.
- `usage_events` exists for quotas and analytics, not for metered billing.

## Payment providers

```ts
interface PaymentProvider {
  kind: "none" | "paddle" | "stripe";
  checkoutUrl(org: OrgRef, plan: Plan, seats: number, interval: "month" | "year"): Promise<string>;
  portalUrl(org: OrgRef): Promise<string>;
  setSeats(sub: SubscriptionRef, seats: number): Promise<void>;     // prorated
  verifyWebhook(headers: Headers, body: Uint8Array): Promise<PaymentEvent>;
  listChangedSince(since: Date): Promise<SubscriptionState[]>;     // for reconcile
}
type PaymentEvent =
  | { type: "subscription.active" | "subscription.updated" | "subscription.canceled"; id: string; state: SubscriptionState }
  | { type: "payment.failed" | "payment.succeeded"; id: string; subscriptionRef: string };
```

Everything outside the adapter (entitlements, grace, the console) works only with `PaymentEvent` and
`SubscriptionState`, so it is the same code for every provider. Each adapter ships a fake API for
tests, like the compute providers.

- **`none`** (default): `checkoutUrl` and `portalUrl` are never called, because the console shows the
  free beta instead. No webhook route is mounted.
- **`paddle`** (first real provider): Paddle Billing.
  - **Upgrade:** the console redirects to Paddle's hosted checkout (quantity = current members,
    minimum 1, monthly or yearly). The console never loads Paddle's script, so it keeps its no-CDN
    rule. Paddle shows the price with the customer's tax, and handles VAT and sales tax.
  - **Seats:** adding or removing an org member updates the subscription item's quantity, prorated.
    It is debounced, so a bulk invite is one change. Invites that are not yet accepted do not count.
  - **Manage:** Paddle's customer portal for payment method, invoices and cancellation.
  - **Webhooks:** `POST /v1/billing/paddle`, verified with the `Paddle-Signature` HMAC and the
    endpoint secret. Paddle's subscription and transaction events map to `PaymentEvent`.
  - **Payment methods:** whatever Paddle enables for the customer's country: cards, Google Pay,
    Apple Pay, PayPal. Hangar has no code per method.
- **`stripe`** (later, if wanted): Stripe Checkout, the Customer Portal, and `POST /v1/billing/stripe`,
  mapped to the same events. Stripe is not a merchant of record, so it would also need Stripe Tax.

Common to every provider:

- Each webhook event is inserted into `billing_webhook_events` by `(paymentProvider, eventId)` first,
  so a replay does nothing.
- **Reconcile:** the `billing-sync` tick calls `listChangedSince` in case a webhook was lost.
- Changing providers later does not move existing subscriptions automatically. Each subscription
  keeps its `paymentProvider` until it renews on the new one.

## Grace and downgrade

- `payment.failed` sets `graceUntil = now + 7 days`. Everything keeps working during grace,
  and owners see a banner and get emails.
- After grace, or on cancellation at the period end, team features go **read-only**:
  - shared environments stay reachable by their owners only;
  - pending zone requests are rejected, and no new zones can be requested;
  - live zones run until their existing lifetime ends: they can shrink, not grow or be extended;
  - an org's owners and admins keep exactly what lowers cost or exposure on the environments other
    members made: see them, pause them, close their ports, revoke their share links, delete their
    snapshots, and delete them. They cannot use them (resume, connect, shells, run, open ports or
    make links, take or restore snapshots, fork): only their maker can;
  - share links and ports made through an org role stop working: a link whose maker is not the
    environment's maker answers 401 at the gateway the moment Team is gone, and `billing-sync` then
    closes, once per lapse, every port and link on the org's environments not made by their maker,
    publishing the revocations to the gateways;
  - webhook endpoints beyond Personal's quota (2) pause, and are not deleted; Personal has webhooks
    too, so the first two keep delivering;
  - SSO keeps working for sign-in, because locking people out of their own data is never the
    penalty.
- Paying again restores everything. Nothing is deleted for 90 days after cancellation, and owners can
  export (audit log, templates) at any time.

## Console

- **Billing and plan** page (`/orgs/{slug}/billing`, linked from the org page), shown only in `cloud`
  mode to org owners and admins: plan, status, seats, the renewal date, quotas, a monthly or yearly
  checkout with its total or a Manage billing button, and the invoices with their PDFs. With
  `payments.provider: none` it shows "Free during beta", the planned price, and usage against the
  quotas, with no button.
- Upgrade prompts appear at the point of use, only after a `plan_required` denial, with one line and
  one link. No nagging elsewhere.

## Tests

- **Offline suite (self-hosted):** outbound network blocked. Every `Feature` is allowed, no billing
  or payment module is loaded, no request leaves the host.
- **Beta tests:** with `payments.provider: none` in `cloud` mode, every Team feature is allowed,
  quotas are enforced, no webhook route exists, and the plan page has no checkout button.
- **Unit tests:** the entitlement matrix per plan and status, including grace and read-only
  downgrade.
- **Adapter tests against the fake Paddle API:** checkout URL, seat sync on invite and removal,
  signature failure, replay idempotency, out-of-order `updated` after `canceled`, payment failure,
  grace, downgrade, restore.
- **Paddle sandbox e2e (opt-in):** the same flows against Paddle's free sandbox, gated by env vars
  and never run in `bun run check`. It needs a Paddle sandbox account, not a business.
- **Switching on payments:** an org created during the beta keeps Team features through its notice
  period, then follows the downgrade rules without losing work.

## As built (phase 8)

Code: `apps/broker/src/billing/` (loaded only in `cloud` mode, by one dynamic import in `broker.ts`),
`apps/broker/src/broker/entitlements.ts` (the interface and `allowAll`), `packages/protocol/src/billing.ts`
(wire types) and `apps/web/app/pages/Billing.tsx`.

**Config** (`billing` in broker.yaml, read in `cloud` mode only):

```yaml
billing:
  payments:
    provider: paddle            # none (the default): the free beta
    paddle:
      environment: sandbox      # or live
      prices: { month: pri_..., year: pri_... }
      apiKeyEnv: PADDLE_API_KEY             # the key and the webhook secret come from the environment
      webhookSecretEnv: PADDLE_WEBHOOK_SECRET
      toleranceSeconds: 5       # how old a webhook's signed timestamp may be (Paddle's SDK default)
      clientToken: test_...     # Paddle.js's client-side token, for the payment link page
  requireSubscriptionFrom: 2027-03-01   # optional; never earlier than the notice, or a day already announced
  noticeDays: 30
  graceDays: 7
  plans: { team: { monthly: "5.00", yearlyPerMonth: "4.00", hostedStorageGbPerSeat: 25 }, personal: { hostedStorageGb: 1, webhookEndpoints: 2 } }
  enterpriseOrgs: [bigco]       # custom agreements: every feature, no quota, no checkout
  seatSyncDelaySeconds: 60
  syncSeconds: 300
```

Decisions:

- **Who is a seat:** every member of the org, once, whatever their role (owner, admin or member).
  People an environment is shared with from outside the org are not seats. A checkout asks for
  `max(1, members)`. Member changes are debounced by `seatSyncDelaySeconds` and applied, prorated, by
  the `billing-sync` job, which also reconciles subscriptions in case a webhook was lost.
- **The subject of a check is the org** (by slug). A personal user has no org, so in `cloud` mode
  with payments enforced they have Personal: zones need Team.
- **Status, from the org's subscription and the switch date:**

  | Status | When | Team features |
  | --- | --- | --- |
  | `beta` | `payments.provider: none` | on, nothing to buy |
  | `notice` | payments on, before `requiredFrom` | on, whatever the subscription says |
  | `active` | paid, or canceled to the period end | on |
  | `grace` | a payment failed, within `graceDays` | on |
  | `lapsed` | grace over | read-only |
  | `canceled` | the subscription ended | read-only |
  | `paused` | paused at Paddle | read-only, until it resumes |
  | `none` | never subscribed | off |
  | `enterprise` | listed in `enterpriseOrgs` | on, no quotas |

  Lapsed, canceled, paused and never-subscribed orgs are on Personal (its quotas), and the console
  says so. While a failed payment is unpaid, the view also carries `paymentFailed`: during the notice
  Team stays on (status `notice`), and the page says the payment failed, with Manage billing.
- **The notice, and exactly what protects it:**
  `requiredFrom = max(first-seen + noticeDays, latest day announced, requireSubscriptionFrom)`.
  - *First-seen* is the day this deployment started with payments on, stored in `billing_switches`.
    A restart does not move it. Starting with payments off records `off_at`; the next start with
    payments on sets first-seen to that day, so switching payments off and on again gives every
    owner `noticeDays` again.
  - *The latest day announced* is every `requiredFrom` the broker has computed (and so could have
    shown), stored as `announced_required_from`. It only moves later: a config edit that sets
    `requireSubscriptionFrom` or `noticeDays` lower cannot bring the day earlier, and the broker logs
    a warning that the setting is sooner than the day already announced.
  - `requireSubscriptionFrom` can only push the day later.
  - Not protected: an operator editing `billing_switches` by hand.
- **Denials** are `plan_required`, HTTP 402, not retryable, with a message that names the org and
  who can subscribe, and a link to the org's billing page.
- **Gated in phase 8:** sharing through an org (`shared_envs`: a lapsed org's shares reach their
  owners only, and its owners' and admins' org role keeps only the cost- and exposure-lowering
  actions listed under Grace and downgrade on environments others made), zone requests and approvals, and growing or extending a live zone. The other features in the table are gated by the
  phases that build them, through the same `entitlements.check`.
- **Routes:** `GET /v1/orgs/{id}/billing`, `POST …/billing:checkout`, `POST …/billing:portal`,
  `GET …/billing/invoices` and `GET …/billing/invoices/{id}` (a PDF link), for the org's owners and
  admins (API tokens need the `admin` scope); they are 404 outside `cloud` mode. `POST /v1/billing/paddle`
  is unauthenticated but for the `Paddle-Signature` HMAC, compared in constant time, with the signed
  timestamp within `toleranceSeconds`.
- **Webhooks** are recorded in `billing_webhook_events` by event id and applied in the same
  transaction, under the subscription row's lock, so a replay answers `{ ok: true, duplicate: true }`
  and concurrent events apply one by one. Events older than the subscription's last applied
  `occurred_at` change nothing; an event without `updated_at` is taken as of its `occurred_at`. The
  first failed payment sets grace; later failures never move it. A payment for a subscription not
  recorded yet is kept pending, and the `billing-sync` reconcile applies it once it is.
- **Which org a subscription is for.** Custom data is the buyer's to set (Paddle.js takes it with
  the public client-side token), so it never decides. A checkout records its transaction in
  `billing_checkouts`; a subscription is bound to an org only through one of those: the
  `transaction_id` of `subscription.created`, or, for other events and the reconcile, the
  subscription's transactions at Paddle. Then:
  - a recorded binding (by subscription id) always wins;
  - a live subscription is never replaced by another; a second one is not recorded;
  - a subscription is bound only if at least one of its items is at a configured Team price;
    otherwise it is a `price-mismatch` conflict;
  - an org has one open checkout at a time, and it belongs to the admin who opened it: a second
    request by that admin for the same period within `CHECKOUT_TTL_MS` (a day) gets the same link;
    any other request (the other period, another admin, an older link) cancels the open transaction
    at Paddle first. `billing-sync` cancels open checkouts older than a day, and those whose admin has
    left the org or stopped being an owner or admin. The member change itself tries that at once, but
    never fails for it: a removal or a demotion that is done answers 200, and what it could not close
    (the org's checkout lock busy, Paddle unreachable) is left to `billing-sync`; one by someone who
    opened no checkout does not touch the lock. Once a checkout is recorded, its admin's role is read
    again: one removed or demoted while Paddle answered (the member change found no checkout of theirs
    yet) is refused 403, and the checkout is canceled at Paddle. A checkout is serialized per org by a
    row in `billing_checkout_locks` (stale after a minute), not by holding the org row's lock across
    the call to Paddle. Each holder releases it by a random token of its own, never by its date, so no
    clock skew between brokers can leave it held. A lock dated ahead of a broker's clock counts as
    taken when that broker first sees it, and goes stale a minute later; the row is never rewritten;
  - an unknown status keeps the recorded one.

  Each case that does not fit (no Hangar checkout, custom data naming another org, a second
  subscription, an org deleted since, a price that is not Team's, an unknown status) is kept once
  per kind and subscription in `billing_conflicts` (a unique index), logged as a warning with its
  kind only, and the webhook is answered 200 so Paddle does not retry it.
- **Operator path for conflicts.** Operator admins (not org admins) list, bind and resolve them:

  ```sh
  hangar admin billing conflicts [--all] [--json]   # GET  /v1/billing/conflicts[?all=true]
  hangar admin billing bind <subscription> <org>    # POST /v1/billing/subscriptions/{id}:bind {"org": "..."}
  hangar admin billing resolve <conflict>           # POST /v1/billing/conflicts/{id}:resolve
  ```

  `bind` asks Paddle for the subscription first and binds it only if it is live, at a Team price,
  not bound to another org, not made by a checkout Hangar opened for another org (whose webhooks
  may be late), its custom data not naming another org of this Hangar's, and the org has no live
  subscription of its own; then, under the org's checkout lock, it cancels the org's other open
  checkouts at Paddle (one paid meanwhile refuses the bind: the org's own purchase stands), applies
  its state, closes the org's checkout that made it if there is one, and marks the subscription's
  conflicts resolved. `resolve` marks one conflict
  resolved (`resolved_at`, `resolved_by`) after the operator handled it by hand (a refund, a cancel
  in Paddle's dashboard). Both are audited; the bind's audit entry names the subscription by an
  opaque id of Hangar's (`sub-` and a keyed hash), never Paddle's. The routes are 404 without a payment provider and 403 for anyone
  but an operator admin. A transaction Hangar recorded is found from the subscription even when its
  custom data names no org.
- **Org deletion** is refused while a subscription is live; the owner cancels it first. An open
  checkout is canceled at Paddle as the org is deleted; if Paddle refuses because it was just paid
  (`transaction_immutable`), the delete answers 409 "this org's checkout has just been paid" and the
  owner cancels the subscription under Manage billing before deleting again. Once the checkouts are
  closed, the delete reads the org's subscription again, so one whose webhook bound it meanwhile
  refuses the delete the same way. A subscription that still arrives for a deleted org, or that a
  webhook bound in the moment the org was being deleted, is a `deleted-org` conflict: it is
  canceled at Paddle at once and its payments are refunded in full (Paddle adjustments).
  `billing-sync` also looks for live subscriptions recorded for deleted orgs each run, and treats
  them the same way, one at a time: a Paddle error on one is logged in that subscription's own
  telemetry context (its id scrubbed) and the others go on. The seats step leaves deleted orgs'
  subscriptions to it. Only completed transactions (every page of them) are refunded, each asked
  once: one Paddle already has a refund for (an earlier try whose answer was lost) is read, not
  asked again. A refund asked is not a refund made: Paddle approves or rejects it afterwards, so the
  conflict says "refund requested" until Paddle's `adjustment.updated` webhook (or `billing-sync`,
  which reads open ones again for a week) says it was approved ("refunded in full") or rejected
  ("refund rejected by the provider ... refund it by hand"; not asked again). A transaction support
  refunded in part before is noted "partly refunded by support before ... refund the rest by hand"
  rather than asked in full. A refusal of one transaction is kept (and never asked again) and the
  others go on; the outcome is kept on the conflict (`refund`), naming each transaction with where
  its refund stands or Paddle's code, for the operator to finish by hand. An outage (a 5xx, a 429,
  no answer), or nothing paid yet, records nothing, and `billing-sync` tries again for a week.
- **Pay page** content security policy: Paddle.js from `cdn.paddle.com` (and the page's one nonced
  script), Paddle's checkout frame, requests and images on `*.paddle.com`, and styles from
  `cdn.paddle.com` and `sandbox-cdn.paddle.com` (Paddle.js injects its stylesheet from the CDN of
  the environment it runs in).
- **Turning payments on** (Paddle): create the two prices and the notification destination
  (`/v1/billing/paddle`, its secret in `PADDLE_WEBHOOK_SECRET`) and an API key (`PADDLE_API_KEY`);
  create a client-side token for `clientToken`; set Checkout settings' default payment link to this
  Hangar's `https://<host>/v1/billing/paddle/pay`, and add the host to Paddle's approved domains
  (Paddle reviews it for live accounts; sandbox approves it at once). That page loads Paddle.js
  from `cdn.paddle.com` and opens the `_ptxn` transaction a checkout made, under its own content
  security policy; the console's stays as strict as it is. It is not found without Paddle, so never
  in self-hosted mode.
- **Paddle HTTP** goes through the broker's SSRF guard (`checkedRequest`). Paddle ids, names,
  emails, addresses and amounts never reach logs, traces or metrics; the leak test covers every
  billing path.
- **Self-hosted** binds `allowAll` and never imports `billing/`. The offline test runs a self-hosted
  broker configured with live Paddle settings, blocks every non-loopback socket, DNS lookup and
  fetch, and checks that nothing tried to leave and every feature was allowed.

Not built in phase 8: the owner emails (there is no mailer yet; the console and the 402s carry the
notice), `usage_events` and the proxy quota, upgrade prompts in the console at the point of use (the
API's 402 message carries the link), and the Stripe adapter.

## Open questions

- Conflicts have a CLI and routes but no console page or alert: an operator learns of them from the
  warning in the logs or by listing them.
- A Team price removed later from a bound subscription is not re-checked: the price check is made
  only when a subscription is first bound.
- The Team-loss cut scans every org with live environments on each `billing-sync` run; fine at
  today's scale, an index on lapses would be needed for many orgs.
- A port closed by a user (not by the Team-loss cut) drops its links by cascade without publishing
  link revocations; gateways learn of it only through the port's own close (pre-existing, phase 6).
