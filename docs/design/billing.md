# Design: plans, entitlements and billing

Status: draft. Part of [next.md](next.md), phase 8.

## Principles

- **Self-hosted is the whole product, free.** MIT, no license key, no seat limit, no feature gated,
  and no call to Stripe or any billing API. Billing code is not even loaded unless
  `HANGAR_MODE=cloud`.
- **The hosted service charges for teams, not for usage.** Nobody pays per session, per environment
  or per hour of compute. Compute runs in the customer's own cloud (BYOC) and they pay that provider
  directly. Hangar adds no markup.
- **Personal use is free.** One person gets the full developer product. The paid line falls on
  collaboration and governance: things a team needs and an individual does not.
- **Losing a paid plan never breaks running work.** Team features stop accepting new actions. They
  never stop, delete or lock existing environments.

## Plans (cloud mode)

Prices are config (`billing.plans` in broker.yaml, mirrored to Stripe prices), so they can change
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
small teams already pay for dev tools. It is low enough to approve without a procurement process, and high enough to cover the
hosted cost per team (below). Annual billing is $4 per seat per month.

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
subscriptions      orgId, stripeCustomerId, stripeSubscriptionId, status, plan, seats,
                   currentPeriodEnd, cancelAtPeriodEnd, graceUntil, updatedAt
usage_events       id, orgId, kind (proxy_bytes | seat_change | ...), quantity, at
billing_webhook_events  stripeEventId (pk), type, receivedAt, processedAt, error
```

- A personal user has no org row. Everything they own is scoped to `userId`. Creating an org for a
  team moves nothing automatically. The user chooses which environments and templates to move into
  the org.
- `usage_events` exists for quotas and analytics, not for metered billing.

## Stripe flows

- **Upgrade:** the console sends the user to Stripe Checkout (subscription mode, quantity = current
  members, minimum 1). `checkout.session.completed` creates the `subscriptions` row.
- **Seats:** adding or removing an org member updates the subscription quantity, prorated. It is
  debounced, so a bulk invite is one change. Invites that are not yet accepted do not count.
- **Manage:** Stripe Customer Portal for payment method, invoices and cancellation.
- **Webhooks:** `POST /v1/billing/stripe`. The signature is verified with the endpoint secret. Each
  event is inserted into `billing_webhook_events` by `stripeEventId` first, so a replay does nothing.
  Handled events: `checkout.session.completed`, `customer.subscription.updated`,
  `customer.subscription.deleted`, `invoice.payment_failed`, `invoice.paid`.
- **Reconcile:** the `billing-sync` tick pulls subscriptions that changed since the last sync, in
  case a webhook was lost.

## Grace and downgrade

- `invoice.payment_failed` sets `graceUntil = now + 7 days`. Everything keeps working during grace,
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

- **Billing & Plan** page, shown only in `cloud` mode to org owners and admins: plan, seats, next
  invoice, a Checkout or Portal button, proxy usage against the quota, and grace status.
- Upgrade prompts appear at the point of use, only after a `plan_required` denial, with one line and
  one link. No nagging elsewhere.

## Tests

- **Offline suite (self-hosted):** outbound network blocked. Every `Feature` is allowed, no Stripe
  module is loaded, no request leaves the host.
- **Unit tests:** the entitlement matrix per plan and status, including grace and read-only
  downgrade.
- **Webhook tests:** signature failure, replay idempotency, out-of-order `updated` after `deleted`.
- **Stripe test-mode e2e (opt-in):** checkout, seat sync on invite and removal, payment failure,
  grace, downgrade, restore.

## Open questions

None right now.
