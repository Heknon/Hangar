import { useEffect, useId, useState } from "react";
import type { MoveResult } from "@hangar/protocol";
import { api, describeError } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Button, Callout, Loading, Select, useToast } from "./ui.tsx";

/**
 * Move in place, in the drawer (next.md section 19): another provider, what the move carries (a dry run, so the
 * user sees before it starts that running programs stop and only the workspace comes over), then Move. The
 * environment keeps its envId, name, shares, ports and networks; if the target fails, it stays where it was.
 */
export function MovePanel({ envId, envName, provider, onClose, onMoved }: { envId: string; envName: string; provider: string; onClose: () => void; onMoved: () => void }) {
  const id = useId();
  const providers = useResource(() => api.providers.list(), []);
  const others = (providers.data ?? []).filter((p) => p.name !== provider);
  const [target, setTarget] = useState("");
  const [plan, setPlan] = useState<MoveResult>();
  const [planError, setPlanError] = useState<unknown>();
  const [moving, setMoving] = useState(false);
  const toast = useToast();
  const chosen = target || others[0]?.name || "";

  useEffect(() => {
    if (!chosen) return;
    let current = true;
    setPlan(undefined);
    setPlanError(undefined);
    api.environments.move(envId, chosen, { dryRun: true }).then(
      (answer) => current && setPlan(answer),
      (cause) => current && setPlanError(cause),
    );
    return () => {
      current = false;
    };
  }, [envId, chosen]);

  const move = async () => {
    setMoving(true);
    try {
      const answer = await api.environments.move(envId, chosen);
      toast.ok(`Moving ${envName} to ${answer.to}; it keeps its id, shares and networks`);
      onMoved();
    } catch (cause) {
      toast.error(cause);
    } finally {
      setMoving(false);
    }
  };

  return (
    <section className="fork-panel stack-sm" aria-labelledby={`${id}-title`}>
      <div className="section-head">
        <h3 className="section-title" id={`${id}-title`}>
          Move {envName}
        </h3>
        <span className="muted small">To another provider, keeping its id, name, shares, ports and networks.</span>
      </div>
      {providers.error !== undefined && !providers.data ? (
        <p className="small text-bad" role="alert">
          Can't list providers: {describeError(providers.error)}
        </p>
      ) : !providers.data ? (
        <Loading label="Listing providers" />
      ) : others.length === 0 ? (
        <Callout tone="info">There is no other provider to move it to.</Callout>
      ) : (
        <>
          <form
            className="rename-form"
            onSubmit={(event) => {
              event.preventDefault();
              void move();
            }}
          >
            <label className="sr-only" htmlFor={`${id}-to`}>
              Provider to move it to
            </label>
            <Select id={`${id}-to`} value={chosen} onChange={(e) => setTarget(e.target.value)} autoFocus>
              {others.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </Select>
            <Button size="sm" type="submit" variant="primary" busy={moving} disabled={!plan}>
              Move
            </Button>
            <Button size="sm" onClick={onClose}>
              Cancel
            </Button>
          </form>
          {planError !== undefined ? (
            <p className="small text-bad" role="alert">
              It can't move to {chosen}: {describeError(planError)}
            </p>
          ) : plan ? (
            <div className="fork-plan stack-xs" aria-live="polite">
              <dl className="facts">
                <dt>From</dt>
                <dd>{plan.from}</dd>
                <dt>To</dt>
                <dd>{plan.to}</dd>
                <dt>Carries</dt>
                <dd>The workspace and what its agents keep</dd>
                <dt>Keeps</dt>
                <dd>
                  Its id <span className="mono small">{plan.envId}</span>, name, shares, ports and networks
                </dd>
              </dl>
              <p className="muted small">Programs running in it stop, and start again on {plan.to}. If it can't start there, it stays where it is, as it was.</p>
              {plan.notes.map((note) => (
                <p key={note} className="muted small">
                  {note}
                </p>
              ))}
            </div>
          ) : (
            <Loading label="Checking what a move would carry" />
          )}
        </>
      )}
    </section>
  );
}
