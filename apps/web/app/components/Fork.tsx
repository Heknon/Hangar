import { capabilityLabel, EnvironmentName, type ForkResponse } from "@hangar/protocol";
import { useEffect, useId, useState } from "react";
import { api, describeError, isApiError } from "../lib/api.ts";
import { useDebounced } from "../lib/hooks.ts";
import { brokerSentence } from "./Snapshots.tsx";
import { Button, Loading, useToast } from "./ui.tsx";

/** A name for the copy that is itself a valid name: `<name>-fork`, shortened to fit. */
export function forkName(name: string): string {
  const base = name.slice(0, 39 - "-fork".length).replace(/-+$/, "");
  return `${base}-fork`;
}

const FIDELITY = { disk: "Everything on the disk", workspace: "The workspace and what its agents keep" } as const;

/** The plan as the broker gave it: whose it will be, how it copies, what comes over, what it could not use and why. */
export function ForkPlanView({ plan }: { plan: ForkResponse }) {
  return (
    <div className="fork-plan stack-xs" aria-live="polite">
      <dl className="facts">
        <dt>Belongs to</dt>
        <dd>{plan.org ? `Org ${plan.org}, as its source does` : "You"}</dd>
        <dt>Copies</dt>
        <dd>{FIDELITY[plan.fidelity]}</dd>
        <dt>How</dt>
        <dd>{capabilityLabel(`fork.${plan.method}`)}</dd>
        {plan.skipped.length > 0 && (
          <>
            <dt>Unavailable</dt>
            <dd>
              <ul className="fork-skipped">
                {plan.skipped.map((s) => (
                  <li key={s.method}>
                    {capabilityLabel(`fork.${s.method}`)}
                    <span className="muted small">{s.reason}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {plan.notes.map((note) => (
        <p key={note} className="muted small">
          {note}
        </p>
      ))}
    </div>
  );
}

/**
 * Fork in place, in the drawer: a name, the plan for it (a dry run, so the user sees before it starts whether
 * the whole disk comes over or only the workspace), then Fork. `snapshot` forks from one of its snapshots.
 */
export function ForkPanel({ envId, envName, snapshot, onClose, onForked }: { envId: string; envName: string; snapshot?: string | undefined; onClose: () => void; onForked: (envId: string) => void }) {
  const id = useId();
  const [name, setName] = useState(() => forkName(envName));
  const [plan, setPlan] = useState<ForkResponse>();
  const [planError, setPlanError] = useState<unknown>();
  const [serverError, setServerError] = useState<string>();
  const [forking, setForking] = useState(false);
  // A fork of an org's environment is the org's; its admins may make it their own instead.
  const [personal, setPersonal] = useState(false);
  const [org, setOrg] = useState<string>();
  const toast = useToast();
  const check = EnvironmentName.safeParse(name);
  const live = !check.success ? brokerSentence(check.error.issues[0]?.message ?? "", []) : undefined;
  const error = serverError ?? live;
  const asked = useDebounced(check.success ? name : undefined, 300);

  useEffect(() => {
    if (!asked) return;
    let current = true;
    setPlanError(undefined);
    api.environments.fork(envId, asked, { snapshot, dryRun: true, ...(personal ? { personal } : {}) }).then(
      (answer) => {
        if (!current) return;
        setPlan(answer);
        if (answer.org) setOrg(answer.org);
      },
      (cause) => {
        if (!current) return;
        // A name the broker refuses is the field's to show; anything else is the plan's.
        if (isApiError(cause) && cause.path === "name") setServerError(brokerSentence(describeError(cause), [asked, envName]));
        else setPlanError(cause);
      },
    );
    return () => {
      current = false;
    };
  }, [envId, asked, snapshot, personal]);

  const fork = async () => {
    if (!check.success) return;
    setForking(true);
    setServerError(undefined);
    try {
      const answer = await api.environments.fork(envId, name, { snapshot, ...(personal ? { personal } : {}) });
      toast.ok(answer.method === "light" ? `Forking ${envName} as ${name}, with its workspace` : `Forking ${envName} as ${name}, with its whole disk`);
      if (answer.envId) onForked(answer.envId);
      else onClose();
    } catch (cause) {
      if (isApiError(cause) && (cause.path === "name" || cause.code === "conflict")) {
        setServerError(brokerSentence(describeError(cause), [name, envName]));
        requestAnimationFrame(() => document.getElementById(`${id}-name`)?.focus());
      } else toast.error(cause);
    } finally {
      setForking(false);
    }
  };

  return (
    <section className="fork-panel stack-sm" aria-labelledby={`${id}-title`}>
      <div className="section-head">
        <h3 className="section-title" id={`${id}-title`}>
          {snapshot ? `Fork from ${snapshot}` : `Fork ${envName}`}
        </h3>
        <span className="muted small">A new environment with its own disk, credentials and secrets. Zones are not copied.</span>
      </div>
      <form
        className="rename-form"
        onSubmit={(event) => {
          event.preventDefault();
          void fork();
        }}
      >
        <label className="sr-only" htmlFor={`${id}-name`}>
          Name of the new environment
        </label>
        <input
          id={`${id}-name`}
          className="input"
          value={name}
          autoFocus
          spellCheck={false}
          maxLength={39}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => (setName(event.target.value.toLowerCase()), setServerError(undefined))}
          onKeyDown={(event) => event.key === "Escape" && (event.preventDefault(), event.stopPropagation(), onClose())}
        />
        <Button size="sm" type="submit" variant="primary" busy={forking} disabled={!check.success || !!serverError}>
          Fork
        </Button>
        <Button size="sm" onClick={onClose}>
          Cancel
        </Button>
        {error && (
          <span id={`${id}-error`} className="field-error small" role="alert">
            {error}
          </span>
        )}
      </form>
      {org && (
        <label className="check small">
          <input type="checkbox" checked={personal} onChange={(event) => (setPersonal(event.target.checked), setPlan(undefined))} /> {`Make it mine, not ${org}'s (needs ${org}'s admin role)`}
        </label>
      )}
      {planError !== undefined ? (
        <p className="small text-bad" role="alert">
          Can't tell how it would be copied: {describeError(planError)} Fork still tries the best way it can.
        </p>
      ) : plan ? (
        <ForkPlanView plan={plan} />
      ) : (
        check.success && <Loading label="Checking how it would be copied" />
      )}
    </section>
  );
}
