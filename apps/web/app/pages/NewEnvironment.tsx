import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { EnvironmentName, PROTOCOL, type Environment, type SpecCheckResponse } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { getHello } from "../lib/shared.ts";
import { useResource } from "../lib/hooks.ts";
import { watchEnvironment } from "../lib/sse.ts";
import { parse as parseJsonc } from "jsonc-parser";
import { sizeText } from "../components/Zones.tsx";
import { bytes } from "../components/Snapshots.tsx";
import { Link } from "../lib/router.tsx";
import { KeyValueRows, type Pairs } from "../components/KeyValueRows.tsx";
import { Button, Callout, Checkbox, Dialog, Field, Select, StateBadge, TextInput } from "../components/ui.tsx";
import { EstimateText } from "../components/Cost.tsx";
import { hourly } from "../lib/format.ts";
import { canConnect, FailureCallout, Progress, useAlwaysOn } from "./Environments.tsx";

/**
 * Lock paths that hold the runtimes, as the broker reads them (`runtimes` is short for its full path), and the
 * objects that contain them: a template that locks one of these sets its runtimes.
 */
const LOCKS_RUNTIMES = new Set(["runtimes", "customizations.hangar.runtimes", "customizations.hangar", "customizations"]);

/** The request paths a field of the form shows its own error for. */
const FIELD_PATHS = new Set(["name", "template", "provider", "repo.url", "repo.ref", "customizations.hangar.repo.url"]);
/** The input each of those paths belongs to (its id suffix), to put the keyboard on the one to fix. */
const FIELD_INPUTS: Record<string, string> = { name: "name", template: "tpl", provider: "prov", "repo.url": "repo", "customizations.hangar.repo.url": "repo", "repo.ref": "ref" };

/** What a runtime is and what it costs: its description, what it brings, whether it needs root, and the space it adds. */
function runtimeHint(runtime: { description?: string | undefined; root?: boolean | undefined; size?: number | undefined; requires?: string[] | undefined; version: string }): string {
  const parts = [
    runtime.description ?? `Version ${runtime.version}`,
    runtime.requires?.length ? `Starts ${runtime.requires.join(" and ")} too.` : undefined,
    runtime.root ? "Needs root: a provider that runs environments as a non-root user refuses it." : undefined,
    runtime.size ? `Adds ${bytes(runtime.size)} when the image lacks it.` : undefined,
  ];
  return parts.filter(Boolean).join(" ");
}

/** What a provider cannot meet, why, and the next step: another provider that can, or what to change. */
function CannotCallout({ title, unmet, elsewhere, onUse, fix }: { title: string; unmet: { field: string; reason: string }[]; elsewhere: string[] | undefined; onUse: (name: string) => void; fix: string }) {
  return (
    <Callout tone="warn" title={title}>
      <ul className="check-list small">
        {unmet.map((u) => (
          <li key={`${u.field}:${u.reason}`}>
            <code>{u.field.replace(/^customizations\.hangar\./, "")}</code>: {u.reason}
          </li>
        ))}
      </ul>
      {elsewhere?.length ? (
        <p className="small">
          {elsewhere.length === 1 ? `${elsewhere[0]} can run it.` : `These can run it: ${elsewhere.join(", ")}.`}{" "}
          <Button size="sm" variant="ghost" onClick={() => onUse(elsewhere[0]!)}>
            Use {elsewhere[0]}
          </Button>
        </p>
      ) : (
        <p className="small">No provider you can use runs it as it is. {fix}</p>
      )}
    </Callout>
  );
}

/** A broker message ("you already have …") as a sentence. */
const sentence = (text: string) => (text ? `${text[0]!.toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}` : text);

export function NewEnvironmentDialog({
  open,
  initialTemplate,
  onClose,
  onCreated,
  onConnect,
}: {
  open: boolean;
  initialTemplate?: string | undefined;
  onClose: () => void;
  onCreated: (env: Environment) => void;
  onConnect: (envId: string) => void;
}) {
  const [created, setCreated] = useState<Environment>();
  const close = () => {
    setCreated(undefined);
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title={created ? "Starting your environment" : "New environment"}
      description={created ? undefined : "A name, a template, a provider to run it on, and optionally a repo to clone."}
      size="md"
    >
      {open && !created && (
        <CreateForm
          initialTemplate={initialTemplate}
          onCancel={close}
          onCreated={(env) => {
            setCreated(env);
            onCreated(env);
          }}
        />
      )}
      {open && created && <CreateProgress initial={created} onDone={close} onConnect={() => onConnect(created.envId)} onUpdate={onCreated} />}
    </Dialog>
  );
}

function CreateForm({ initialTemplate, onCancel, onCreated }: { initialTemplate?: string | undefined; onCancel: () => void; onCreated: (env: Environment) => void }) {
  const id = useId();
  const templates = useResource(() => api.templates.list(), []);
  const catalog = useResource(() => api.catalog.list(), []);
  const providers = useResource(() => api.providers.list(), []);
  const hello = useResource(() => getHello(), []);

  const [name, setName] = useState("");
  const [template, setTemplate] = useState(initialTemplate ?? "");
  const [provider, setProvider] = useState("");
  // Once the user picks a provider, the spec check stops picking one for them.
  const [providerPicked, setProviderPicked] = useState(false);
  const [repoUrl, setRepoUrl] = useState("");
  const [repoRef, setRepoRef] = useState("");
  const [useRepoConfig, setUseRepoConfig] = useState(true);
  // The runtimes the user picked; until they touch the list it follows the template (or the default set).
  const [picked, setPicked] = useState<string[] | undefined>();
  const [labels, setLabels] = useState<Pairs>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error>();

  const own = (templates.data ?? []).filter((t) => t.scope === "user");
  const shared = (templates.data ?? []).filter((t) => t.scope === "shared");
  const ownRefs = new Set(own.map((t) => t.ref));
  const publicOthers = (catalog.data ?? []).filter((t) => !ownRefs.has(t.ref));
  const chosen = [...(templates.data ?? []), ...(catalog.data ?? [])].find((t) => t.ref === template);
  const zones = useMemo(() => {
    if (!chosen?.source) return undefined;
    const spec = parseJsonc(chosen.source) as { customizations?: { hangar?: { zones?: { max?: { cpus: number; memory: string; count?: number } } } } } | undefined;
    const max = spec?.customizations?.hangar?.zones?.max;
    return max ? { max: { ...max, count: max.count ?? 1 } } : undefined;
  }, [chosen?.source]);
  // The template's runtimes as it writes them (a version range kept), and whether it locks them.
  const templateHangar = useMemo(() => {
    if (!chosen?.source) return { runtimes: undefined, locked: false };
    const hangar = (parseJsonc(chosen.source) as { customizations?: { hangar?: { runtimes?: unknown; locked?: unknown } } } | undefined)?.customizations?.hangar;
    const runtimes = Array.isArray(hangar?.runtimes) ? hangar.runtimes.filter((r): r is string => typeof r === "string") : undefined;
    return { runtimes, locked: Array.isArray(hangar?.locked) && hangar.locked.some((path) => typeof path === "string" && LOCKS_RUNTIMES.has(path)) };
  }, [chosen?.source]);
  const templateRuntimes = templateHangar.runtimes;
  // A pick is for the template it was made with: another template starts from its own choice.
  useEffect(() => setPicked(undefined), [template]);
  const knownRefs = useMemo(() => new Set([...(templates.data ?? []), ...(catalog.data ?? [])].map((t) => t.ref)), [templates.data, catalog.data]);
  const customRef = template && !knownRefs.has(template) && templates.data && catalog.data;

  // Sensible defaults once the lists arrive: the first shared template, the first ready provider.
  if (!template && templates.data && !initialTemplate) {
    const first = shared.find((t) => t.name === "default") ?? shared[0] ?? own[0];
    if (first) setTemplate(first.ref);
  }
  // Prefer the user's own providers that last tested fine, then shared ones.
  const usable = (providers.data ?? []).filter((p) => p.lastTest?.ok !== false).sort((a, b) => Number(a.scope !== "user") - Number(b.scope !== "user"));
  if (!provider && providers.data?.length) setProvider((usable[0] ?? providers.data[0])!.name);

  const chosenProvider = providers.data?.find((p) => p.name === provider);
  const defaults = (hello.data?.runtimes ?? []).filter((r) => r.default).map((r) => r.name);
  // What will run besides control, as refs (`t3-server@>=0.1`): the user's pick, else the template's, else the default set.
  const runtimes = picked ?? templateRuntimes ?? defaults;
  const nameOf = (ref: string) => ref.split("@")[0]!;
  const runs = (name: string) => runtimes.some((ref) => nameOf(ref) === name);
  // A broker that speaks this protocol runs control in every environment (and lists it as always on), so ["control"]
  // asks for nothing else. One that answers without the protocol is older: an empty list leaves the choice to it.
  const hasControl = hello.data?.protocol === PROTOCOL || !!hello.data?.runtimes.some((r) => r.always);
  // Untouched, the request leaves the choice to the template and repo; picked, it says exactly what runs.
  const requested = picked === undefined ? [] : picked.length ? picked : hasControl ? ["control"] : [];
  // Hidden runtimes (test ones like echo) stay requestable by API and CLI; offer them only once chosen. Control is in
  // every environment, so it is never offered.
  const ORDER = { none: 0, ws: 1, ssh: 2 } as const;
  const offered = (hello.data?.runtimes ?? []).filter((r) => !r.always && (!r.hidden || runs(r.name))).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  const connectable = offered.filter((r) => r.kind !== "none");
  const noConnection = !!hello.data && connectable.length > 0 && !connectable.some((r) => runs(r.name));
  const KIND: Record<string, string> = { ws: "server", ssh: "SSH server", none: "tools" };
  const toggle = (name: string, on: boolean) => {
    const kept = runtimes.filter((ref) => nameOf(ref) !== name);
    // A ref the template pinned (name@range) keeps its range when it is picked again.
    const pinned = templateRuntimes?.find((ref) => nameOf(ref) === name) ?? name;
    setPicked(on ? [...kept, pinned] : kept);
  };
  const fieldError = (path: string) =>
    error && isApiError(error) && error.path === path
      ? `${sentence(error.message)}${error.code === "conflict" && path === "name" ? " Pick another, or leave it empty for a generated one." : ""}`
      : undefined;
  // An error a field already shows (under Name, Template, Provider or Git URL) is not said again at the bottom.
  const shownAtField = !!error && isApiError(error) && !!error.path && FIELD_PATHS.has(error.path);
  const bottomError = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Centred: at the bottom edge the sticky Cancel and Create bar would cover it.
    if (error && !shownAtField) bottomError.current?.scrollIntoView?.({ block: "center" });
  }, [error, shownAtField]);
  const nameCheck = name ? EnvironmentName.safeParse(name) : undefined;
  const issue = nameCheck && !nameCheck.success ? nameCheck.error.issues[0]?.message : undefined;
  const nameProblem = issue ? `${issue[0]!.toUpperCase()}${issue.slice(1)}.` : undefined;

  // Whether the provider can run what this would create, before anything is created (the environment contract).
  // The repo's own config is read only at create, so the check covers the template and the request.
  const [check, setCheck] = useState<SpecCheckResponse>();
  const [checkFailed, setCheckFailed] = useState(false);
  // Every provider at once, so a refusal can point at one that would run it.
  const checkKey = JSON.stringify([template, requested]);
  useEffect(() => {
    // The last template's verdict is not this one's: none until the check answers.
    setCheck(undefined);
    setCheckFailed(false);
    if (!template) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.specs.check({ template, runtimes: requested }, controller.signal).then(
        (answer) => setCheck(answer),
        () => !controller.signal.aborted && setCheckFailed(true),
      );
    }, 250);
    return () => (clearTimeout(timer), controller.abort());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkKey]);
  // Until the user picks one, the provider follows the check: the preferred one that can run the template.
  const runnable = check ? usable.find((p) => check.providers.some((v) => v.provider === p.name && v.ok))?.name : undefined;
  if (!providerPicked && runnable && runnable !== provider && !check?.providers.find((v) => v.provider === provider)?.ok) setProvider(runnable);
  const verdict = check?.providers.find((p) => p.provider === provider);
  const cannot = verdict && !verdict.ok && verdict.unsupported.length ? verdict.unsupported : undefined;
  const elsewhere = cannot ? check?.providers.filter((p) => p.ok && p.provider !== provider).map((p) => p.provider) : undefined;
  // What the runtime pick causes is said at the picker; the rest, at the provider.
  const RUNTIMES_FIELD = "customizations.hangar.runtimes";
  const cannotRuntimes = cannot?.filter((u) => u.field === RUNTIMES_FIELD);
  const cannotSpec = cannot?.filter((u) => u.field !== RUNTIMES_FIELD);
  // A spec or policy error the check found (a locked field, a runtime the broker does not offer): Create waits for it.
  const checkError = check?.error;
  const useProvider = (name: string) => {
    setProvider(name);
    setProviderPicked(true);
    // The callout and its button go with the switch: the keyboard lands on what changed.
    requestAnimationFrame(() => document.getElementById(`${id}-prov`)?.focus());
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const env = await api.environments.create({
        requestId: crypto.randomUUID(),
        ...(name ? { name } : {}),
        ...(template ? { template } : {}),
        ...(provider ? { provider } : {}),
        ...(repoUrl.trim() ? { repo: { url: repoUrl.trim(), ...(repoRef.trim() ? { ref: repoRef.trim() } : {}) }, useRepoConfig } : {}),
        runtimes: requested,
        labels: Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== null)),
      });
      onCreated(env);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      // An error about one field: the keyboard goes to that field, where the message is.
      const input = isApiError(cause) && cause.path ? FIELD_INPUTS[cause.path] : undefined;
      if (input) requestAnimationFrame(() => document.getElementById(`${id}-${input}`)?.focus());
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="stack">
      <Field label="Name" htmlFor={`${id}-name`} optional error={nameProblem ?? fieldError("name")} hint="How you and the CLI refer to it. Leave it empty for one like brisk-otter; you can rename it later.">
        <TextInput
          id={`${id}-name`}
          value={name}
          onChange={(e) => (setName(e.target.value.toLowerCase()), isApiError(error) && error.path === "name" && setError(undefined))}
          placeholder="my-app" maxLength={39} spellCheck={false} autoComplete="off" invalid={!!(nameProblem ?? fieldError("name"))} />
      </Field>
      <Field label="Template" htmlFor={`${id}-tpl`} error={fieldError("template")} hint={
          customRef ? (
            "A catalog ref you typed in"
          ) : zones ? (
            <>Its agents can request zones to deploy and test in: up to {zones.max.count}, {sizeText(zones.max)} in total.</>
          ) : (
            <>Yours, shared by your operator, or any public one from the <Link href="/catalog">catalog</Link>.</>
          )
        }>
        <Select id={`${id}-tpl`} value={template} onChange={(e) => setTemplate(e.target.value)} required>
          {!templates.data && <option value="">Loading…</option>}
          {customRef && <option value={template}>{template}</option>}
          {own.length > 0 && (
            <optgroup label="Your templates">
              {own.map((t) => (
                <option key={t.ref} value={t.ref}>
                  {t.name}
                  {t.description ? `: ${t.description}` : ""}
                </option>
              ))}
            </optgroup>
          )}
          {shared.length > 0 && (
            <optgroup label="Shared by your operator">
              {shared.map((t) => (
                <option key={t.ref} value={t.ref}>
                  {t.name}
                  {t.description ? `: ${t.description}` : ""}
                </option>
              ))}
            </optgroup>
          )}
          {publicOthers.length > 0 && (
            <optgroup label="Public catalog">
              {publicOthers.map((t) => (
                <option key={t.ref} value={t.ref}>
                  {t.ref}
                  {t.description ? `: ${t.description}` : ""}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
      </Field>

      <Field
        label="Provider"
        htmlFor={`${id}-prov`}
        error={fieldError("provider")}
        hint={
          providers.data?.length === 0 ? (
            <>
              You have no providers. <Link href="/providers/new">Add a cluster</Link> first.
            </>
          ) : chosenProvider?.lastTest && !chosenProvider.lastTest.ok ? (
            <span className="text-warn">This provider's last connection test failed.</span>
          ) : chosenProvider?.placement && (chosenProvider.placement.regions.length || chosenProvider.placement.arch.length) ? (
            // From the provider list, not the check: it stays put while a check runs or fails.
            <>Runs in {[chosenProvider.placement.regions.join(" or "), chosenProvider.placement.arch.join(" or ")].filter(Boolean).join(", ")}.</>
          ) : undefined
        }
      >
        <Select id={`${id}-prov`} value={provider} onChange={(e) => (setProvider(e.target.value), setProviderPicked(true))}>
          {!providers.data && <option value="">Loading…</option>}
          {(providers.data ?? []).map((p) => (
            <option key={p.name} value={p.name}>
              {p.name} ({p.kind === "operator" ? "shared" : p.kind}){p.lastTest && !p.lastTest.ok ? " (test failed)" : ""}
              {(() => {
                const estimate = check?.providers.find((v) => v.provider === p.name)?.estimate;
                return estimate ? `, about ${hourly(estimate.costHourly, estimate.currency)}` : "";
              })()}
            </option>
          ))}
        </Select>
      </Field>

      {verdict?.estimate ? (
        <p className="small muted estimate-line" aria-live="polite">
          <EstimateText estimate={verdict.estimate} />
        </p>
      ) : verdict?.ok ? (
        <p className="small muted">
          {verdict.unpriced?.startsWith("priced in") ? `${provider}'s prices are in another currency (${verdict.unpriced})` : `${provider} doesn't price environments`}, so Hangar can't show what this one costs. Your operator can add a rate card.
        </p>
      ) : null}
      {cannotSpec?.length ? (
        <CannotCallout title={`${provider} can't run this template as it is`} unmet={cannotSpec} elsewhere={elsewhere} onUse={useProvider} fix="Pick a template that asks for less." />
      ) : null}
      {checkFailed && <p className="small muted">Couldn't check which providers can run this template. Creating it still checks.</p>}
      {check?.notes.map((note) => (
        <p key={note.text} className={note.severity === "warning" ? "small text-warn" : "small muted"}>
          {note.text}
        </p>
      ))}
      <fieldset className="fieldset">
        <legend>Repository</legend>
        <div className="grid-2">
          <Field label="Git URL" htmlFor={`${id}-repo`} optional error={fieldError("repo.url") ?? fieldError("customizations.hangar.repo.url")}>
            <TextInput id={`${id}-repo`} placeholder="https://git.example.internal/team/app.git" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} inputMode="url" spellCheck={false} />
          </Field>
          <Field label="Ref" htmlFor={`${id}-ref`} optional error={fieldError("repo.ref")}>
            <TextInput id={`${id}-ref`} placeholder="main" value={repoRef} onChange={(e) => setRepoRef(e.target.value)} disabled={!repoUrl.trim()} spellCheck={false} />
          </Field>
        </div>
        <Checkbox
          label="Use the repo's own config"
          hint={<>Merge <code>.hangar/devcontainer.json</code> (or <code>.devcontainer/</code>) from the repo over the template.</>}
          checked={useRepoConfig}
          onChange={setUseRepoConfig}
          disabled={!repoUrl.trim()}
        />
      </fieldset>

      <fieldset className="fieldset">
        <legend>Runtimes</legend>
        <p className="muted small">
          What runs in the environment.
          {hasControl && (
            <>
              {" "}Hangar's own control channel is always there, so <code>hangar shell</code> and <code>hangar run</code> work with none of these.
            </>
          )}
          {templateHangar.locked
            ? ""
            : picked === undefined && templateRuntimes
              ? " The template chose these; your pick replaces them."
              : picked !== undefined && templateRuntimes
                ? " Your pick replaces the template's."
                : ""}
          {picked === undefined && repoUrl.trim() && useRepoConfig ? " The repo's config may add others." : ""}
        </p>
        {!hello.data ? (
          hello.error ? (
            <p className="small">
              Couldn't load the broker's runtimes.{" "}
              <Button size="sm" variant="ghost" onClick={hello.reload}>
                Try again
              </Button>
            </p>
          ) : (
            <p className="muted small">Loading…</p>
          )
        ) : templateHangar.locked ? (
          <p className="small">
            This template sets its runtimes:{" "}
            {runtimes.length ? (
              runtimes.map((ref, i) => (
                <span key={ref}>
                  {i > 0 && ", "}
                  <code>{ref}</code>
                </span>
              ))
            ) : (
              "none besides control"
            )}
            .
          </p>
        ) : (
          <div className="runtime-grid">
            {offered.map((r) => (
              <Checkbox
                key={r.name}
                label={
                  <>
                    <span className="mono">{r.name}</span> <span className="runtime-kind">{KIND[r.kind] ?? r.kind}</span>
                  </>
                }
                hint={runtimeHint(r)}
                checked={runs(r.name)}
                onChange={(on) => toggle(r.name, on)}
              />
            ))}
          </div>
        )}
        {picked !== undefined && templateRuntimes && !templateHangar.locked && (
          <p className="small">
            <Button size="sm" variant="ghost" onClick={() => setPicked(undefined)}>
              Use the template's
            </Button>
          </p>
        )}
        {cannotRuntimes?.length ? (
          <CannotCallout title={`${provider} can't run the runtimes picked here`} unmet={cannotRuntimes} elsewhere={elsewhere} onUse={useProvider} fix="Pick other runtimes." />
        ) : null}
        {checkError && (
          <Callout tone="bad" title="This can't be created as it is">
            {sentence(checkError.message)}
          </Callout>
        )}
        {noConnection && (
          <p className="small muted">
            Nothing here takes connections from the console. To work in it from T3 Code, a browser or an editor, pick{" "}
            {connectable.map((r, i) => (
              <span key={r.name}>
                {i > 0 && (i === connectable.length - 1 ? " or " : ", ")}
                <code>{r.name}</code>
              </span>
            ))}
            .
          </p>
        )}
      </fieldset>

      <fieldset className="fieldset">
        <legend>Labels</legend>
        <KeyValueRows value={labels} onChange={setLabels} keyLabel="Label" keyPlaceholder="thread" valuePlaceholder="refactor-invoices" addLabel="Add label" />
      </fieldset>

      {error && !shownAtField && (
        // Below the fold on a phone: announced as it appears, and scrolled to.
        <div ref={bottomError} role="alert">
          <Callout tone="bad" title={isApiError(error) && error.code === "quota_exceeded" ? "Quota reached" : isApiError(error) && error.code === "policy_denied" ? "Not allowed by policy" : "Couldn't create the environment"}>
            {sentence(error.message)}
          </Callout>
        </div>
      )}
      <div className="form-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!template || !provider || !!nameProblem || !!cannot || !!checkError}>
          Create environment
        </Button>
      </div>
    </form>
  );
}

function CreateProgress({ initial, onDone, onConnect, onUpdate }: { initial: Environment; onDone: () => void; onConnect: () => void; onUpdate: (env: Environment) => void }) {
  const [env, setEnv] = useState(initial);
  const [stream, setStream] = useState<string>("connecting");
  const topWarning = env.diagnostics?.events.find((e) => e.type === "Warning");
  const alwaysOn = useAlwaysOn();
  const connectable = canConnect(env, alwaysOn);
  useEffect(() => {
    const controller = new AbortController();
    watchEnvironment(
      initial.envId,
      (next) => {
        setEnv(next);
        onUpdate(next);
        if (next.state === "ready" || next.state === "failed") controller.abort();
      },
      { signal: controller.signal, onState: setStream },
    );
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.envId]);

  return (
    <div className="stack">
      <div className="drawer-status">
        <strong>{env.name}</strong>
        <span className="env-id">{env.envId}</span>
        <StateBadge state={env.state} phase={env.phase} />
      </div>
      <div aria-live="polite">
        <Progress env={env} />
      </div>
      {env.state !== "failed" && env.message && <p className="muted small">{env.message.split("\n")[0]}</p>}
      {env.state === "failed" && (
        <FailureCallout env={env}>
          {topWarning && (
            <p className="small">
              <strong>{topWarning.reason}</strong> {topWarning.message} <span className="muted">({topWarning.object})</span>
            </p>
          )}
        </FailureCallout>
      )}
      {env.state === "ready" && (
        <Callout tone="ok" title="Ready">
          {env.running?.some((r) => r.name === "agents") && "Agents, MCP servers and skills are set up. "}
          {connectable ? "Connect to start a session." : <>It runs nothing to connect to: reach it with <code>hangar shell {env.name}</code>.</>}
        </Callout>
      )}
      {stream === "retrying" && <p className="muted small">Reconnecting to the status stream…</p>}
      <div className="form-actions">
        <Link href={`/environments/${encodeURIComponent(env.envId)}`} className="btn btn-ghost" onClick={onDone}>
          Details
        </Link>
        <Button onClick={onDone}>{env.state === "ready" || env.state === "failed" ? "Close" : "Continue in background"}</Button>
        {connectable && (
          <Button variant="primary" icon="link" onClick={onConnect}>
            Connect
          </Button>
        )}
      </div>
    </div>
  );
}
