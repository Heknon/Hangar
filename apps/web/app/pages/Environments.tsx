import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Endpoint, Environment, State } from "@hangar/protocol";
import { api, type EnvironmentDetail } from "../lib/api.ts";
import { watchEnvironment } from "../lib/sse.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, failureSummary, relativeTime, shortHash } from "../lib/format.ts";
import { Link, navigate, setQuery, useLocation } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { JsonEditor } from "../components/JsonEditor.tsx";
import {
  Button,
  Callout,
  CodeBlock,
  CopyButton,
  Dialog,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  SecretValue,
  StateBadge,
  useConfirm,
  useToast,
} from "../components/ui.tsx";
import { HealthBadges, lifecycleDeadlines, RecoveryBanner, Why } from "../components/EnvHealth.tsx";
import { NewEnvironmentDialog } from "./NewEnvironment.tsx";

const TRANSITIONAL: ReadonlySet<State> = new Set(["pending", "provisioning", "bootstrapping", "stopping"]);
/** Browsers allow ~6 HTTP/1.1 connections per origin; keep streams well under that. */
const MAX_STREAMS = 4;

/**
 * Keep a list of environments live: one SSE stream per environment that is changing (and the one
 * open in the drawer), plus a slow list refresh for everything else.
 */
function useLiveEnvironments(list: ReturnType<typeof useResource<Environment[]>>, focusId?: string) {
  const ids = useMemo(() => {
    const items = list.data ?? [];
    const changing = items.filter((e) => TRANSITIONAL.has(e.state)).map((e) => e.envId);
    const wanted = focusId && items.some((e) => e.envId === focusId) ? [focusId, ...changing.filter((id) => id !== focusId)] : changing;
    return wanted.slice(0, MAX_STREAMS);
  }, [list.data, focusId]);
  const key = ids.join(",");
  const streams = useRef(new Map<string, AbortController>());
  const { set, reload } = list;

  useEffect(() => {
    const wanted = new Set(key ? key.split(",") : []);
    for (const [id, controller] of streams.current) {
      if (!wanted.has(id)) {
        controller.abort();
        streams.current.delete(id);
      }
    }
    for (const id of wanted) {
      if (streams.current.has(id)) continue;
      const controller = new AbortController();
      streams.current.set(id, controller);
      watchEnvironment(
        id,
        (env) => set((items = []) => (env.state === "deleted" ? items.filter((e) => e.envId !== env.envId) : items.map((e) => (e.envId === env.envId ? env : e)))),
        {
          signal: controller.signal,
          onState: (s) => {
            if (s === "closed" && streams.current.get(id) === controller) streams.current.delete(id);
          },
        },
      );
    }
  }, [key, set]);

  useEffect(() => {
    const all = streams.current;
    return () => {
      for (const controller of all.values()) controller.abort();
      all.clear();
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), 20_000);
    const onFocus = () => reload();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [reload]);
}

export function EnvironmentsPage({ envId }: { envId?: string }) {
  const list = useResource(() => api.environments.list(), []);
  const { query } = useLocation();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [connectId, setConnectId] = useState<string>();
  const [busy, setBusy] = useState<Record<string, string>>({});
  const now = useNow(30_000);
  useLiveEnvironments(list, envId);

  const newOpen = query.get("new") === "1";
  const items = list.data ?? [];
  const selected = envId ? items.find((e) => e.envId === envId) : undefined;

  const act = async (env: Environment, action: "start" | "stop" | "delete") => {
    if (action === "delete") {
      const ok = await confirm(
        `Delete ${env.envId}?`,
        <p>
          The environment and its disk are removed. Anything not pushed from <code>{"/workspace"}</code> is lost. This can't be undone.
        </p>,
      );
      if (!ok) return;
    }
    setBusy((b) => ({ ...b, [env.envId]: action }));
    try {
      if (action === "delete") {
        await api.environments.remove(env.envId);
        list.set((all = []) => all.map((e) => (e.envId === env.envId ? { ...e, state: "stopping", phase: "deleting" } : e)));
        toast.ok(`Deleting ${env.envId}`);
        if (envId === env.envId) navigate("/environments");
      } else {
        const next = action === "start" ? await api.environments.start(env.envId) : await api.environments.stop(env.envId);
        list.set((all = []) => all.map((e) => (e.envId === env.envId ? next : e)));
      }
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy((b) => {
        const { [env.envId]: _, ...rest } = b;
        return rest;
      });
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="Environments"
        description="Each one is a container on a provider's cluster with your agents, MCP servers and repo set up. It keeps running after you disconnect and stops on its own when idle."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setQuery({ new: "1" }, { replace: false })}>
            New environment
          </Button>
        }
      />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading label="Loading environments" />
      ) : items.length === 0 ? (
        <Empty
          title="No environments"
          action={
            <Button variant="primary" icon="plus" onClick={() => setQuery({ new: "1" }, { replace: false })}>
              New environment
            </Button>
          }
        >
          <p>
            Create one here, or from a terminal with <code>hangar create --template default --wait</code>.
          </p>
          <p className="muted">
            Nowhere to run it? <Link href="/providers/new">Add a Kubernetes or OpenShift namespace</Link> as a provider.
          </p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table env-table">
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col" className="hide-sm">
                  State
                </th>
                <th scope="col" className="hide-sm">
                  Template and provider
                </th>
                <th scope="col" className="hide-lg">
                  Created
                </th>
                <th scope="col" className="hide-xl">
                  Last active
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((env) => (
                <tr key={env.envId} className={env.envId === envId ? "selected" : undefined}>
                  <td>
                    <Link href={`/environments/${encodeURIComponent(env.envId)}`} className="env-name">
                      {env.envId}
                    </Link>
                    {Object.keys(env.labels).length > 0 && (
                      <div className="env-sub">
                        {Object.entries(env.labels)
                          .slice(0, 2)
                          .map(([k, v]) => (
                            <span key={k} className="label-chip" title={`${k}=${v}`}>
                              {k}={v}
                            </span>
                          ))}
                      </div>
                    )}
                    <div className="env-meta">
                      <StateBadge state={env.state} phase={env.phase} /> · <span className="mono">{env.template ?? "no template"}</span> · {env.provider} · <span className="nowrap">{relativeTime(env.lastActiveAt, now)}</span>
                    </div>
                    <div className="show-sm">
                      <EnvProblem env={env} />
                    </div>
                  </td>
                  <td className="hide-sm state-cell">
                    <StateBadge state={env.state} phase={env.phase} /> <HealthBadges env={env} code={false} />
                    <EnvProblem env={env} />
                  </td>
                  <td className="hide-sm nowrap">
                    {env.template ? <span className="mono small">{env.template}</span> : <span className="muted">no template</span>}
                    <div className="cell-sub">
                      {env.provider}
                      <span className="only-xl"> · active {relativeTime(env.lastActiveAt, now)}</span>
                    </div>
                  </td>
                  <td className="hide-lg nowrap" title={absoluteTime(env.createdAt)}>
                    {relativeTime(env.createdAt, now)}
                  </td>
                  <td className="hide-xl nowrap" title={`Last active ${absoluteTime(env.lastActiveAt)}; created ${absoluteTime(env.createdAt)}`}>
                    {relativeTime(env.lastActiveAt, now)}
                  </td>
                  <td className="row-actions">
                    <EnvActions env={env} busy={busy[env.envId]} onAction={(a) => act(env, a)} onConnect={() => setConnectId(env.envId)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirmDialog}
      <NewEnvironmentDialog
        open={newOpen}
        initialTemplate={query.get("template") ?? undefined}
        onClose={() => setQuery({ new: undefined, template: undefined })}
        onCreated={(env) => list.set((all = []) => [env, ...all.filter((e) => e.envId !== env.envId)])}
        onConnect={(id) => {
          setQuery({ new: undefined, template: undefined });
          setConnectId(id);
        }}
      />
      <ConnectDialog envId={connectId} onClose={() => setConnectId(undefined)} />
      <EnvironmentDrawer
        envId={envId}
        live={selected}
        onClose={() => navigate("/environments")}
        onAction={(a) => selected && act(selected, a)}
        onConnect={() => envId && setConnectId(envId)}
        busy={envId ? busy[envId] : undefined}
      />
    </div>
  );
}

/** One line under the state: what is failing, said once. */
function EnvProblem({ env }: { env: Environment }) {
  if (env.recovery && !env.recovery.gaveUp) {
    return (
      <div className="env-failure text-warn" title={env.recovery.lastProblem.message}>
        Restarting ({env.recovery.attempt} of {env.recovery.maxAttempts}): {env.recovery.lastProblem.message}
      </div>
    );
  }
  if (env.state !== "failed" && env.phase !== "degraded") return null;
  const failure = failureSummary(env);
  if (!failure.text) return null;
  return (
    <div className="env-failure" title={[env.problem?.message, env.message].filter(Boolean).join("\n")}>
      {failure.step && <span className="mono">{failure.step}</span>}
      {failure.text}
    </div>
  );
}

function EnvActions({
  env,
  busy,
  onAction,
  onConnect,
  compact = true,
}: {
  env: Environment;
  busy: string | undefined;
  onAction: (a: "start" | "stop" | "delete") => void;
  onConnect: () => void;
  compact?: boolean;
}) {
  const canStart = env.state === "stopped" || env.state === "failed";
  const canStop = env.state === "ready" || env.state === "bootstrapping" || env.state === "provisioning" || env.state === "pending";
  return (
    <div className="actions">
      {env.state === "ready" && (
        <Button size="sm" variant={compact ? "secondary" : "primary"} onClick={onConnect}>
          Connect
        </Button>
      )}
      {canStart && (
        <Button size="sm" busy={busy === "start"} onClick={() => onAction("start")}>
          {env.state === "failed" ? "Retry" : "Start"}
        </Button>
      )}
      {canStop && (
        <Button size="sm" variant="ghost" icon="stop" busy={busy === "stop"} onClick={() => onAction("stop")} aria-label={`Stop ${env.envId}`} title="Stop">
          {compact ? undefined : "Stop"}
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        icon="trash"
        busy={busy === "delete"}
        disabled={env.state === "stopping"}
        onClick={() => onAction("delete")}
        aria-label={`Delete ${env.envId}`}
        title="Delete"
      >
        {compact ? undefined : "Delete"}
      </Button>
    </div>
  );
}

function EnvironmentDrawer({
  envId,
  live,
  onClose,
  onAction,
  onConnect,
  busy,
}: {
  envId: string | undefined;
  live: Environment | undefined;
  onClose: () => void;
  onAction: (a: "start" | "stop" | "delete") => void;
  onConnect: () => void;
  busy: string | undefined;
}) {
  const detail = useResource<EnvironmentDetail | undefined>(() => (envId ? api.environments.get(envId) : Promise.resolve(undefined)), [envId]);
  const env: EnvironmentDetail | undefined = live ? { ...detail.data, ...live } : detail.data;
  const now = useNow(30_000);
  const spec = detail.data?.spec;
  const specText = useMemo(() => (spec ? JSON.stringify(spec, null, 2) : ""), [spec]);
  const hasRuntime = (env?.runtimes.length ?? 0) > 0;
  const deadlines = env ? lifecycleDeadlines(env, now) : {};

  return (
    <Dialog open={!!envId} onClose={onClose} variant="drawer" size="lg" title={<span className="mono">{envId}</span>} description={env?.template ? `from ${env.template} on ${env.provider}` : undefined}>
      {detail.error !== undefined && !env ? (
        <ErrorState error={detail.error} onRetry={detail.reload} />
      ) : !env ? (
        <Loading />
      ) : (
        <div className="stack">
          <div className="drawer-status" aria-live="polite">
            <StateBadge state={env.state} phase={env.phase} />
            <HealthBadges env={env} />
            <EnvActions env={env} busy={busy} onAction={onAction} onConnect={onConnect} compact={false} />
          </div>
          <RecoveryBanner env={env} />
          {env.state === "failed" && !env.recovery?.gaveUp && <FailureCallout env={env} />}
          {env.state === "ready" && env.phase === "degraded" && !env.recovery && (
            <Callout tone="warn" title="Degraded: some runtimes are down">
              {env.message}
            </Callout>
          )}
          {env.state !== "failed" && env.phase !== "degraded" && env.message && <Callout tone="info">{env.message}</Callout>}
          {env.diagnostics && <Why diagnostics={env.diagnostics} now={now} />}
          {(env.state === "provisioning" || env.state === "bootstrapping" || env.state === "pending") && <Progress env={env} />}
          <dl className="facts">
            <dt>Owner</dt>
            <dd>{env.owner}</dd>
            <dt>Provider</dt>
            <dd>{env.provider}</dd>
            <dt>Template</dt>
            <dd className="mono">{env.template ?? "—"}</dd>
            <dt>Created</dt>
            <dd title={absoluteTime(env.createdAt)}>{relativeTime(env.createdAt, now)}</dd>
            <dt>Last active</dt>
            <dd title={absoluteTime(env.lastActiveAt)}>{relativeTime(env.lastActiveAt, now)}</dd>
            {(deadlines.stops || deadlines.deleted) && (
              <>
                <dt>Lifecycle</dt>
                <dd>{[deadlines.stops, deadlines.deleted].filter(Boolean).join(" · ")}</dd>
              </>
            )}
            <dt>Runtimes</dt>
            <dd className="mono small">{hasRuntime ? env.runtimes.map((r) => (r.version ? `${r.name}@${r.version}` : r.name)).join(", ") : <span className="muted">none</span>}</dd>
            <dt>Labels</dt>
            <dd>
              {Object.keys(env.labels).length ? (
                Object.entries(env.labels).map(([k, v]) => (
                  <span key={k} className="label-chip">
                    {k}={v}
                  </span>
                ))
              ) : (
                <span className="muted">none</span>
              )}
            </dd>
            <dt>Spec hash</dt>
            <dd>
              <span className="mono small" title={env.specHash}>
                {shortHash(env.specHash)}
              </span>
              <CopyButton value={env.specHash} label="Copy" />
            </dd>
          </dl>
          <section>
            <h3 className="section-title">Resolved spec</h3>
            {specText ? (
              <JsonEditor value={specText} readOnly label="Resolved spec" minLines={8} />
            ) : (
              <p className="muted small">The broker didn't include the resolved spec for this environment.</p>
            )}
          </section>
        </div>
      )}
    </Dialog>
  );
}

/** The failure, said once: the step and message as the title, then only the log lines that add something. */
export function FailureCallout({ env, children }: { env: Environment; children?: ReactNode }) {
  const failure = failureSummary(env);
  return (
    <Callout
      tone="bad"
      title={
        failure.text ? (
          <>
            {failure.step && <span className="mono">{failure.step}</span>} {failure.text}
          </>
        ) : (
          `Failed${env.phase ? ` during ${env.phase}` : ""}`
        )
      }
    >
      {failure.log ? <pre className="failure-log">{failure.log}</pre> : !failure.text && <p>The provider did not report a reason.</p>}
      {children}
      <p className="muted small">
        {env.problem?.code === "bootstrap_failed"
          ? "Fix the template or the repo's config, then Retry. The disk is kept, so the clone isn't repeated."
          : env.problem && !env.problem.retryable
            ? "Retrying won't help until the cause is fixed."
            : "Retry starts it again; the disk is kept."}
      </p>
    </Callout>
  );
}

const STEPS: { state: State; label: string }[] = [
  { state: "pending", label: "Queued" },
  { state: "provisioning", label: "Provisioning" },
  { state: "bootstrapping", label: "Bootstrapping" },
  { state: "ready", label: "Ready" },
];

export function Progress({ env }: { env: Environment }) {
  const index = env.state === "failed" ? -1 : STEPS.findIndex((s) => s.state === env.state);
  return (
    <ol className="progress" aria-label="Progress">
      {STEPS.map((step, i) => {
        const status = index === -1 ? "todo" : i < index || env.state === "ready" ? "done" : i === index ? "current" : "todo";
        return (
          <li key={step.state} className={`progress-${status}`} aria-current={status === "current" ? "step" : undefined}>
            <span className="progress-mark" aria-hidden="true">
              {status === "done" ? <Icon name="check" size={12} /> : i + 1}
            </span>
            <span>
              {step.label}
              {status === "current" && env.phase && <span className="progress-phase">{env.phase}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function ConnectDialog({ envId, onClose }: { envId: string | undefined; onClose: () => void }) {
  const result = useResource(() => (envId ? api.environments.connect(envId) : Promise.resolve(undefined)), [envId]);
  return (
    <Dialog open={!!envId} onClose={onClose} title="Connect" description={envId ? <span className="mono">{envId}</span> : undefined} size="lg">
      {result.error !== undefined ? (
        <ErrorState error={result.error} onRetry={result.reload} />
      ) : !result.data ? (
        <Loading label="Minting connection tokens" />
      ) : result.data.endpoints.length === 0 ? (
        <Callout tone="info" title="Nothing to connect to">
          This environment runs no runtime that accepts connections. Create it with a runtime such as <code>t3-server</code> or <code>sshd</code>.
        </Callout>
      ) : (
        <div className="stack">
          {result.data.endpoints.map((endpoint, i) => (
            <EndpointCard key={`${endpoint.runtime}-${i}`} endpoint={endpoint} />
          ))}
          <p className="muted small">Tokens are short-lived and scoped to this environment. Connect again for fresh ones.</p>
        </div>
      )}
    </Dialog>
  );
}

function EndpointCard({ endpoint }: { endpoint: Endpoint }) {
  if (endpoint.kind === "ws") {
    const openUrl = endpoint.token ? `${endpoint.url.replace(/^ws(s?):/, "http$1:")}${endpoint.url.includes("?") ? "&" : "?"}hangar_token=${encodeURIComponent(endpoint.token)}` : endpoint.url.replace(/^ws(s?):/, "http$1:");
    return (
      <section className="endpoint card-inset">
        <header className="endpoint-head">
          <div>
            <strong>{endpoint.runtime}</strong>
            <span className="endpoint-kind">WebSocket</span>
          </div>
          <a className="btn btn-primary btn-sm" href={openUrl} target="_blank" rel="noreferrer noopener">
            Open <Icon name="external" size={14} />
          </a>
        </header>
        <div className="endpoint-row">
          <span className="endpoint-label">URL</span>
          <code className="endpoint-value">{endpoint.url}</code>
          <CopyButton value={endpoint.url} />
        </div>
        {endpoint.token && (
          <div className="endpoint-row">
            <span className="endpoint-label">Token</span>
            <SecretValue value={endpoint.token} label="Connection token" />
          </div>
        )}
        {endpoint.expiresAt && <p className="muted small">Expires {relativeTime(endpoint.expiresAt)} ({absoluteTime(endpoint.expiresAt)})</p>}
      </section>
    );
  }
  const command = [
    "ssh",
    endpoint.port !== 22 ? `-p ${endpoint.port}` : "",
    endpoint.jump ? `-J ${endpoint.jump}` : "",
    endpoint.proxyCommand ? `-o ProxyCommand='${endpoint.proxyCommand}'` : "",
    `${endpoint.user}@${endpoint.host}`,
  ]
    .filter(Boolean)
    .join(" ");
  const knownHosts = endpoint.hostKey ? `[${endpoint.host}]:${endpoint.port} ${endpoint.hostKey}` : undefined;
  return (
    <section className="endpoint card-inset">
      <header className="endpoint-head">
        <div>
          <strong>{endpoint.runtime}</strong>
          <span className="endpoint-kind">SSH</span>
        </div>
      </header>
      <CodeBlock code={command} label="Copy command" />
      {endpoint.credential.value && (
        <div className="endpoint-row">
          <span className="endpoint-label">{endpoint.credential.type === "cert" ? "Certificate" : "Private key"}</span>
          <SecretValue value={endpoint.credential.value} label="SSH credential" />
        </div>
      )}
      {endpoint.credential.privateKey && (
        <div className="endpoint-row">
          <span className="endpoint-label">Private key</span>
          <SecretValue value={endpoint.credential.privateKey} label="SSH private key" />
        </div>
      )}
      {knownHosts && (
        <div className="endpoint-row">
          <span className="endpoint-label">known_hosts</span>
          <code className="endpoint-value">{knownHosts}</code>
          <CopyButton value={knownHosts} />
        </div>
      )}
      {endpoint.credential.expiresAt && <p className="muted small">Credential expires {relativeTime(endpoint.credential.expiresAt)}</p>}
    </section>
  );
}

