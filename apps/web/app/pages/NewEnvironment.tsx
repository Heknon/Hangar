import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import type { Environment } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { getHello } from "../lib/shared.ts";
import { useResource } from "../lib/hooks.ts";
import { watchEnvironment } from "../lib/sse.ts";
import { parse as parseJsonc } from "jsonc-parser";
import { sizeText } from "../components/Zones.tsx";
import { Link } from "../lib/router.tsx";
import { KeyValueRows, type Pairs } from "../components/KeyValueRows.tsx";
import { Button, Callout, Checkbox, Dialog, Field, Select, StateBadge, TextInput } from "../components/ui.tsx";
import { FailureCallout, Progress } from "./Environments.tsx";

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
      description={created ? undefined : "A template, a provider to run it on, and optionally a repo to clone."}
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

  const [template, setTemplate] = useState(initialTemplate ?? "");
  const [provider, setProvider] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [repoRef, setRepoRef] = useState("");
  const [useRepoConfig, setUseRepoConfig] = useState(true);
  const [runtimes, setRuntimes] = useState<string[] | undefined>();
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
  const knownRefs = useMemo(() => new Set([...(templates.data ?? []), ...(catalog.data ?? [])].map((t) => t.ref)), [templates.data, catalog.data]);
  const customRef = template && !knownRefs.has(template) && templates.data && catalog.data;

  // Sensible defaults once the lists arrive: the first shared template, the first ready provider, t3-server.
  if (!template && templates.data && !initialTemplate) {
    const first = shared.find((t) => t.name === "default") ?? shared[0] ?? own[0];
    if (first) setTemplate(first.ref);
  }
  // Prefer the user's own providers that last tested fine, then shared ones.
  const usable = (providers.data ?? []).filter((p) => p.lastTest?.ok !== false).sort((a, b) => Number(a.scope !== "user") - Number(b.scope !== "user"));
  if (!provider && providers.data?.length) setProvider((usable[0] ?? providers.data[0])!.name);
  if (runtimes === undefined && hello.data) setRuntimes(hello.data.runtimes.some((r) => r.name === "t3-server") ? ["t3-server"] : []);

  const chosenProvider = providers.data?.find((p) => p.name === provider);
  // Hidden runtimes (test ones like echo) stay requestable by API and CLI; offer them only once chosen.
  const offered = (hello.data?.runtimes ?? []).filter((r) => !r.hidden || runtimes?.includes(r.name));
  const connectable = offered.filter((r) => r.kind !== "none");
  const noConnection = !!hello.data && connectable.length > 0 && !connectable.some((r) => runtimes?.includes(r.name));
  const KIND: Record<string, string> = { ws: "WebSocket", ssh: "SSH", none: "background" };
  const fieldError = (path: string) => (error && isApiError(error) && error.path === path ? error.message : undefined);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const env = await api.environments.create({
        requestId: crypto.randomUUID(),
        ...(template ? { template } : {}),
        ...(provider ? { provider } : {}),
        ...(repoUrl.trim() ? { repo: { url: repoUrl.trim(), ...(repoRef.trim() ? { ref: repoRef.trim() } : {}) }, useRepoConfig } : {}),
        runtimes: runtimes ?? [],
        labels: Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== null)),
      });
      onCreated(env);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="stack">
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
          ) : undefined
        }
      >
        <Select id={`${id}-prov`} value={provider} onChange={(e) => setProvider(e.target.value)}>
          {!providers.data && <option value="">Loading…</option>}
          {(providers.data ?? []).map((p) => (
            <option key={p.name} value={p.name}>
              {p.name} ({p.kind === "operator" ? "shared" : p.kind}){p.lastTest && !p.lastTest.ok ? " (test failed)" : ""}
            </option>
          ))}
        </Select>
      </Field>

      <fieldset className="fieldset">
        <legend>Repository</legend>
        <div className="grid-2">
          <Field label="Git URL" htmlFor={`${id}-repo`} optional error={fieldError("repo.url") ?? fieldError("customizations.hangar.repo.url")}>
            <TextInput id={`${id}-repo`} placeholder="https://git.example.internal/team/app.git" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} inputMode="url" spellCheck={false} />
          </Field>
          <Field label="Ref" htmlFor={`${id}-ref`} optional>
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
        {!hello.data ? (
          <p className="muted small">{hello.error ? "Couldn't load the broker's runtimes." : "Loading…"}</p>
        ) : (
          <div className="check-grid">
            {offered.map((r) => (
              <Checkbox
                key={r.name}
                label={
                  <>
                    <span className="mono">{r.name}</span>
                    <span className="runtime-kind">{KIND[r.kind] ?? r.kind}</span>
                  </>
                }
                hint={`v${r.version}`}
                checked={runtimes?.includes(r.name) ?? false}
                onChange={(on) => setRuntimes((list = []) => (on ? [...list, r.name] : list.filter((x) => x !== r.name)))}
              />
            ))}
          </div>
        )}
        {noConnection && (
          <Callout tone="warn" title="You won't be able to connect">
            No runtime that accepts connections is selected. Pick {connectable.map((r, i) => (
              <span key={r.name}>
                {i > 0 && (i === connectable.length - 1 ? " or " : ", ")}
                <code>{r.name}</code>
              </span>
            ))}{" "}
            to connect from T3 Code or a terminal. Without one, the environment only runs background work.
          </Callout>
        )}
      </fieldset>

      <fieldset className="fieldset">
        <legend>Labels</legend>
        <KeyValueRows value={labels} onChange={setLabels} keyLabel="Label" keyPlaceholder="thread" valuePlaceholder="refactor-invoices" addLabel="Add label" />
      </fieldset>

      {error && (
        <Callout tone="bad" title={isApiError(error) && error.code === "quota_exceeded" ? "Quota reached" : isApiError(error) && error.code === "policy_denied" ? "Not allowed by policy" : "Couldn't create the environment"}>
          {error.message}
        </Callout>
      )}
      <div className="form-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!template || !provider}>
          {noConnection ? "Create without a connection" : "Create environment"}
        </Button>
      </div>
    </form>
  );
}

function CreateProgress({ initial, onDone, onConnect, onUpdate }: { initial: Environment; onDone: () => void; onConnect: () => void; onUpdate: (env: Environment) => void }) {
  const [env, setEnv] = useState(initial);
  const [stream, setStream] = useState<string>("connecting");
  const topWarning = env.diagnostics?.events.find((e) => e.type === "Warning");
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
        <span className="mono">{env.envId}</span>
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
      {env.state === "ready" && <Callout tone="ok" title="Ready">Agents, MCP servers and skills are set up. Connect to start a session.</Callout>}
      {stream === "retrying" && <p className="muted small">Reconnecting to the status stream…</p>}
      <div className="form-actions">
        <Link href={`/environments/${encodeURIComponent(env.envId)}`} className="btn btn-ghost" onClick={onDone}>
          Details
        </Link>
        <Button onClick={onDone}>{env.state === "ready" || env.state === "failed" ? "Close" : "Continue in background"}</Button>
        {env.state === "ready" && (
          <Button variant="primary" icon="link" onClick={onConnect}>
            Connect
          </Button>
        )}
      </div>
    </div>
  );
}
