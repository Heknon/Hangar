import type { Snapshot } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Badge, Button, Loading, useConfirm, useToast } from "./ui.tsx";

export const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
const REASON: Record<string, string> = { pause: "on pause", stop: "on pause", periodic: "while active", manual: "by hand" };

/**
 * What resuming would bring back: the agents' and harness's state, and uncommitted work. `refresh` changes
 * when one may have been taken (the environment paused, archived or resumed), and the list loads again.
 */
export function SnapshotsSection({ envId, refresh }: { envId: string; refresh?: string | undefined }) {
  const snapshots = useResource(() => api.environments.snapshots(envId), [envId, refresh]);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const now = useNow(30_000);
  const remove = async (s: Snapshot) => {
    if (!(await confirm("Delete this snapshot?", <p>It can no longer be resumed from. Other snapshots are kept.</p>))) return;
    try {
      await api.snapshots.remove(s.id);
      snapshots.reload();
    } catch (error) {
      toast.error(error);
    }
  };
  if (snapshots.error !== undefined && !snapshots.data) {
    // Snapshots are off (policy) or unreachable: say nothing rather than an error in the details.
    return null;
  }
  return (
    <section className="stack-sm" aria-labelledby="snapshots-title">
      <div className="section-head">
        <h3 className="section-title" id="snapshots-title">
          Snapshots
        </h3>
        <span className="muted small">Threads, agent sessions, uncommitted work</span>
      </div>
      {!snapshots.data ? (
        <Loading label="Loading snapshots" />
      ) : snapshots.data.length === 0 ? (
        <p className="muted small">None yet. One is taken whenever the environment pauses.</p>
      ) : (
        <ul className="snapshot-list">
          {snapshots.data.map((s, i) => (
            <li key={s.id}>
              <span title={absoluteTime(s.createdAt)}>{relativeTime(s.createdAt, now)}</span>
              <span className="muted small">{REASON[s.reason] ?? s.reason}</span>
              <span className="muted small">{bytes(s.size)}</span>
              <span>{i === 0 && <Badge tone="accent">newest</Badge>}</span>
              <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(s)} aria-label="Delete snapshot" title="Delete" />
            </li>
          ))}
        </ul>
      )}
      {confirmDialog}
    </section>
  );
}

