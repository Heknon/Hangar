import { useId, useState, type FormEvent } from "react";
import { WEBHOOK_EVENTS, type Org, type Webhook, type WebhookDelivery, type WebhookEventType } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Icon } from "../components/icons.tsx";
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  CodeBlock,
  Dialog,
  Empty,
  ErrorState,
  Field,
  Loading,
  OverflowMenu,
  PageHeader,
  SecretValue,
  Select,
  TextInput,
  useConfirm,
  useToast,
} from "../components/ui.tsx";

/** The events, grouped the way people pick them. */
export const EVENT_GROUPS: { label: string; events: WebhookEventType[] }[] = [
  { label: "Environments", events: WEBHOOK_EVENTS.filter((e) => e.startsWith("env.")) },
  { label: "Zones and network", events: WEBHOOK_EVENTS.filter((e) => e.startsWith("zone.") || e.startsWith("network.")) },
  { label: "Budgets and storage", events: WEBHOOK_EVENTS.filter((e) => e.startsWith("budget.") || e.startsWith("storage.")) },
];

const ERROR_TEXT: Record<NonNullable<WebhookDelivery["error"]>, string> = {
  status: "answered",
  refused: "address refused",
  timeout: "timed out",
  "no-answer": "no answer",
};

/** What a delivery came to, in a few words: "delivered 204", "failed: answered 503", "retrying: timed out". */
export function deliveryOutcome(delivery: Pick<WebhookDelivery, "state" | "statusCode" | "error">): string {
  const status = delivery.statusCode ? ` ${delivery.statusCode}` : "";
  if (delivery.state === "delivered") return `delivered${status}`;
  const why = delivery.error ? `${ERROR_TEXT[delivery.error]}${delivery.error === "status" ? status : ""}` : "not sent yet";
  return `${delivery.state === "failed" ? "failed" : "retrying"}: ${why}`;
}

const tone = (state: WebhookDelivery["state"]) => (state === "delivered" ? "ok" : state === "failed" ? "bad" : "warn");

/** The first few events, then how many more. */
function eventSummary(events: string[], shown = 3): string {
  return events.length <= shown ? events.join(", ") : `${events.slice(0, shown).join(", ")} +${events.length - shown}`;
}

/**
 * The console's notice when Hangar paused webhooks itself (their deliveries kept failing, or the admin who made an
 * org's left): no email is sent, so this page says so, and each row says why.
 */
export function PausedNotice({ hooks }: { hooks: Webhook[] }) {
  const paused = hooks.filter((hook) => hook.paused);
  if (!paused.length) return null;
  const failing = paused.filter((hook) => hook.paused!.reason === "failing").length;
  return (
    <Callout tone="warn" title={paused.length === 1 ? "Hangar paused a webhook" : `Hangar paused ${paused.length} webhooks`}>
      {failing ? `${failing === paused.length ? "Its" : "Some"} deliveries kept failing. ` : ""}
      Nothing is sent to {paused.length === 1 ? "it" : "them"} until enabled again; why is under each below.
    </Callout>
  );
}

export interface WebhookRowActions {
  onTest: (hook: Webhook) => void;
  onDeliveries: (hook: Webhook) => void;
  onRotate: (hook: Webhook) => void;
  onToggle: (hook: Webhook) => void;
  onRemove: (hook: Webhook) => void;
}

export function WebhookTable({ hooks, now, testing, ...actions }: { hooks: Webhook[]; now: number; testing?: string | undefined } & WebhookRowActions) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Webhook</th>
            <th scope="col" className="hide-sm">
              Events
            </th>
            <th scope="col" className="hide-md">
              Owner
            </th>
            <th scope="col" className="hide-sm">
              Last delivery
            </th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {hooks.map((hook) => (
            <tr key={hook.id}>
              <td className="webhook-cell">
                <button type="button" className="link-button cell-main mono webhook-url" onClick={() => actions.onDeliveries(hook)} title={hook.url}>
                  {hook.url}
                </button>
                <div className="cell-sub">
                  <span className="mono">{hook.id}</span>
                  {hook.description ? ` · ${hook.description}` : ""}
                  {!hook.enabled && (
                    <>
                      {" "}
                      <Badge tone={hook.paused ? "warn" : "muted"}>Paused</Badge>
                    </>
                  )}
                </div>
                {hook.paused && <div className="cell-sub webhook-paused">{hook.paused.message}</div>}
                {hook.previousSecretExpiresAt && <div className="cell-sub">The old secret signs too until {absoluteTime(hook.previousSecretExpiresAt)}.</div>}
                <div className="show-sm cell-sub">
                  {eventSummary(hook.events, 2)}
                  {" · "}
                  <LastDelivery hook={hook} now={now} />
                </div>
              </td>
              <td className="hide-sm small" title={hook.events.join(", ")}>
                {eventSummary(hook.events)}
              </td>
              <td className="hide-md small nowrap">
                {hook.org ? <>org {hook.org}</> : hook.owner}
                {hook.org && hook.createdBy ? <div className="cell-sub">by {hook.createdBy}</div> : null}
              </td>
              <td className="hide-sm nowrap">
                <LastDelivery hook={hook} now={now} />
              </td>
              <td className="row-actions">
                <div className="actions">
                  <Button size="sm" busy={testing === hook.id} onClick={() => actions.onTest(hook)} aria-label={`Send a test event to ${hook.id}`}>
                    Test
                  </Button>
                  <OverflowMenu
                    label={`More for ${hook.id}`}
                    actions={[
                      { label: "Deliveries", hint: "The last 30 days, with redelivery", onSelect: () => actions.onDeliveries(hook) },
                      { label: "Rotate secret", hint: "A new secret; the old one signs too for a while", onSelect: () => actions.onRotate(hook) },
                      hook.enabled
                        ? { label: "Pause", hint: "No deliveries until resumed", onSelect: () => actions.onToggle(hook) }
                        : { label: "Resume", onSelect: () => actions.onToggle(hook) },
                      { label: "Remove", danger: true, onSelect: () => actions.onRemove(hook) },
                    ]}
                  />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LastDelivery({ hook, now }: { hook: Webhook; now: number }) {
  const last = hook.lastDelivery;
  if (!last) return <span className="muted small">No deliveries yet</span>;
  return (
    <span title={absoluteTime(last.at)}>
      <Badge tone={tone(last.state)}>{`${last.state === "pending" ? "retrying" : last.state}${last.statusCode ? ` ${last.statusCode}` : ""}`}</Badge>
      <span className="muted small"> {relativeTime(last.at, now)}</span>
    </span>
  );
}

export function DeliveryList({ deliveries, now, sending, onRedeliver }: { deliveries: WebhookDelivery[]; now: number; sending?: string | undefined; onRedeliver: (delivery: WebhookDelivery) => void }) {
  if (!deliveries.length) return <p className="muted">No deliveries yet. Send a test event to see one here.</p>;
  return (
    <ul className="delivery-list">
      {deliveries.map((delivery) => (
        <li key={delivery.id} className="delivery">
          <div className="delivery-main">
            <span className="mono">{delivery.type}</span>
            <Badge tone={tone(delivery.state)}>{deliveryOutcome(delivery)}</Badge>
          </div>
          <div className="cell-sub">
            <span className="mono">{delivery.id}</span>
            {` · ${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"}`}
            {delivery.durationMs !== undefined ? ` · ${delivery.durationMs} ms` : ""}
            {" · "}
            <span title={absoluteTime(delivery.lastAttemptAt ?? delivery.createdAt)}>{relativeTime(delivery.lastAttemptAt ?? delivery.createdAt, now)}</span>
            {delivery.state === "pending" && delivery.nextAttemptAt ? ` · next try ${relativeTime(delivery.nextAttemptAt, now)}` : ""}
          </div>
          {/* A test is not sent again (the broker refuses); the hook's Test button sends a new one. */}
          {delivery.state !== "delivered" && delivery.type !== "webhook.test" && (
            <Button size="sm" busy={sending === delivery.id} onClick={() => onRedeliver(delivery)} aria-label={`Send ${delivery.id} again`}>
              Send again
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function DeliveriesDrawer({ hook, onClose, onDelivered }: { hook: Webhook | undefined; onClose: () => void; onDelivered: (hook: Webhook, delivery: WebhookDelivery) => void }) {
  const deliveries = useResource(() => (hook ? api.webhooks.deliveries(hook.id) : Promise.resolve([])), [hook?.id]);
  const now = useNow(30_000);
  const toast = useToast();
  const [sending, setSending] = useState<string>();
  const redeliver = async (delivery: WebhookDelivery) => {
    if (!hook) return;
    setSending(delivery.id);
    try {
      const sent = await api.webhooks.redeliver(hook.id, delivery.id);
      deliveries.set((all = []) => all.map((each) => (each.id === sent.id ? sent : each)));
      onDelivered(hook, sent);
      if (sent.state === "delivered") toast.ok(`${sent.id} ${deliveryOutcome(sent)}`);
      else toast.error(new Error(`${sent.id} ${deliveryOutcome(sent)}`));
    } catch (error) {
      toast.error(error);
    } finally {
      setSending(undefined);
    }
  };
  return (
    <Dialog open={!!hook} onClose={onClose} variant="drawer" size="lg" title="Deliveries" description={hook ? <span className="mono">{hook.url}</span> : undefined}>
      {deliveries.error !== undefined && !deliveries.data ? (
        <ErrorState error={deliveries.error} onRetry={deliveries.reload} />
      ) : !deliveries.data ? (
        <Loading />
      ) : (
        <div className="stack-sm">
          <DeliveryList deliveries={deliveries.data} now={now} sending={sending} onRedeliver={redeliver} />
          <p className="muted small">An event that does not get through is retried with backoff for about a day; a test is sent once. The log keeps 30 days.</p>
        </div>
      )}
    </Dialog>
  );
}

/** The secret, shown once, with how a receiver checks it. */
function SecretShown({ secret }: { secret: string }) {
  return (
    <div className="stack-sm">
      <SecretValue value={secret} label="Signing secret" />
      <p className="small">
        Each delivery carries an <code>X-Hangar-Signature</code> header: an HMAC-SHA256 of its time and body, keyed with this secret. Check it before trusting the body, as the SDK does:
      </p>
      <CodeBlock code={`import { verifyWebhook } from "@hangar/sdk";\nconst event = verifyWebhook({ secret, signature, body });`} label="Copy example" wrap />
      <Callout tone="warn">Hangar does not show this secret again. Rotate it if it leaks.</Callout>
    </div>
  );
}

export function CreateWebhookDialog({ open, orgs, onClose, onCreated }: { open: boolean; orgs: Org[]; onClose: () => void; onCreated: (hook: Webhook) => void }) {
  const id = useId();
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<WebhookEventType[]>(["env.ready", "env.failed"]);
  const [org, setOrg] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [secret, setSecret] = useState<string>();
  const managed = orgs.filter((each) => each.role !== "member");
  const close = () => {
    setSecret(undefined);
    setUrl("");
    setDescription("");
    setError(undefined);
    onClose();
  };
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const { secret: shown, ...hook } = await api.webhooks.create({ url: url.trim(), events, ...(org ? { org } : {}), ...(description.trim() ? { description: description.trim() } : {}) });
      setSecret(shown);
      onCreated(hook);
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (event: WebhookEventType, on: boolean) => setEvents((all) => (on ? [...all, event] : all.filter((each) => each !== event)));
  return (
    <Dialog
      open={open}
      onClose={close}
      title={secret ? "Copy the signing secret now" : "New webhook"}
      description={secret ? "Your receiver checks every delivery with it." : "Hangar POSTs a signed JSON event to this URL when one of the events happens."}
      size="md"
      footer={
        secret ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" busy={busy} disabled={!url.trim() || !events.length} onClick={() => submit()}>
              Add webhook
            </Button>
          </>
        )
      }
    >
      {secret ? (
        <SecretShown secret={secret} />
      ) : (
        <form onSubmit={submit} className="stack-sm">
          <Field label="URL" htmlFor={`${id}-u`} error={error?.path === "url" ? error.message : undefined} hint="http or https; the broker refuses private addresses unless its operator allows them">
            <TextInput id={`${id}-u`} className="mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://ci.example.com/hangar" autoFocus />
          </Field>
          <fieldset className="fieldset stack-xs">
            <legend className="field-label">Events</legend>
            {EVENT_GROUPS.map((group) => (
              <div key={group.label} className="stack-xs">
                <div className="small muted">{group.label}</div>
                <div className="scope-grid event-grid">
                  {group.events.map((event) => (
                    <Checkbox key={event} label={<span className="mono">{event}</span>} checked={events.includes(event)} onChange={(on) => toggle(event, on)} />
                  ))}
                </div>
              </div>
            ))}
            {error?.path?.startsWith("events") && <p className="field-error">{error.message}</p>}
          </fieldset>
          {managed.length > 0 && (
            <Field label="Owner" htmlFor={`${id}-o`} hint="An org's webhook gets the org's events, and its admins manage it.">
              <Select id={`${id}-o`} value={org} onChange={(e) => setOrg(e.target.value)}>
                <option value="">You</option>
                {managed.map((each) => (
                  <option key={each.slug} value={each.slug}>
                    org {each.slug}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Description" htmlFor={`${id}-d`} hint="Optional: where it goes, what reads it">
            <TextInput id={`${id}-d`} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} placeholder="CI pipeline" />
          </Field>
          {error && error.path !== "url" && !error.path?.startsWith("events") && <p className="field-error">{error.message}</p>}
        </form>
      )}
    </Dialog>
  );
}

export function WebhooksPage() {
  const list = useResource(() => api.webhooks.list(), []);
  const orgs = useResource(() => api.orgs.list().catch(() => [] as Org[]), []);
  const now = useNow(30_000);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [creating, setCreating] = useState(false);
  const [testing, setTesting] = useState<string>();
  const [viewing, setViewing] = useState<Webhook>();
  const [rotated, setRotated] = useState<{ secret: string; until?: string | undefined }>();

  const replace = (hook: Webhook) => list.set((all = []) => all.map((each) => (each.id === hook.id ? hook : each)));
  const delivered = (hook: Webhook, delivery: WebhookDelivery) =>
    list.set((all = []) => all.map((each) => (each.id === hook.id ? { ...each, lastDelivery: { at: delivery.lastAttemptAt ?? delivery.createdAt, state: delivery.state, ...(delivery.statusCode ? { statusCode: delivery.statusCode } : {}) } } : each)));

  const actions: WebhookRowActions = {
    onTest: async (hook) => {
      setTesting(hook.id);
      try {
        const delivery = await api.webhooks.test(hook.id);
        delivered(hook, delivery);
        if (delivery.state === "delivered") toast.ok(`Test event ${deliveryOutcome(delivery)}`);
        else toast.error(new Error(`Test event ${deliveryOutcome(delivery)}`));
      } catch (error) {
        toast.error(error);
      } finally {
        setTesting(undefined);
      }
    },
    onDeliveries: setViewing,
    onRotate: async (hook) => {
      if (!(await confirm("Rotate the signing secret?", <p>Deliveries are signed with a new secret, and for a while with the old one too, so your receiver can switch to the new one without refusing any. Then the old one stops.</p>, "Rotate", "primary"))) return;
      try {
        const { secret, ...view } = await api.webhooks.rotate(hook.id);
        replace(view);
        setRotated({ secret, until: view.previousSecretExpiresAt });
      } catch (error) {
        toast.error(error);
      }
    },
    onToggle: async (hook) => {
      try {
        replace(await api.webhooks.update(hook.id, { enabled: !hook.enabled }));
        toast.ok(hook.enabled ? `Paused ${hook.id}` : `Resumed ${hook.id}`);
      } catch (error) {
        toast.error(error);
      }
    },
    onRemove: async (hook) => {
      if (!(await confirm("Remove this webhook?", <p>Hangar stops sending to <span className="mono">{hook.url}</span> and deletes its delivery log. Deliveries waiting for a retry are dropped.</p>, "Remove"))) return;
      try {
        await api.webhooks.remove(hook.id);
        list.set((all = []) => all.filter((each) => each.id !== hook.id));
        toast.ok(`Removed ${hook.id}`);
      } catch (error) {
        toast.error(error);
      }
    },
  };

  const add = (
    <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
      Add webhook
    </Button>
  );
  return (
    <div className="page">
      <PageHeader title="Webhooks" description="Signed HTTP calls to your URLs when an environment, zone or budget changes. CI and chat bots listen for them instead of polling." actions={add} />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="No webhooks" action={add}>
          <p>Pick the events, give Hangar a URL, and keep the secret it shows you to check each delivery's signature.</p>
        </Empty>
      ) : (
        <>
          <PausedNotice hooks={list.data} />
          <WebhookTable hooks={list.data} now={now} testing={testing} {...actions} />
        </>
      )}
      {list.data && list.data.length > 0 && (
        <p className="muted small">
          <Icon name="info" size={14} /> The CLI has the same: <code>hangar webhook list</code>.
        </p>
      )}
      <CreateWebhookDialog open={creating} orgs={orgs.data ?? []} onClose={() => setCreating(false)} onCreated={(hook) => list.set((all = []) => [hook, ...all])} />
      <DeliveriesDrawer hook={viewing} onClose={() => setViewing(undefined)} onDelivered={delivered} />
      <Dialog
        open={!!rotated}
        onClose={() => setRotated(undefined)}
        title="Copy the new secret now"
        description={rotated?.until ? `Deliveries are signed with it from now on, and with the old one too until ${absoluteTime(rotated.until)}: give it to your receiver before then.` : "Deliveries are signed with it from now on."}
        footer={
          <Button variant="primary" onClick={() => setRotated(undefined)}>
            Done
          </Button>
        }
      >
        {rotated && <SecretShown secret={rotated.secret} />}
      </Dialog>
      {confirmDialog}
    </div>
  );
}
