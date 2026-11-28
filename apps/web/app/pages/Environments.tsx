import { useEffect, useMemo, useRef, useState } from "react";
import type { Endpoint, Environment, State } from "@hangar/protocol";
import { api, type EnvironmentDetail } from "../lib/api.ts";
import { watchEnvironment } from "../lib/sse.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime, shortHash } from "../lib/format.ts";
import { Link, navigate, setQuery, useLocation } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { JsonEditor } from "../components/JsonEditor.tsx";
import {
  Badge,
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
import { ZonesSection } from "../components/Zones.tsx";
import { bytes, SnapshotsSection } from "../components/Snapshots.tsx";
import type { Resumable, ZoneCeiling } from "@hangar/protocol";

/** What people call an environment: its repo, else its ID. */
export const repoName = (env: Pick<Environment, "repo">) => env.repo?.url.replace(/\/+$/, "").split("/").at(-1)?.replace(/\.git$/, "");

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
        `Delete ${repoName(env) ?? env.envId}?`,
        <div className="stack-sm">
          <p>The environment and its disk are removed{env.zones?.live ? `, and its ${env.zones.live} zone${env.zones.live === 1 ? "" : "s"} with everything deployed in them` : ""}.</p>
          <p className="muted">If snapshots are on, it can be resumed later from the newest one, uncommitted work included.</p>
        </div>,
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
        description="Workspaces your agents run in. They keep running when you disconnect."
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
          icon="environments"
          title="No environments yet"
          action={
            <Button variant="primary" icon="plus" onClick={() => setQuery({ new: "1" }, { replace: false })}>
              Create your first environment
            </Button>
          }
        >
          <p>Pick a template and a provider, and Hangar brings up a workspace with your agents, MCP servers and skills configured.</p>
          <p className="muted">
            No provider yet? <Link href="/providers/new">Add your Kubernetes or OpenShift cluster</Link>.
          </p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table env-table">
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col">State</th>
                <th scope="col" className="hide-sm">
                  Template
                </th>
                <th scope="col" className="hide-md">
                  Provider
                </th>
                <th scope="col" className="hide-lg">
                  Created
                </th>
                <th scope="col" className="hide-sm">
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
                      {repoName(env) ? <span className="env-title">{repoName(env)}</span> : <span className="mono">{env.envId}</span>}
                    </Link>
                    <div className="env-sub">
                      {repoName(env) && <span className="mono muted small">{env.envId}</span>}
                      {env.zones && env.zones.live > 0 && (
                        <span className="zone-chip">
                          <Icon name="zone" size={12} />
                          {env.zones.live} zone{env.zones.live === 1 ? "" : "s"}
                        </span>
                      )}
                      {env.zones && env.zones.pending > 0 && <span className="zone-chip zone-chip-wait">{env.zones.pending} waiting for approval</span>}
                      {Object.entries(env.labels)
                        .slice(0, 2)
                        .map(([k, v]) => (
                          <span key={k} className="label-chip">
                            {k}={v}
                          </span>
                        ))}
                      <span className="show-sm muted">{env.template}</span>
                    </div>
                  </td>
                  <td>
                    <StateBadge state={env.state} phase={env.phase} /> <HealthBadges env={env} />
                    {env.recovery && !env.recovery.gaveUp ? (
                      <div className="env-failure text-warn" title={env.recovery.lastProblem.message}>
                        Restarting ({env.recovery.attempt} of {env.recovery.maxAttempts}): {env.recovery.lastProblem.message}
                      </div>
                    ) : (
                      (env.state === "failed" || env.phase === "degraded") &&
                      (env.problem?.message ?? env.message) && (
                        <div className="env-failure" title={env.message}>
                          {(env.problem?.message ?? env.message ?? "").split("\n")[0]}
                        </div>
                      )
                    )}
                  </td>
                  <td className="hide-sm">{env.template ?? <span className="muted">none</span>}</td>
                  <td className="hide-md">{env.provider}</td>
                  <td className="hide-lg" title={absoluteTime(env.createdAt)}>
                    {relativeTime(env.createdAt, now)}
                  </td>
                  <td className="hide-sm" title={`Last active ${absoluteTime(env.lastActiveAt)}; created ${absoluteTime(env.createdAt)}`}>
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
      <ResumableSection onResumed={(env) => list.set((all = []) => [env, ...all.filter((e) => e.envId !== env.envId)])} />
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
        <Button size="sm" variant={compact ? "secondary" : "primary"} icon="link" onClick={onConnect}>
          Connect
        </Button>
      )}
      {canStart && (
        <Button size="sm" icon="play" busy={busy === "start"} onClick={() => onAction("start")}>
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
  const hangar = (spec?.customizations as { hangar?: { zones?: ZoneCeiling; volume?: { name: string; scope: string; access: string } } } | undefined)?.hangar;
  const ceiling = hangar?.zones;
  const volume = hangar?.volume;

  return (
    <Dialog
      open={!!envId}
      onClose={onClose}
      variant="drawer"
      size="lg"
      title={env && repoName(env) ? repoName(env) : <span className="mono">{envId}</span>}
      description={env && repoName(env) ? <span className="mono">{envId}</span> : undefined}
    >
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
          {env.state === "failed" && !env.recovery?.gaveUp && (
            <Callout tone="bad" title={env.problem?.message ?? `Failed${env.phase ? ` during ${env.phase}` : ""}`}>
              {env.message ? <pre className="failure-log">{env.message}</pre> : <p>The provider did not report a reason.</p>}
              <p className="muted small">
                {env.problem?.code === "bootstrap_failed"
                  ? "Fix the template or repo config, then Retry. The disk is kept, so the clone isn't repeated."
                  : env.problem && !env.problem.retryable
                    ? "Retrying won't help until the cause is fixed."
                    : "Retry starts it again; the disk is kept."}
              </p>
            </Callout>
          )}
          {env.state === "ready" && env.phase === "degraded" && !env.recovery && (
            <Callout tone="warn" title="Degraded">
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
            <dd>{env.template ?? <span className="muted">none</span>}</dd>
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
            <dd>{hasRuntime ? env.runtimes.map((r) => <Badge key={r.name}>{r.version ? `${r.name}@${r.version}` : r.name}</Badge>) : <span className="muted">none</span>}</dd>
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
            {volume && (
              <>
                <dt>Storage</dt>
                <dd>
                  {volume.name}{" "}
                  <span className="muted small">
                    {volume.scope === "environment" ? "its own disk" : volume.scope === "user" ? "shared by your environments" : `shared by every ${env.template ?? "template"} environment`}
                    {volume.access === "exclusive" && volume.scope !== "environment" ? ", one running at a time" : ""}
                  </span>
                </dd>
              </>
            )}
            {env.repo && (
              <>
                <dt>Repo</dt>
                <dd className="mono small">
                  {env.repo.url}
                  {env.repo.ref ? ` @ ${env.repo.ref}` : ""}
                </dd>
              </>
            )}
            <dt>Spec hash</dt>
            <dd className="mono small">
              <span title={env.specHash}>{shortHash(env.specHash)}</span> <CopyButton value={env.specHash} label="Copy hash" />
            </dd>
          </dl>
          <ZonesSection envId={env.envId} ceiling={ceiling} envActive={env.state !== "stopped" && env.state !== "stopping"} />
          <SnapshotsSection envId={env.envId} />
          <details className="spec-details">
            <summary className="section-title">Resolved spec</summary>
            {specText ? (
              <JsonEditor value={specText} readOnly label="Resolved spec" minLines={8} />
            ) : (
              <p className="muted small">The broker didn't include the resolved spec for this environment.</p>
            )}
          </details>
        </div>
      )}
    </Dialog>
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
            <strong>{endpoint.runtime}</strong> <Badge tone="accent">WebSocket</Badge>
          </div>
          <a className="btn btn-primary btn-sm" href={openUrl} target="_blank" rel="noreferrer noopener">
            <Icon name="external" size={14} /> Open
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
          <strong>{endpoint.runtime}</strong> <Badge>SSH</Badge>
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


/** Deleted environments that a snapshot can bring back, newest first. */
function ResumableSection({ onResumed }: { onResumed: (env: Environment) => void }) {
  const resumable = useResource(() => api.environments.resumable(), []);
  const toast = useToast();
  const now = useNow(30_000);
  const [busy, setBusy] = useState<string>();
  const items = resumable.data ?? [];
  if (!items.length) return null;
  const resume = async (item: Resumable) => {
    setBusy(item.environment.envId);
    try {
      const env = await api.environments.resume(item.environment.envId);
      onResumed(env);
      toast.ok(`Resuming ${repoName(item.environment) ?? item.environment.envId} from the snapshot of ${relativeTime(item.latest.createdAt, now)}`);
      resumable.reload();
      navigate(`/environments/${encodeURIComponent(env.envId)}`);
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <section className="resumable" aria-labelledby="resumable-title">
      <h2 className="subsection-title" id="resumable-title">
        Deleted, can be resumed
      </h2>
      <div className="table-wrap">
        <table className="table resume-table">
          <thead>
            <tr>
              <th scope="col">Environment</th>
              <th scope="col" className="hide-sm">
                Template
              </th>
              <th scope="col">Newest snapshot</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.environment.envId}>
                <td>
                  <span className="env-title">{repoName(item.environment) ?? item.environment.envId}</span>
                  <div className="env-sub">
                    <span className="mono muted small">{item.environment.envId}</span>
                  </div>
                </td>
                <td className="hide-sm">{item.environment.template ?? <span className="muted">none</span>}</td>
                <td title={absoluteTime(item.latest.createdAt)}>
                  {relativeTime(item.latest.createdAt, now)}
                  <div className="muted small">
                    {bytes(item.latest.size)} · {item.snapshots} kept
                  </div>
                </td>
                <td className="row-actions">
                  {item.resumedAs ? (
                    <Link href={`/environments/${encodeURIComponent(item.resumedAs)}`} className="small">
                      Resumed as {item.resumedAs}
                    </Link>
                  ) : (
                    <Button size="sm" icon="history" busy={busy === item.environment.envId} onClick={() => resume(item)}>
                      Resume
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
