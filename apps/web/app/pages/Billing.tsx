import { useState, type ReactNode } from "react";
import type { BillingInterval, BillingInvoice, BillingStatus, BillingView } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Link } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Button, Callout, cx, Empty, ErrorState, Loading, Segmented, useToast } from "../components/ui.tsx";

/**
 * An org's plan, seats and invoices (billing.md), on the hosted service only. Hangar never sees a card: subscribing
 * and changing the card, the address or the plan happen on Paddle's own pages, which this page sends you to.
 */
export function BillingPage({ slug }: { slug: string }) {
  const view = useResource(() => api.billing.get(slug), [slug]);
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="crumbs">
            <Link href="/orgs">Orgs</Link> <Icon name="chevronRight" size={12} /> <Link href={`/orgs/${encodeURIComponent(slug)}`}>{slug}</Link> <Icon name="chevronRight" size={12} /> Billing
          </p>
          <h1>Billing</h1>
          <p className="page-description">The plan {slug} is on, what it costs and who counts as a seat.</p>
        </div>
      </header>
      {view.error !== undefined && !view.data ? (
        <ErrorState error={view.error} onRetry={view.reload} />
      ) : !view.data ? (
        <Loading label="Loading the plan" />
      ) : (
        <>
          <PlanSection view={view.data} />
          {view.data.subscription && <Invoices slug={slug} />}
        </>
      )}
    </div>
  );
}

const STATUS: Record<BillingStatus, { word: string; tone: "ok" | "warn" | "bad" | "muted" }> = {
  beta: { word: "Free beta", tone: "ok" },
  notice: { word: "Notice period", tone: "warn" },
  active: { word: "Active", tone: "ok" },
  grace: { word: "Payment failed", tone: "warn" },
  lapsed: { word: "Read-only", tone: "bad" },
  canceled: { word: "Canceled", tone: "muted" },
  paused: { word: "Paused", tone: "muted" },
  none: { word: "Not subscribed", tone: "muted" },
  enterprise: { word: "Enterprise agreement", tone: "ok" },
};

export function BillingState({ status }: { status: BillingStatus }) {
  const { word, tone } = STATUS[status];
  return (
    <span className={cx("state", `tone-${tone}`)}>
      <span className="dot" aria-hidden="true" />
      <span className="state-name state-words">{word}</span>
    </span>
  );
}

const cents = (decimal: string) => Math.round(Number.parseFloat(decimal) * 100);
/** Whole amounts in prices ("$5"); invoices always show the cents ("$6.00"), as Paddle's PDF does. */
const money = (amountCents: number, currency: string, exact = false) => new Intl.NumberFormat("en", { style: "currency", currency, minimumFractionDigits: exact || amountCents % 100 ? 2 : 0 }).format(amountCents / 100);
const day = (iso: string | undefined) => (iso ? new Intl.DateTimeFormat("en", { day: "numeric", month: "long", year: "numeric" }).format(new Date(iso)) : "");
/** "Dec 3, 2026": keeps an invoice row to one line on a phone. */
const shortDay = (iso: string) => new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));
const GB = 1024 ** 3;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function PlanSection({ view }: { view: BillingView }) {
  const { price, seats, subscription } = view;
  const month = money(cents(price.monthly), price.currency);
  const yearly = money(cents(price.yearlyPerMonth), price.currency);
  // The plan in force: a lapsed, paused or canceled subscription leaves the org on Personal until it is paid again.
  const planName = view.plan === "team" ? "Team" : view.plan === "enterprise" ? "Enterprise" : "Personal";
  return (
    <section className="settings-section stack-sm" aria-labelledby="plan-title">
      <header className="card-head">
        <div>
          <h2 id="plan-title" className="section-title">
            Plan
          </h2>
          <p className="muted small">Every member counts as one seat, whatever their role. People you share with outside the org are not seats.</p>
        </div>
      </header>
      <dl className="facts">
        <dt>Plan</dt>
        <dd>{planName}</dd>
        <dt>Status</dt>
        <dd>
          <BillingState status={view.status} />
        </dd>
        <dt>Price</dt>
        <dd>{view.status === "enterprise" ? "Set by your agreement" : view.payments === "none" ? `Free during the beta. Team will be ${month} per seat a month, or ${yearly} per seat a month billed yearly.` : `${month} per seat a month, or ${yearly} per seat a month billed yearly`}</dd>
        <dt>Seats</dt>
        <dd>
          {plural(seats.members, "member")}
          {seats.billed !== undefined && seats.billed !== seats.members && <span className="muted small">{plural(seats.billed, "seat")} billed until the next sync, a few minutes after a change</span>}
        </dd>
        {subscription?.currentPeriodEnd && (view.status === "active" || view.status === "notice") && (
          <>
            <dt>{subscription.cancelAtPeriodEnd ? "Ends" : "Renews"}</dt>
            <dd>
              {day(subscription.currentPeriodEnd)}, {subscription.interval === "year" ? "billed yearly" : "billed monthly"}
            </dd>
          </>
        )}
        <dt>Storage</dt>
        <dd>{view.quotas.hostedStorageBytes === null ? "Unlimited hosted storage" : `${Math.round(view.quotas.hostedStorageBytes / GB)} GB of hosted storage, shared by the org`}</dd>
        <dt>Webhooks</dt>
        <dd>{view.quotas.webhookEndpoints === null ? "Unlimited endpoints" : plural(view.quotas.webhookEndpoints, "endpoint")}</dd>
      </dl>
      <StatusNote view={view} />
      <Actions view={view} />
    </section>
  );
}

/** What the status means for the org, and what to do about it. */
function StatusNote({ view }: { view: BillingView }): ReactNode {
  const until = day(view.requiredFrom);
  switch (view.status) {
    case "beta":
      return (
        <Callout tone="info" title="Nothing to pay">
          <p>Every org has Team while Hangar is in beta. Owners get at least 30 days' notice, here, before a subscription is needed.</p>
        </Callout>
      );
    case "notice":
      // Subscribed, with a payment that failed: the card is what to fix, not a subscription to start.
      if (view.paymentFailed)
        return (
          <Callout tone="warn" title="The last payment did not go through">
            <p>Everything keeps working until {until}, when Team needs a paid subscription. Update the card under Manage billing; Paddle retries the payment.</p>
          </Callout>
        );
      return (
        <Callout tone="warn" title={`Team needs a subscription from ${until}`}>
          <p>
            {view.actions.checkout
              ? "Until then everything keeps working. Subscribe before that day to keep sharing, zones and the other Team features; otherwise they become read-only."
              : "Until then everything keeps working. From that day, sharing, zones and the other Team features need the subscription to be active again; see Manage billing."}
          </p>
        </Callout>
      );
    case "grace":
      return (
        <Callout tone="warn" title="The last payment did not go through">
          <p>Team keeps working until {day(view.subscription?.graceUntil)}. Update the card under Manage billing; Paddle retries the payment.</p>
        </Callout>
      );
    case "lapsed":
      return (
        <Callout tone="bad" title="Team features are read-only">
          <p>The payment's grace period has ended. Environments shared through the org reach their owners only, and new shares and zones are refused. Update the card under Manage billing and everything comes back as it was.</p>
        </Callout>
      );
    case "paused":
      return (
        <Callout tone="info" title="The subscription is paused">
          <p>Team features are read-only while it is paused, and the org is on Personal. Nothing was deleted: resume it under Manage billing and they come back as they were.</p>
        </Callout>
      );
    case "canceled":
      return (
        <Callout tone="info" title="The subscription has ended">
          <p>Team features are read-only. Nothing was deleted: subscribe again and they come back as they were.</p>
        </Callout>
      );
    case "none":
      return (
        <Callout tone="info" title="On Personal">
          <p>Sharing through the org, zones and the other Team features need a subscription.</p>
        </Callout>
      );
    case "enterprise":
      return (
        <Callout tone="info" title="Billed under your agreement">
          <p>Every feature is on and nothing is limited. Your account contact handles changes.</p>
        </Callout>
      );
    default:
      return view.subscription?.cancelAtPeriodEnd ? (
        <Callout tone="info" title={`Ends on ${day(view.subscription.currentPeriodEnd)}`}>
          <p>The subscription was canceled and runs to the end of the period. To keep Team, resume it under Manage billing.</p>
        </Callout>
      ) : null;
  }
}

function Actions({ view }: { view: BillingView }) {
  const toast = useToast();
  const [interval, setPeriod] = useState<BillingInterval>("year");
  const [busy, setBusy] = useState<"checkout" | "portal">();
  const go = async (which: "checkout" | "portal") => {
    setBusy(which);
    try {
      const { url } = which === "checkout" ? await api.billing.checkout(view.org, interval) : await api.billing.portal(view.org);
      window.location.assign(url);
    } catch (error) {
      toast.error(error);
      setBusy(undefined);
    }
  };
  if (!view.actions.checkout && !view.actions.portal) return null;
  const seats = Math.max(1, view.seats.members);
  const perMonth = cents(interval === "year" ? view.price.yearlyPerMonth : view.price.monthly);
  const total = money(perMonth * seats * (interval === "year" ? 12 : 1), view.price.currency);
  return (
    <div className="billing-actions stack-sm">
      {view.actions.checkout && (
        <>
          <Segmented
            label="Billing period"
            value={interval}
            onChange={setPeriod}
            options={[
              { value: "year", label: "Yearly" },
              { value: "month", label: "Monthly" },
            ]}
          />
          <p className="billing-total">
            {plural(seats, "seat")} at {money(perMonth, view.price.currency)} a month{interval === "year" ? ", billed yearly" : ""}: <strong>{total}</strong> {interval === "year" ? "a year" : "a month"}, plus tax where it applies.
          </p>
        </>
      )}
      <div className="billing-buttons">
        {view.actions.checkout && (
          <Button variant="primary" busy={busy === "checkout"} onClick={() => go("checkout")}>
            Subscribe
          </Button>
        )}
        {view.actions.portal && (
          <Button variant={view.actions.checkout ? "secondary" : "primary"} icon="external" busy={busy === "portal"} onClick={() => go("portal")}>
            Manage billing
          </Button>
        )}
      </div>
      <p className="muted small">{view.actions.checkout ? "You pay on Paddle's checkout page; Paddle is the seller and handles tax and receipts." : "Change the card, the billing address or the period, or cancel, on Paddle's page."}</p>
    </div>
  );
}

const INVOICE_STATUS: Record<BillingInvoice["status"], { word: string; tone: "ok" | "warn" | "bad" | "muted" }> = {
  paid: { word: "Paid", tone: "ok" },
  due: { word: "Due", tone: "warn" },
  past_due: { word: "Past due", tone: "bad" },
  canceled: { word: "Canceled", tone: "muted" },
  refunded: { word: "Refunded", tone: "muted" },
};

function Invoices({ slug }: { slug: string }) {
  const list = useResource(() => api.billing.invoices(slug), [slug]);
  const toast = useToast();
  const [opening, setOpening] = useState<string>();
  const open = async (id: string) => {
    setOpening(id);
    try {
      window.open((await api.billing.invoice(slug, id)).url, "_blank", "noopener");
    } catch (error) {
      toast.error(error);
    } finally {
      setOpening(undefined);
    }
  };
  return (
    <section className="settings-section stack-sm" aria-labelledby="invoices-title">
      <header className="card-head">
        <div>
          <h2 id="invoices-title" className="section-title">
            Invoices
          </h2>
          <p className="muted small">Issued by Paddle, newest first.</p>
        </div>
      </header>
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading label="Loading invoices" />
      ) : list.data.length === 0 ? (
        <Empty title="No invoices yet">
          <p>Paddle has not issued one for this subscription yet; they appear here as it does.</p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((invoice) => (
                <tr key={invoice.id}>
                  <td className="nowrap">{shortDay(invoice.billedAt)}</td>
                  <td className="num">{money(cents(invoice.total), invoice.currency, true)}</td>
                  <td>
                    <span className={cx("state", `tone-${INVOICE_STATUS[invoice.status].tone}`)}>
                      <span className="dot" aria-hidden="true" />
                      <span className="state-name state-words">{INVOICE_STATUS[invoice.status].word}</span>
                    </span>
                  </td>
                  <td className="row-actions">
                    <Button size="sm" variant="ghost" icon="external" busy={opening === invoice.id} onClick={() => open(invoice.id)}>
                      PDF
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
