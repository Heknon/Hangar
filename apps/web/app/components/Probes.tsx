import { capabilityLabel, type ProbeResult } from "@hangar/protocol";
import { useState } from "react";
import { useNow } from "../lib/hooks.ts";
import { api } from "../lib/api.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Button, cx, useToast } from "./ui.tsx";

/** `{storageClass: "fast"}` → "storageClass fast"; the provider's default scope has no keys. */
const scopeText = (scope: ProbeResult["scope"]) =>
  Object.entries(scope)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");

/** A wait that says what it waits for, and after 3 s for how long (a probe can take a minute). */
export function Waiting({ since, children }: { since: number; children: string }) {
  const now = useNow(1000);
  const seconds = Math.floor((now - since) / 1000);
  return (
    <p className="muted small" role="status">
      {children}
      {seconds >= 3 ? ` ${seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`} so far.` : ""}
    </p>
  );
}

/** One scope's answers: each capability, a dot and a word, and the provider's reason when it gave one. */
export function ProbeTable({ probe, now }: { probe: ProbeResult; now: number }) {
  const scope = scopeText(probe.scope);
  const rows = Object.entries(probe.results);
  return (
    <div className="stack-xs">
      <p className="muted small">
        <span title={absoluteTime(probe.checkedAt)}>Checked {relativeTime(probe.checkedAt, now)}</span>
        {scope ? ` · ${scope}` : ""}
      </p>
      {rows.length === 0 ? (
        <p className="muted small">This provider has no disk snapshots or disk fork to check.</p>
      ) : (
        <ul className="probe-list">
          {rows.map(([name, check]) => (
            <li key={name}>
              <span className="probe-name">{capabilityLabel(name)}</span>
              <span className={cx("state", check.available ? "tone-ok" : "tone-muted")}>
                <span className="dot" aria-hidden="true" />
                <span className="state-name">{check.available ? "Available" : "Unavailable"}</span>
              </span>
              {check.reason && <p className="probe-reason muted small">{check.reason}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A provider's disk snapshots and fork, as its probe found them (checked on save, daily, and whenever a fork
 * finds the answer has changed), with Check again. Light snapshots and forks need nothing from the provider.
 */
export function ProbesSection({ provider, probes, now }: { provider: string; probes: ProbeResult[] | undefined; now: number }) {
  const [shown, setShown] = useState(probes ?? []);
  const [checking, setChecking] = useState<number>();
  const toast = useToast();
  const check = async () => {
    setChecking(Date.now());
    try {
      const probe = await api.providers.check(provider);
      if (probe) setShown((all) => [probe, ...all.filter((p) => scopeText(p.scope) !== scopeText(probe.scope))]);
      else toast.ok(`${provider} has nothing to check: it takes light snapshots only`);
    } catch (error) {
      toast.error(error);
    } finally {
      setChecking(undefined);
    }
  };
  return (
    <section className="probes stack-sm" aria-labelledby="probes-title">
      <div className="section-head">
        <h2 className="section-title" id="probes-title">
          Snapshots and fork
        </h2>
        <Button size="sm" icon="refresh" busy={checking !== undefined} onClick={check}>
          {checking !== undefined ? "Checking" : "Check again"}
        </Button>
      </div>
      <p className="muted small">Light snapshots and forks (the workspace and what agents keep) work on every provider. Copying the whole disk depends on what the provider allows:</p>
      {checking !== undefined && <Waiting since={checking}>Checking each capability with the provider; a test disk can take up to a minute.</Waiting>}
      {shown.length === 0 ? (
        <p className="muted small">Not checked yet. Check again asks the provider; checks never touch any environment's data.</p>
      ) : (
        shown.map((probe) => <ProbeTable key={scopeText(probe.scope)} probe={probe} now={now} />)
      )}
    </section>
  );
}
