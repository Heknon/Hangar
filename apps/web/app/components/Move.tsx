import { useEffect, useId, useState } from "react";
import { envIdAdoptable, type MoveResult, type ProviderView } from "@hangar/protocol";
import { api, describeError } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Button, Callout, Loading, Select, TextInput, useToast } from "./ui.tsx";

/**
 * Move in place, in the drawer (next.md section 19): another provider, what the move carries (a dry run, so the
 * user sees before it starts that running programs stop and only the workspace comes over), then the name typed
 * to confirm, as the CLI asks, and Move. The environment keeps its envId, name, shares, ports and networks; if
 * the target fails, it stays where it was. Providers that cannot take an environment under its own id (ssh), or
 * not this one (its form or length, as their `envIds` say), are not offered.
 */
export function MovePanel({ envId, envName, provider, onClose, onMoved }: { envId: string; envName: string; provider: string; onClose: () => void; onMoved: () => void }) {
  const id = useId();
  const providers = useResource(() => api.providers.list(), []);
  const elsewhere = (providers.data ?? []).filter((p) => p.name !== provider);
  // One that has not said (it answered too slowly) is offered: the dry run says whether it can take it.
  const refuses = (p: ProviderView) => p.adoptsEnvId === false || (p.adoptsEnvId === true && !envIdAdoptable(p.envIds, envId));
  const others = elsewhere.filter((p) => !refuses(p));
  const cannot = elsewhere.filter(refuses).map((p) => p.name);
  const [target, setTarget] = useState("");
  const [typed, setTyped] = useState("");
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
      toast.ok(`Moved ${envName} to ${answer.to}; it kept its id, shares and networks`);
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
        <Callout tone="info">
          There is no other provider to move it to.{cannot.length > 0 && ` ${cannot.join(", ")} can't keep its id, so can't take it.`}
        </Callout>
      ) : (
        <>
          <form
            className="rename-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (plan && typed === envName) void move();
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
            <label className="sr-only" htmlFor={`${id}-name`}>
              Type {envName} to confirm
            </label>
            <TextInput
              id={`${id}-name`}
              className="input-sm mono"
              placeholder={`Type ${envName} to confirm`}
              value={typed}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
            />
            <Button size="sm" type="submit" variant="primary" busy={moving} disabled={!plan || typed !== envName}>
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
              {cannot.length > 0 && <p className="muted small">Not offered: {cannot.join(", ")}, which can't keep its id.</p>}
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
