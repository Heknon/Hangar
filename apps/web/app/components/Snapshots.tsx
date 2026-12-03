import { SnapshotName, type Snapshot, type SnapshotKind } from "@hangar/protocol";
import { useId, useState } from "react";
import { api, describeError, isApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Badge, Button, Loading, OverflowMenu, Segmented, useConfirm, useToast } from "./ui.tsx";

export const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
const REASON: Record<string, string> = { pause: "on pause", stop: "on pause", periodic: "while active", manual: "by hand" };

/**
 * A message as a sentence: a capital first letter and a full stop, except that a name it starts with stays as
 * the user typed it (names are lowercase: "my-app cannot take a disk snapshot", not "My-app cannot ...").
 */
export function brokerSentence(text: string, names: (string | undefined)[]): string {
  const body = text.trim().replace(/\.$/, "");
  if (!body) return "";
  const keep = names.some((name) => name && (body === name || body.startsWith(`${name} `) || body.startsWith(`${name}:`)));
  return `${keep ? body : `${body[0]!.toUpperCase()}${body.slice(1)}`}.`;
}

/** What a restore brings back, in the confirm dialog: the snapshot's kind decides how much. */
export function RestoreConfirmBody({ envName, snapshot }: { envName: string; snapshot: Snapshot }) {
  return snapshot.kind === "disk" ? (
    <p>
      {envName} pauses, its whole disk goes back to how it was when the snapshot was taken, and it resumes. Everything written since is lost unless it was pushed or kept in another
      snapshot.
    </p>
  ) : (
    <p>
      {envName} restarts on a fresh disk with the workspace, uncommitted work and what its agents keep as they were in the snapshot. Anything else on the disk is rebuilt by the
      template's commands. Changes made since are lost unless they were pushed or kept in another snapshot.
    </p>
  );
}

/** Save a named snapshot in place: a name, light or the whole disk, Save. */
function SaveSnapshotForm({ envId, envName, onSaved, onClose }: { envId: string; envName: string; onSaved: (s: Snapshot) => void; onClose: () => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SnapshotKind>("light");
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string>();
  const check = SnapshotName.safeParse(name);
  const live = name && !check.success ? brokerSentence(check.error.issues[0]?.message ?? "", []) : undefined;
  const error = serverError ?? live;
  const save = async () => {
    if (!check.success) return;
    setSaving(true);
    setServerError(undefined);
    try {
      onSaved(await api.environments.saveSnapshot(envId, name, kind));
    } catch (cause) {
      // Every refusal is about this form (the name, the kind, or the environment's state): said next to it.
      setServerError(brokerSentence(describeError(cause), [envName, name]) || "Saving failed.");
      if (isApiError(cause) && cause.path === "name") requestAnimationFrame(() => document.getElementById(`${id}-name`)?.focus());
    } finally {
      setSaving(false);
    }
  };
  return (
    <form
      className="snapshot-form stack-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="rename-form">
        <label className="sr-only" htmlFor={`${id}-name`}>
          Snapshot name
        </label>
        <input
          id={`${id}-name`}
          className="input"
          value={name}
          placeholder="before-upgrade"
          autoFocus
          spellCheck={false}
          maxLength={39}
          aria-invalid={!!error}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
          onChange={(event) => (setName(event.target.value.toLowerCase()), setServerError(undefined))}
          onKeyDown={(event) => event.key === "Escape" && (event.preventDefault(), event.stopPropagation(), onClose())}
        />
        <Segmented
          label="What to keep"
          value={kind}
          onChange={(value) => (setKind(value), setServerError(undefined))}
          options={[
            { value: "light", label: "Workspace" },
            { value: "disk", label: "Whole disk" },
          ]}
        />
        <Button size="sm" type="submit" variant="primary" busy={saving} disabled={!check.success}>
          Save
        </Button>
        <Button size="sm" onClick={onClose}>
          Cancel
        </Button>
        {error && (
          <span id={`${id}-error`} className="field-error small" role="alert">
            {error}
          </span>
        )}
      </div>
      <p id={`${id}-hint`} className="muted small">
        {kind === "light"
          ? "The workspace, uncommitted work and what its agents keep. Works everywhere."
          : "Everything on the disk, kept by the provider. Only where the provider can take disk snapshots; if it can't, it says why."}
      </p>
    </form>
  );
}

/**
 * Its snapshots, and what can be done with each: restore, fork from it, delete. Named ones are kept until
 * deleted; the others (taken on pause or while active) are pruned. `refresh` changes when one may have been
 * taken (the environment paused, archived or resumed), and the list loads again.
 */
export function SnapshotsSection({
  envId,
  envName,
  refresh,
  onFork,
  onRestored,
}: {
  envId: string;
  envName?: string;
  refresh?: string | undefined;
  /** Fork from this snapshot (its name, or its id when it has none). */
  onFork?: (snapshot: string) => void;
  onRestored?: () => void;
}) {
  const snapshots = useResource(() => api.environments.snapshots(envId), [envId, refresh]);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState<string>();
  const now = useNow(30_000);
  const name = envName ?? envId;
  const remove = async (s: Snapshot) => {
    const title = s.name ? `Delete ${s.name}?` : "Delete this snapshot?";
    if (!(await confirm(title, <p>It can no longer be restored, resumed or forked from. Other snapshots are kept.</p>))) return;
    try {
      await api.snapshots.remove(s.id);
      snapshots.reload();
    } catch (error) {
      toast.error(error);
      // Its store could not be reached: it is kept, now marked.
      snapshots.reload();
    }
  };
  const forget = async (s: Snapshot) => {
    const title = s.name ? `Forget ${s.name}?` : "Forget this snapshot?";
    if (!(await confirm(title, <p>Hangar stops listing it without reaching its store ({s.unreachable ?? "it could not be reached"}), so its archive may remain in that bucket: delete it there yourself if you need to. To delete it properly instead, fix the bucket's keys on the Storage page first.</p>, "Forget"))) return;
    try {
      const done = await api.snapshots.forget(s.id);
      toast.ok(done.message ?? "Forgotten");
      snapshots.reload();
    } catch (error) {
      toast.error(error);
    }
  };
  const restore = async (s: Snapshot) => {
    const label = s.name ?? relativeTime(s.createdAt, now);
    if (!(await confirm(`Restore ${name} to ${label}?`, <RestoreConfirmBody envName={name} snapshot={s} />, "Restore"))) return;
    setRestoring(s.id);
    try {
      await api.environments.restore(envId, s.name ?? s.id);
      toast.ok(`${name} is going back to ${label}`);
      onRestored?.();
    } catch (error) {
      toast.error(error);
    } finally {
      setRestoring(undefined);
    }
  };
  if (snapshots.error !== undefined && !snapshots.data) {
    // Snapshots are off (policy) or unreachable: say nothing rather than an error in the details.
    return null;
  }
  const newest = snapshots.data?.find((s) => !s.name);
  return (
    <section className="stack-sm" aria-labelledby="snapshots-title">
      <div className="section-head">
        <h3 className="section-title" id="snapshots-title">
          Snapshots
        </h3>
        {!saving && (
          <Button size="sm" icon="plus" onClick={() => setSaving(true)}>
            Save snapshot
          </Button>
        )}
      </div>
      <p className="muted small">Named ones are kept until you delete them. The others are taken as it pauses and pruned as newer ones come.</p>
      {saving && (
        <SaveSnapshotForm
          envId={envId}
          envName={name}
          onClose={() => setSaving(false)}
          onSaved={(s) => {
            setSaving(false);
            toast.ok(s.pending ? `Saving ${s.name}; the provider is still taking it` : `Saved ${s.name}`);
            snapshots.reload();
          }}
        />
      )}
      {!snapshots.data ? (
        <Loading label="Loading snapshots" />
      ) : snapshots.data.length === 0 ? (
        <p className="muted small">None yet. Save one before a risky change, or one is taken whenever the environment pauses.</p>
      ) : (
        <ul className="snapshot-list">
          {snapshots.data.map((s) => (
            <li key={s.id}>
              <span className="snapshot-name">
                {s.name ? <strong>{s.name}</strong> : <span title={absoluteTime(s.createdAt)}>{relativeTime(s.createdAt, now)}</span>}
                {s.name && (
                  <span className="muted small" title={absoluteTime(s.createdAt)}>
                    {" "}
                    {relativeTime(s.createdAt, now)}
                  </span>
                )}
              </span>
              {/* A named one is always by hand: what it holds says more. An automatic one: when it was taken. */}
              <span className="muted small">{s.kind === "disk" ? "whole disk" : s.name ? "workspace" : (REASON[s.reason] ?? s.reason)}</span>
              <span className="muted small num">{s.kind === "disk" && s.size === 0 ? "" : bytes(s.size)}</span>
              <span>
                {s.pending ? (
                  <Badge tone="progress">saving</Badge>
                ) : s.failed ? (
                  <Badge tone="bad" title={`The provider could not finish it: ${s.failed}. Delete it.`}>failed</Badge>
                ) : s.unreachable ? (
                  <Badge tone="warn" title={`Kept: its store could not be reached to delete it (${s.unreachable}). Fix the bucket's keys and delete it again, or forget it.`}>unreachable</Badge>
                ) : s === newest ? (
                  <Badge tone="accent">newest</Badge>
                ) : null}
              </span>
              <OverflowMenu
                label={`Actions for snapshot ${s.name ?? relativeTime(s.createdAt, now)}`}
                trigger={restoring === s.id ? { label: "Restoring", busy: true } : undefined}
                actions={[
                  { label: "Restore", onSelect: () => void restore(s), disabled: restoring !== undefined || !!s.failed },
                  ...(onFork && !s.failed ? [{ label: "Fork from it", onSelect: () => onFork(s.name ?? s.id) }] : []),
                  { label: "Delete", onSelect: () => void remove(s), danger: true },
                  ...(s.unreachable ? [{ label: "Forget", hint: "Its archive may remain in the bucket", onSelect: () => void forget(s), danger: true }] : []),
                ]}
              />
            </li>
          ))}
        </ul>
      )}
      {confirmDialog}
    </section>
  );
}
