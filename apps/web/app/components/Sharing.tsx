import { useId, useState, type FormEvent } from "react";
import type { Environment, ShareList, ShareRole } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Badge, Button, Callout, Field, Loading, Select, TextInput, useConfirm, useToast } from "./ui.tsx";

const ROLES: { value: ShareRole; label: string; can: string }[] = [
  { value: "viewer", label: "Viewer", can: "status, events and its ports, not their previews" },
  { value: "user", label: "User", can: "also shell, run, ssh, ports and runtimes" },
  { value: "admin", label: "Admin", can: "also pause, resume, snapshots, sharing and delete" },
];

/**
 * Who else may use an environment (next.md section 17). Its owner and admins share it with a person or a
 * whole org at a role; everyone with access sees who else has it. The broker's notes (what the role lets
 * people do, the shared Linux account) are shown as they come, every time.
 */
export function SharingSection({ env }: { env: Environment }) {
  const shares = useResource(() => api.shares.list(env.envId), [env.envId]);
  const [notes, setNotes] = useState<string[]>([]);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const manage = env.access === undefined || env.access === "owner" || env.access === "admin";
  const update = (list: ShareList) => {
    shares.set(() => list);
    setNotes(list.notes);
  };
  const remove = async (who: string) => {
    if (!(await confirm(`Stop sharing with ${who}?`, <p>They lose access at once. Connections already open end when their tokens expire, within minutes.</p>, "Stop sharing"))) return;
    try {
      await api.shares.remove(env.envId, who);
      shares.reload();
      setNotes([]);
    } catch (error) {
      toast.error(error);
    }
  };
  if (shares.error !== undefined && !shares.data) return null;
  return (
    <section className="stack-sm" aria-labelledby={`sharing-${env.envId}`}>
      <div className="section-head">
        <h3 className="section-title" id={`sharing-${env.envId}`}>
          Sharing
        </h3>
        {env.access && env.access !== "owner" && <span className="muted small">You have {env.access} access</span>}
      </div>
      {!shares.data ? (
        <Loading label="Loading shares" />
      ) : shares.data.items.length === 0 ? (
        <p className="muted small">Only you{env.org ? ` and ${env.org}'s admins` : ""}.</p>
      ) : (
        <ul className="share-list">
          {shares.data.items.map((s) => (
            <li key={s.with}>
              <span className="share-who">
                {s.kind === "org" ? (
                  <>
                    Everyone in <span className="mono">{s.with.slice(4)}</span>
                  </>
                ) : (
                  <span className="mono">{s.with}</span>
                )}
              </span>
              <Badge tone={s.role === "admin" ? "warn" : "neutral"}>{ROLES.find((r) => r.value === s.role)?.label ?? s.role}</Badge>
              {manage && (
                <Button size="sm" variant="ghost" aria-label={`Stop sharing with ${s.with}`} onClick={() => remove(s.with)}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {manage && <ShareForm envId={env.envId} onShared={update} />}
      {notes.length > 0 && (
        <Callout tone="warn" title="What this share allows">
          <ul className="share-notes">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </Callout>
      )}
      {confirmDialog}
    </section>
  );
}

function ShareForm({ envId, onShared }: { envId: string; onShared: (list: ShareList) => void }) {
  const id = useId();
  const [who, setWho] = useState("");
  const [role, setRole] = useState<ShareRole>("user");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onShared(await api.shares.add(envId, who.trim(), role));
      setWho("");
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack-xs">
      <div className="share-form">
        <Field label="Share with" htmlFor={`${id}-who`}>
          <TextInput id={`${id}-who`} className="mono" autoCapitalize="off" spellCheck={false} value={who} onChange={(e) => setWho(e.target.value)} invalid={!!error} placeholder="ada" />
        </Field>
        <Field label="Role" htmlFor={`${id}-role`}>
          <Select id={`${id}-role`} value={role} onChange={(e) => setRole(e.target.value as ShareRole)}>
            {ROLES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" busy={busy} disabled={!who.trim()}>
          Share
        </Button>
      </div>
      <p className="muted small">
        A username, or <span className="mono">org:short-name</span> for a whole org. {ROLES.find((r) => r.value === role)?.label}: {ROLES.find((r) => r.value === role)?.can}.
      </p>
      {error && (
        <Callout tone="bad" title="Not shared">
          {error.message}
        </Callout>
      )}
    </form>
  );
}
