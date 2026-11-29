import { useEffect, useState } from "react";
import type { Zone, ZoneApp, ZoneCeiling } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Icon } from "./icons.tsx";
import { Badge, Button, Callout, Dialog, ErrorState, Field, Loading, Select, TextInput, useConfirm, useToast } from "./ui.tsx";

/** What each kind of zone is, in words; the interface is the same for all of them. */
export const ZONE_KIND_LABEL: Record<string, string> = { namespace: "Kubernetes namespace", compose: "Compose network" };

const STATE: Record<Zone["state"], { label: string; tone: "ok" | "warn" | "bad" | "muted" | "progress" }> = {
  pending: { label: "Waiting for approval", tone: "warn" },
  provisioning: { label: "Setting up", tone: "progress" },
  ready: { label: "Ready", tone: "ok" },
  checkpoint: { label: "Needs an answer", tone: "warn" },
  releasing: { label: "Releasing", tone: "progress" },
  released: { label: "Released", tone: "muted" },
  denied: { label: "Denied", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
};

export function ZoneStateBadge({ state }: { state: Zone["state"] }) {
  const { label, tone } = STATE[state];
  return (
    <span className={`badge state tone-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** Non-breaking inside each quantity, so "8 GB" never splits across lines. */
const gb = (memory: string) => memory.replace(/(\d)\s*(kb|mb|gb|tb)$/i, (_, d: string, u: string) => `${d}\u00a0${u.toUpperCase()}`);
export const sizeText = (size: { cpus?: number | undefined; memory?: string | undefined; pods?: number | undefined; units?: Record<string, number> | undefined }) =>
  [
    ...(size.cpus !== undefined ? [`${size.cpus}\u00a0CPU${size.cpus === 1 ? "" : "s"}`] : []),
    ...(size.memory !== undefined ? [gb(size.memory)] : []),
    ...(size.pods ? [`${size.pods}\u00a0pods`] : []),
    ...Object.entries(size.units ?? {}).map(([unit, n]) => `${n}\u00a0${n === 1 ? unit.replace(/s$/, "") : unit}`),
  ].join(" · ");
/** In words: what kind of zone this is (the provider's description of its kind, or the built-in label). */
export const kindText = (zone: Pick<Zone, "kind" | "kindInfo">) => ZONE_KIND_LABEL[zone.kind] ?? zone.kindInfo?.description ?? zone.kind;
/** Whether the zone holds apps deployed through Hangar; VMs and devices from a plugin usually do not. */
const holdsApps = (zone: Zone) => zone.kindInfo?.apps ?? (zone.kind === "namespace" || zone.kind === "compose");
const live = (z: Zone) => !["released", "denied", "failed"].includes(z.state);

/**
 * The zones an environment holds: their apps, approvals waiting, and the lifetime checkpoint. Everything in
 * a zone was deployed through Hangar, which is why releasing one can promise to remove exactly that.
 */
/** `refresh` changes with the environment's state: a pause releases its zones, so they load again then. */
export function ZonesSection({ envId, ceiling, envActive, refresh }: { envId: string; ceiling: ZoneCeiling | undefined; envActive: boolean; refresh?: string | undefined }) {
  const zones = useResource(() => api.zones.list(envId), [envId, refresh]);
  const { reload } = zones;
  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), 10_000);
    return () => clearInterval(timer);
  }, [reload]);
  const items = zones.data ?? [];
  // Zones in use first, then those waiting on someone.
  const current = items.filter(live).sort((a, b) => Number(a.state === "pending") - Number(b.state === "pending"));
  const past = items.filter((z) => !live(z));
  if (!ceiling && !items.length) return null;

  return (
    <section className="stack-sm" aria-labelledby="zones-title">
      <div className="section-head">
        <h3 className="section-title" id="zones-title">
          Zones
        </h3>
        {ceiling && (
          <span className="muted small">
            Up to {ceiling.max.count}
            {sizeText(ceiling.max) ? ` · ${sizeText(ceiling.max)}` : ""} in total
          </span>
        )}
      </div>
      {zones.error !== undefined && !zones.data ? (
        <ErrorState error={zones.error} onRetry={reload} />
      ) : !zones.data ? (
        <Loading label="Loading zones" />
      ) : !current.length ? (
        <p className="muted small zone-empty">
          {ceiling
            ? "None right now. The agent asks for a place to deploy, load-test or debug with hangar zone; small requests are granted at once, larger ones wait for an approver."
            : "This environment's template does not allow zones."}
        </p>
      ) : (
        <>
          {current.map((zone) => (
            <ZoneCard key={zone.zoneId} zone={zone} envId={envId} onChange={reload} />
          ))}
          {!envActive && <p className="small text-warn">The environment is paused: its zones are released at the next check unless kept.</p>}
        </>
      )}
      {past.length > 0 && (
        <details className="zone-past">
          <summary className="muted small">
            {past.length} past zone{past.length === 1 ? "" : "s"}
          </summary>
          <ul className="zone-past-list">
            {past.map((z) => (
              <li key={z.zoneId}>
                <ZoneStateBadge state={z.state} /> <span className="mono small">{z.handle ?? z.zoneId}</span> <span className="muted small">{z.message ?? z.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ZoneCard({ zone, envId, onChange }: { zone: Zone; envId: string; onChange: () => void }) {
  const now = useNow(15_000);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [extendOpen, setExtendOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const usable = zone.state === "ready" || zone.state === "checkpoint";
  const apps = useResource<ZoneApp[]>(() => (usable ? api.zones.apps(envId, zone.zoneId) : Promise.resolve([])), [envId, zone.zoneId, usable]);
  const appList = apps.data ?? [];
  const objectCount = appList.reduce((n, a) => n + a.objects.length, 0);
  const shared = zone.target.mode === "fixed";
  const withApps = holdsApps(zone);

  const release = async () => {
    const ok = await confirm(
      `Release ${zone.handle ?? zone.zoneId}?`,
      <div className="stack-sm">
        {!withApps ? (
          <p>It goes back to {zone.provider ? `the ${zone.provider} zone provider` : "its provider"}, and this environment loses access to it.</p>
        ) : appList.length ? (
          <>
            <p>Hangar removes exactly what was deployed here, and nothing else{shared ? ` in the shared namespace ${zone.handle}` : ""}:</p>
            <ul className="removal-list">
              {appList.map((a) => (
                <li key={a.name}>
                  <strong>{a.name}</strong> <span className="muted small">{a.objects.map((o) => `${o.kind}/${o.name}`).join(", ")}</span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>Nothing is deployed in it.</p>
        )}
        {withApps && !shared && <p className="muted small">Then the {zone.kind === "compose" ? "network" : zone.kind === "namespace" ? "namespace" : "zone"} itself is deleted.</p>}
      </div>,
      "Release zone",
    );
    if (!ok) return;
    setBusy("release");
    try {
      await api.zones.release(envId, zone.zoneId);
      toast.ok(`Released ${zone.handle ?? zone.zoneId}`);
      onChange();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
    }
  };

  const keep = async () => {
    setBusy("keep");
    try {
      await api.zones.keep(envId, zone.zoneId, "4h");
      toast.ok("Kept for 4 hours after the environment goes idle");
      onChange();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
    }
  };

  const checkpoint = zone.checkpoint;
  const pending = zone.pending.filter((p) => p.state === "pending");
  return (
    <article className="zone-card" aria-label={`Zone ${zone.handle ?? zone.zoneId}`}>
      <header className="zone-head">
        <div className="zone-title">
          <Icon name="zone" size={18} />
          <div>
            <div className={zone.handle ? "zone-name mono" : "zone-name"}>{zone.handle ?? "Requested zone"}</div>
            <div className="muted small">
              {kindText(zone)}
              {shared && " · shared with its team"} · {sizeText(zone.size)}
              {Object.entries(zone.options).map(([k, v]) => ` · ${k} ${v}`)}
            </div>
          </div>
        </div>
        <ZoneStateBadge state={zone.state} />
      </header>

      <p className="zone-reason">“{zone.reason}”</p>

      {checkpoint && (
        <Callout tone="warn" title={checkpoint.waitingFor === "agent" ? `Reached its lifetime: answer ${relativeTime(checkpoint.respondBy, now)}` : `An approver has ${relativeTime(checkpoint.respondBy, now).replace(/^in /, "")} to grant more time`}>
          <p title={absoluteTime(checkpoint.respondBy)}>{checkpoint.waitingFor === "agent" ? "Extend it, or it is released with everything in it." : "Unanswered, the zone is released."}</p>
          {checkpoint.waitingFor === "agent" && (
            <div className="actions">
              <Button size="sm" variant="primary" onClick={() => setExtendOpen(true)}>
                Extend…
              </Button>
            </div>
          )}
        </Callout>
      )}

      {pending.map((p) => (
        <Callout key={p.id} tone="info" title={p.type === "create" ? `Needs an approver, ${relativeTime(p.decideBy, now)} at most` : p.type === "resize" ? `Asked for ${p.size ? sizeText(p.size) : "more"}` : "Asked for more time"}>
          <ul className="zone-why">
            {p.exceeds.split("; ").map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {p.reason !== zone.reason && <p className="muted small">“{p.reason}”</p>}
        </Callout>
      ))}

      {zone.state === "denied" && zone.message && <Callout tone="bad">{zone.message}</Callout>}
      {zone.state === "failed" && zone.message && <Callout tone="bad" title="Could not set up">{zone.message}</Callout>}

      {usable && !withApps && (
        <div className="zone-apps">
          <div className="zone-apps-head">
            <span className="zone-apps-title">Access</span>
            {zone.expiresAt && zone.state === "ready" && <span className="muted small" title={absoluteTime(zone.expiresAt)}>Checkpoint {relativeTime(zone.expiresAt, now)}</span>}
          </div>
          <p className="muted small">
            The agent reaches it with <code>hangar zone connect {zone.zoneId}</code>
            {zone.provider ? <>, from the {zone.provider} zone provider</> : null}.
          </p>
          <p className="zone-promise">
            <Icon name="check" size={14} />
            <span>Releasing gives it back: nothing stays held for this environment.</span>
          </p>
        </div>
      )}

      {usable && withApps && (
        <div className="zone-apps">
          <div className="zone-apps-head">
            <span className="zone-apps-title">Apps</span>
            {zone.expiresAt && zone.state === "ready" && <span className="muted small" title={absoluteTime(zone.expiresAt)}>Checkpoint {relativeTime(zone.expiresAt, now)}</span>}
          </div>
          {apps.error !== undefined && !apps.data ? (
            <ErrorState error={apps.error} onRetry={apps.reload} />
          ) : !apps.data ? (
            <Loading label="Loading apps" />
          ) : appList.length === 0 ? (
            <p className="muted small">Nothing deployed yet. The agent deploys with <code>hangar zone deploy</code>.</p>
          ) : (
            <ul className="app-list">
              {appList.map((app) => (
                <AppRow key={app.name} app={app} envId={envId} zoneId={zone.zoneId} onRemoved={apps.reload} />
              ))}
            </ul>
          )}
          <p className="zone-promise" title="Apps are deployed through Hangar, the only writer in a zone, so it knows every object.">
            <Icon name="check" size={14} />
            <span>
              Releasing removes {appList.length ? (objectCount === 1 ? "exactly this object" : `exactly these ${objectCount} objects`) : "whatever gets deployed here"}
              {shared ? `, nothing else of ${zone.handle}` : ""}.
            </span>
          </p>
        </div>
      )}

      {(usable || zone.state === "pending") && (
        <footer className="zone-foot">
          {zone.keepUntil && Date.parse(zone.keepUntil) > now ? <span className="muted small">Kept {relativeTime(zone.keepUntil, now).replace(/^in /, "for ")} after the environment goes idle</span> : <span />}
          <div className="actions">
            {usable && (
              <Button size="sm" variant="ghost" busy={busy === "keep"} onClick={keep} title="Zones go with their environment. Keep this one 4 hours past it going idle, for an unattended run.">
                Keep 4 hours
              </Button>
            )}
            <Button size="sm" variant="ghost" icon="trash" busy={busy === "release"} onClick={release}>
              {zone.state === "pending" ? "Withdraw" : "Release"}
            </Button>
          </div>
        </footer>
      )}
      <ExtendDialog open={extendOpen} envId={envId} zone={zone} onClose={() => setExtendOpen(false)} onDone={onChange} />
      {confirmDialog}
    </article>
  );
}

function AppRow({ app, envId, zoneId, onRemoved }: { app: ZoneApp; envId: string; zoneId: string; onRemoved: () => void }) {
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [logsOpen, setLogsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const tone = app.state === "ready" ? "ok" : app.state === "deploying" ? "progress" : "bad";
  const remove = async () => {
    const ok = await confirm(
      `Remove ${app.name}?`,
      <div className="stack-sm">
        <p>Hangar removes exactly what it deployed for this app:</p>
        <ul className="removal-list">
          {app.objects.map((o) => (
            <li key={`${o.kind}/${o.name}`} className="mono small">
              {o.kind}/{o.name}
            </li>
          ))}
        </ul>
      </div>,
      "Remove app",
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.zones.removeApp(envId, zoneId, app.name);
      toast.ok(`Removed ${app.name}`);
      onRemoved();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="app-row">
      <div className="app-main">
        <div className="app-name">
          <strong>{app.name}</strong> <Badge tone={tone}>{app.state[0]!.toUpperCase() + app.state.slice(1)}</Badge>
        </div>
        <div className="app-objects">
          {app.objects.map((o) => (
            <span key={`${o.kind}/${o.name}`} className={`object-chip${o.ready === false ? " not-ready" : ""}`} title={o.status}>
              {o.kind}/{o.name}
              {o.status && o.status !== "applied" && o.status !== "ready" && <span className="object-status">{o.status}</span>}
            </span>
          ))}
        </div>
        {app.message && <div className="small text-warn">{app.message}</div>}
      </div>
      <div className="actions">
        <Button size="sm" variant="ghost" icon="terminal" onClick={() => setLogsOpen(true)}>
          Logs
        </Button>
        <Button size="sm" variant="ghost" icon="trash" busy={busy} onClick={remove} aria-label={`Remove ${app.name}`} title="Remove" />
      </div>
      <LogsDialog open={logsOpen} envId={envId} zoneId={zoneId} app={app.name} onClose={() => setLogsOpen(false)} />
      {confirmDialog}
    </li>
  );
}

function LogsDialog({ open, envId, zoneId, app, onClose }: { open: boolean; envId: string; zoneId: string; app: string; onClose: () => void }) {
  const logs = useResource(() => (open ? api.zones.logs(envId, zoneId, app) : Promise.resolve(undefined)), [open, envId, zoneId, app]);
  return (
    <Dialog open={open} onClose={onClose} title={`Logs: ${app}`} size="lg">
      {logs.error !== undefined ? (
        <ErrorState error={logs.error} onRetry={logs.reload} />
      ) : !logs.data ? (
        <Loading label="Loading logs" />
      ) : logs.data.sources.length === 0 ? (
        <p className="muted">Nothing is running for this app yet.</p>
      ) : (
        <div className="stack-sm">
          {logs.data.sources.map((s) => (
            <section key={s.source}>
              <div className="mono small muted">{s.source}</div>
              <pre className="log-block">{s.lines.join("\n") || "(no output yet)"}</pre>
            </section>
          ))}
          <div className="actions">
            <Button size="sm" icon="refresh" onClick={logs.reload}>
              Refresh
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function ExtendDialog({ open, envId, zone, onClose, onDone }: { open: boolean; envId: string; zone: Zone; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [by, setBy] = useState("4h");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const next = await api.zones.extend(envId, zone.zoneId, by, reason);
      toast.ok(next.pending.some((p) => p.type === "extend" && p.state === "pending") ? "Asked an approver for more time" : "Extended");
      onDone();
      onClose();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Extend the zone"
      description="Within the lifetime policy allows it is granted at once; past it, an approver decides."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} disabled={!reason.trim()} onClick={submit}>
            Extend
          </Button>
        </>
      }
    >
      <div className="stack-sm">
        <Field label="By">
          <Select value={by} onChange={(e) => setBy(e.target.value)}>
            {["2h", "4h", "8h", "1d", "2d"].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Why" hint="An approver may read this.">
          <TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="The soak test needs the night" />
        </Field>
      </div>
    </Dialog>
  );
}
