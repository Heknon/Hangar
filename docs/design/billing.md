# Design: plans, entitlements and billing

Status: draft. Part of [next.md](next.md), phase 8.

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
and high enough to cover the hosted cost per team (below). Annual billing is $4 per seat per month.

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
  - live zones run until their existing lifetime ends;
  - webhooks pause, and are not deleted;
  - SSO keeps working for sign-in, because locking people out of their own data is never the
    penalty.
- Paying again restores everything. Nothing is deleted for 90 days after cancellation, and owners can
  export (audit log, templates) at any time.

## Console

- **Billing and plan** page, shown only in `cloud` mode to org owners and admins: plan, seats, next
  invoice, a checkout or manage button, proxy usage against the quota, and grace status. With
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
  and never run in `pnpm check`. It needs a Paddle sandbox account, not a business.
- **Switching on payments:** an org created during the beta keeps Team features through its notice
  period, then follows the downgrade rules without losing work.

## Open questions

- Whether yearly Team billing stays at $4 per seat per month, or is $5 per seat charged once a year.
