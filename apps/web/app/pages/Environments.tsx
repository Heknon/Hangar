import { useEffect, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { CONTROL_RUNTIME, EnvironmentName, type Endpoint, type Environment, type PauseDescriptor, type Resumable, type Snapshot, type State, type ZoneCeiling } from "@islet/protocol";
import { api, describeError, isApiError, type EnvironmentDetail } from "../lib/api.ts";
import { applyEvent, filtersFrom, hasFilters, listQuery, STATE_FILTERS, type EnvFilters, type EnvPage, type StateFilter } from "../lib/envlist.ts";
import { watchEnvironment, watchEnvironments } from "../lib/sse.ts";
import { useNow, useResource, type Resource } from "../lib/hooks.ts";
import { absoluteTime, failureSummary, relativeTime, shortHash } from "../lib/format.ts";
import { loadSession } from "../lib/session.ts";
import { getHello } from "../lib/shared.ts";
import { Link, navigate, setQuery, useLocation } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { JsonEditor } from "../components/JsonEditor.tsx";
import {
  Button,
  Callout,
  Checkbox,
  CodeBlock,
  CopyButton,
  copyText,
  cx,
  Dialog,
  Empty,
  ErrorState,
  Loading,
  OverflowMenu,
  PageHeader,
  SecretValue,
  Segmented,
  Select,
  Badge,
  StateBadge,
  Tabs,
  useConfirm,
  useKeepFocus,
  useToast,
  type MenuAction,
} from "../components/ui.tsx";
import { HealthBadges, lifecycleDeadlines, RecoveryBanner, Why } from "../components/EnvHealth.tsx";
import { NewEnvironmentDialog } from "./NewEnvironment.tsx";
import { ZonesSection } from "../components/Zones.tsx";
import { SnapshotsSection } from "../components/Snapshots.tsx";
import { ForkPanel } from "../components/Fork.tsx";
import { MovePanel } from "../components/Move.tsx";
import { SharingSection } from "../components/Sharing.tsx";
import { PortsSection } from "../components/Ports.tsx";
import { BudgetBanner, CostSection } from "../components/Cost.tsx";
import { billingText, needsConfirm, PauseButton, PauseConfirmBody, pauseMenuActions, resumeText, survivesText } from "../components/Pause.tsx";
import { capitalize, stateWords } from "../lib/pauseWords.ts";

/** What a row or the drawer asks for; a pause names the level picked, or none for the broker's choice. */
type EnvAction = "resume" | "delete" | { pause: PauseDescriptor | undefined };

/** The repository's name, which is what people recognize an environment by. */
export const repoName = (env: Pick<Environment, "repo">) => env.repo?.url.replace(/\/+$/, "").split("/").at(-1)?.replace(/\.git$/, "");

const PROGRESS_STEPS: State[] = ["pending", "provisioning", "bootstrapping", "ready"];

/**
 * Keep the loaded rows live with the all-environments stream (one connection, whatever the page
 * size), and the drawer's environment with its own stream when the list doesn't have it.
 */
function useLiveEnvironments(list: Resource<EnvPage>, filters: EnvFilters, focusId: string | undefined, onFocused: (env: Environment) => void) {
  const { set } = list;
  const current = useRef({ filters, loaded: false });
  current.current = { filters, loaded: list.data !== undefined && !list.loading };
  useEffect(() => {
    const controller = new AbortController();
    watchEnvironments(
      (env) => {
        if (!current.current.loaded) return;
        set((page = { items: [] }) => applyEvent(page, env, current.current.filters));
      },
      { signal: controller.signal },
    );
    return () => controller.abort();
  }, [set]);

  const listed = !!focusId && !!list.data?.items.some((e) => e.envId === focusId);
  const focused = useRef(onFocused);
  focused.current = onFocused;
  useEffect(() => {
    if (!focusId || listed) return;
    const controller = new AbortController();
    watchEnvironment(focusId, (env) => focused.current(env), { signal: controller.signal });
    return () => controller.abort();
  }, [focusId, listed]);
}

export function EnvironmentsPage({ envId }: { envId?: string }) {
  const { query } = useLocation();
  const deletedView = query.get("view") === "deleted";

  return (
    <div className="page">
      <PageHeader
        title="Environments"
        description="Each one is a container on a provider's cluster with your agents, MCP servers and repo set up. It keeps running after you disconnect and pauses on its own when idle."
        actions={
          <Button variant="primary" icon="plus" onClick={() => (deletedView ? navigate("/environments?new=1") : setQuery({ new: "1" }, { replace: false }))}>
            New environment
          </Button>
        }
      />
      <Tabs
        label="Environments"
        value={deletedView ? "deleted" : "live"}
        tabs={[
          { value: "live", label: "Environments" },
          { value: "deleted", label: "Recently deleted" },
        ]}
        onChange={(view) => navigate(view === "deleted" ? "/environments?view=deleted" : "/environments")}
      />
      {!deletedView && <BudgetBanner />}
      {deletedView ? <DeletedEnvironments /> : <LiveEnvironments envId={envId} />}
    </div>
  );
}

function LiveEnvironments({ envId }: { envId: string | undefined }) {
  const { query } = useLocation();
  const filters = filtersFrom(query);
  const search = query.size ? `?${query}` : "";
  const [connectId, onConnect] = useState<string>();
  const filterKey = JSON.stringify(listQuery(filters));
  const list = useResource<EnvPage>(() => api.environments.list(listQuery(filters)), [filterKey]);
  const [more, setMore] = useState<"loading" | unknown>();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [focused, setFocused] = useState<Environment>();
  const now = useNow(30_000);
  useLiveEnvironments(list, filters, envId, setFocused);
  const templates = useResource(() => api.templates.list(), []);
  const providers = useResource(() => api.providers.list(), []);

  const items = list.data?.items ?? [];
  const selected = envId ? (items.find((e) => e.envId === envId) ?? (focused?.envId === envId ? focused : undefined)) : undefined;
  const filtered = hasFilters(filters);
  const options = (known: string[] | undefined, seen: (string | undefined)[], chosen: string) =>
    [...new Set([...(known ?? []), ...seen.filter((v): v is string => !!v), ...(chosen ? [chosen] : [])])].sort();
  const templateOptions = options(templates.data?.map((t) => t.ref), items.map((e) => e.template), filters.template);
  const providerOptions = options(providers.data?.map((p) => p.name), items.map((e) => e.provider), filters.provider);

  const loadMore = async () => {
    const cursor = list.data?.nextCursor;
    if (!cursor) return;
    setMore("loading");
    try {
      const page = await api.environments.list({ ...listQuery(filters), cursor });
      list.set((current = { items: [] }) => {
        const have = new Set(current.items.map((e) => e.envId));
        return { items: [...current.items, ...page.items.filter((e) => !have.has(e.envId))], nextCursor: page.nextCursor };
      });
      setMore(undefined);
    } catch (error) {
      setMore(error);
    }
  };

  const replace = (env: Environment, next: Environment) => list.set((page = { items: [] }) => ({ ...page, items: page.items.map((e) => (e.envId === env.envId ? next : e)) }));
  const act = async (env: Environment, action: EnvAction) => {
    if (typeof action === "object" && action.pause && needsConfirm(action.pause)) {
      const level = action.pause;
      if (!(await confirm(`${level.label} ${env.name}?`, <PauseConfirmBody level={level} env={env} />, level.label, "primary"))) return;
    }
    // Its named snapshots, so the confirm can offer to keep them (none, or unreadable: nothing to offer).
    const keep = { value: false };
    if (action === "delete") {
      const named = (await api.environments.snapshots(env.envId).catch((): Snapshot[] => [])).filter((s) => s.name);
      const ok = await confirm(`Delete ${env.name}?`, <DeleteConfirmBody env={env} named={named} keep={keep} />);
      if (!ok) return;
    }
    const label = typeof action === "object" ? "pause" : action;
    setBusy((b) => ({ ...b, [env.envId]: label }));
    try {
      if (action === "delete") {
        await api.environments.remove(env.envId, { keepSnapshots: keep.value });
        replace(env, { ...env, state: "pausing", phase: "deleting" });
        toast.ok(`Deleting ${env.name}`);
        if (envId === env.envId) navigate("/environments");
      } else {
        replace(env, action === "resume" ? await api.environments.resume(env.envId) : await api.environments.pause(env.envId, action.pause?.level));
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
    <>
      <FilterBar filters={filters} templates={templateOptions} providers={providerOptions} />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading label="Loading environments" />
      ) : items.length === 0 && filtered ? (
        <Empty
          title="No environments match these filters"
          action={
            <Button size="sm" onClick={() => navigate("/environments")}>
              Clear filters
            </Button>
          }
        >
          <p>Search looks at names, IDs, labels and templates.</p>
        </Empty>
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
            Create one here, or from a terminal with <code>islet new my-app</code>.
          </p>
          <p className="muted">
            Nowhere to run it? <Link href="/providers/new">Add a Kubernetes or OpenShift namespace</Link> as a provider.
          </p>
        </Empty>
      ) : (
        <>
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
                      <Link href={`/environments/${encodeURIComponent(env.envId)}${search}`} className="env-name">
                        {env.name}
                      </Link>{" "}
                      <span className="env-id">{env.envId}</span>
                      {(Object.keys(env.labels).length > 0 || env.zones) && (
                        <div className="env-sub">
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
                              <span key={k} className="label-chip" title={`${k}=${v}`}>
                                {k}={v}
                              </span>
                            ))}
                        </div>
                      )}
                      <div className="env-meta">
                        <StateBadge state={env.state} phase={env.phase} pause={env.pause} /> · <span className="mono">{env.template ?? "no template"}</span> · {env.provider} · <span className="nowrap">{relativeTime(env.lastActiveAt, now)}</span>
                      </div>
                      <div className="show-sm">
                        <EnvProgress env={env} />
                        <EnvProblem env={env} />
                      </div>
                    </td>
                    <td className="hide-sm state-cell">
                      <StateBadge state={env.state} phase={env.phase} pause={env.pause} /> <HealthBadges env={env} code={false} />
                      <EnvProgress env={env} />
                      <EnvProblem env={env} />
                    </td>
                    <td className="hide-sm nowrap">
                      {env.template ? <span className="mono small">{env.template}</span> : <span className="muted">no template</span>}
                      <div className="cell-sub">
                        {env.provider}
                        {env.agent && !env.agent.online && <span className="text-warn"> · agent {env.agent.revoked ? "revoked" : "offline"}</span>}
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
                      <RowActions env={env} busy={busy[env.envId]} onAction={(a) => act(env, a)} onConnect={() => onConnect(env.envId)} onOpen={() => navigate(`/environments/${encodeURIComponent(env.envId)}${search}`)} onFork={() => navigate(`/environments/${encodeURIComponent(env.envId)}?${new URLSearchParams([...query, ["fork", "1"]])}`)} toast={toast} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {list.data.nextCursor && (
            <div className="load-more">
              <Button busy={more === "loading"} onClick={loadMore}>
                Load more
              </Button>
              <span className="muted small">{more !== undefined && more !== "loading" ? describeError(more) : `Showing ${items.length}`}</span>
            </div>
          )}
        </>
      )}
      {confirmDialog}
      <NewEnvironmentDialog
        open={query.get("new") === "1"}
        initialTemplate={query.get("template") ?? undefined}
        onClose={() => setQuery({ new: undefined, template: undefined })}
        onCreated={(env) => list.set((page = { items: [] }) => (page.items.some((e) => e.envId === env.envId) ? page : { ...page, items: [env, ...page.items] }))}
        onConnect={(id) => {
          setQuery({ new: undefined, template: undefined });
          onConnect(id);
        }}
      />
      <ConnectDialog envId={connectId} onClose={() => onConnect(undefined)} />
      <EnvironmentDrawer
        envId={envId}
        live={selected}
        onClose={() => navigate(`/environments${search}`)}
        onAction={(a) => selected && act(selected, a)}
        onConnect={() => envId && onConnect(envId)}
        busy={envId ? busy[envId] : undefined}
      />
    </>
  );
}

/** A text filter that commits to the URL shortly after typing stops, and follows the URL when it changes elsewhere. */
function DraftInput({ value, onCommit, ...rest }: { value: string; onCommit: (value: string) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [draft, setDraft] = useState(value);
  const [synced, setSynced] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  if (value !== synced) {
    setSynced(value);
    setDraft(value);
    clearTimeout(timer.current);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <input
      {...rest}
      value={draft}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => onCommit(next), 300);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        clearTimeout(timer.current);
        onCommit(draft);
      }}
    />
  );
}

function FilterBar({ filters, templates, providers }: { filters: EnvFilters; templates: string[]; providers: string[] }) {
  return (
    <div className="filter-bar" role="search" aria-label="Filter environments">
      <Segmented label="State" value={filters.state} options={STATE_FILTERS} onChange={(state: StateFilter) => setQuery({ state: state || undefined })} />
      <div className="search filter-search">
        <Icon name="search" size={16} />
        <DraftInput className="input" type="search" placeholder="Search names, IDs, labels, templates" aria-label="Search environments" value={filters.q} onCommit={(q) => setQuery({ q: q.trim() || undefined })} />
      </div>
      <Select aria-label="Template" value={filters.template} onChange={(e) => setQuery({ template: e.target.value || undefined })} className="filter-select">
        <option value="">Any template</option>
        {templates.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </Select>
      <Select aria-label="Provider" value={filters.provider} onChange={(e) => setQuery({ provider: e.target.value || undefined })} className="filter-select">
        <option value="">Any provider</option>
        {providers.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </Select>
      <DraftInput className="input mono filter-label" placeholder="label=value" aria-label="Label filter (key=value)" spellCheck={false} value={filters.label} onCommit={(label) => setQuery({ label: label.trim() || undefined })} />
    </div>
  );
}

/** Where a starting environment is, as a short static step line: no animation, it moves when the stream does. */
function EnvProgress({ env }: { env: Environment }) {
  const index = PROGRESS_STEPS.indexOf(env.state);
  if (index === -1 || env.state === "ready") return null;
  return (
    <div className="env-progress" role="img" aria-label={`Step ${index + 1} of ${PROGRESS_STEPS.length}: ${env.state}${env.phase ? `, ${env.phase}` : ""}`}>
      {PROGRESS_STEPS.map((step, i) => (
        <span key={step} className={cx("env-progress-step", i < index && "done", i === index && "current")} />
      ))}
      {env.state === "pending" && <span className="env-progress-text">queued</span>}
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

const canResume = (env: Environment) => env.state === "paused" || env.state === "failed";
const canPause = (env: Environment) => env.state === "ready" || env.state === "bootstrapping" || env.state === "provisioning" || env.state === "pending";

/** The row's one primary action inline (Connect, Resume or Retry); the rest in the overflow menu. */
/** What deleting removes, by how the environment is now: an archived one has no disk left, only its snapshot. */
/** Named snapshots go with the environment unless kept: kept ones stay, to fork from, until deleted. */
function KeepSnapshots({ named, keep }: { named: Snapshot[]; keep: { value: boolean } }) {
  const [checked, setChecked] = useState(keep.value);
  const names = named.map((s) => s.name).join(", ");
  return (
    <div className="keep-snapshots">
      <Checkbox
        label={`Keep its named snapshot${named.length === 1 ? "" : "s"} (${names})`}
        hint="Kept ones stay until you delete them, and Recently deleted can resume it from one. Otherwise they are deleted with it."
        checked={checked}
        onChange={(value) => ((keep.value = value), setChecked(value))}
      />
    </div>
  );
}

export function DeleteConfirmBody({ env, named = [], keep }: { env: Environment; named?: Snapshot[]; keep?: { value: boolean } }) {
  const choice = named.length > 0 && keep ? <KeepSnapshots named={named} keep={keep} /> : null;
  const zones = env.zones?.live ? `, with its ${env.zones.live} zone${env.zones.live === 1 ? "" : "s"} and everything deployed in them` : "";
  if (env.state === "paused" && env.pause?.level === "archive") {
    return (
      <>
        <p>
          The environment is removed{zones}. It has no disk any more: what it had is in the snapshot it was archived with, which stays. Under Recently deleted you can resume
          it from that snapshot, or recreate it from the same spec.
        </p>
        {choice}
      </>
    );
  }
  return (
    <>
      <p>
        The environment and its disk are removed{zones}. Anything not pushed from <code>{"/workspace"}</code> is lost unless snapshots are on. It stays under Recently deleted,
        where you can recreate it from the same spec, or resume it from its newest snapshot.
      </p>
      {choice}
    </>
  );
}

function RowActions({
  env,
  busy,
  onAction,
  onConnect,
  onOpen,
  onFork,
  toast,
}: {
  env: Environment;
  busy: string | undefined;
  onAction: (a: EnvAction) => void;
  onConnect: () => void;
  onOpen: () => void;
  onFork: () => void;
  toast: ReturnType<typeof useToast>;
}) {
  const menu: MenuAction[] = [
    ...(canPause(env) ? pauseMenuActions(env, !!busy, (level) => onAction({ pause: level })) : []),
    ...(canResume(env) ? [{ label: env.state === "failed" ? "Retry" : "Resume", onSelect: () => onAction("resume"), disabled: !!busy }] : []),
    { label: "Copy ID", hint: env.envId, onSelect: () => void copyText(env.envId).then((ok) => ok && toast.ok(`Copied ${env.envId}`)) },
    { label: "Open details", onSelect: onOpen },
    ...(env.state !== "deleted" ? [{ label: "Fork", hint: "A copy, as a new environment", onSelect: onFork }] : []),
    { label: "Delete", onSelect: () => onAction("delete"), danger: true, disabled: env.state === "pausing" || !!busy },
  ];
  const focus = useKeepFocus(`${env.state}|${busy ?? ""}`);
  const alwaysOn = useAlwaysOn();
  return (
    <div className="actions" {...focus}>
      {canConnect(env, alwaysOn) && (
        <Button size="sm" onClick={onConnect}>
          Connect
        </Button>
      )}
      {canResume(env) && (
        <Button size="sm" busy={busy === "resume"} onClick={() => onAction("resume")} data-focus-next>
          {env.state === "failed" ? "Retry" : "Resume"}
        </Button>
      )}
      <OverflowMenu label={`Actions for ${env.name}`} actions={menu} />
    </div>
  );
}

/** The drawer's actions, spelled out. */
function EnvActions({ env, busy, onAction, onConnect, onFork, onMove, quiet }: { env: Environment; busy: string | undefined; onAction: (a: EnvAction) => void; onConnect: () => void; onFork: () => void; onMove?: () => void; quiet?: boolean }) {
  // A Pause replaced by Resume (or the other way) keeps the keyboard on the control that replaced it.
  const focus = useKeepFocus(`${env.state}|${busy ?? ""}`);
  const alwaysOn = useAlwaysOn();
  return (
    <div className="actions" {...focus}>
      {canConnect(env, alwaysOn) && (
        // One primary action at a time: while a form below has its own (Fork), Connect steps back.
        <Button size="sm" variant={quiet ? "secondary" : "primary"} onClick={onConnect}>
          Connect
        </Button>
      )}
      {canResume(env) && (
        <Button size="sm" busy={busy === "resume"} onClick={() => onAction("resume")} data-focus-next>
          {env.state === "failed" ? "Retry" : "Resume"}
        </Button>
      )}
      {canPause(env) && <PauseButton env={env} busy={busy === "pause"} onPause={(level) => onAction({ pause: level })} />}
      {env.state !== "deleted" && (
        <Button size="sm" onClick={onFork}>
          Fork
        </Button>
      )}
      {onMove && (env.state === "ready" || env.state === "paused") && (
        <Button size="sm" onClick={onMove}>
          Move
        </Button>
      )}
      <Button size="sm" variant="ghost" icon="trash" busy={busy === "delete"} disabled={env.state === "pausing"} onClick={() => onAction("delete")}>
        Delete
      </Button>
    </div>
  );
}

const deletedBy = (env: Environment, me: string | undefined) =>
  env.deletedReason === "ttl" ? "Expired (ttl)" : env.deletedReason === "gone" ? "Gone from the provider" : env.deletedBy === me ? "You" : (env.deletedBy ?? "—");

function DeletedEnvironments() {
  const list = useResource(() => api.environments.deleted(), []);
  const [more, setMore] = useState<"loading" | unknown>();
  const [recreating, setRecreating] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const now = useNow(60_000);
  const me = loadSession()?.user.id;
  const items = list.data?.items ?? [];
  // Deleted environments with snapshots can come back with their state, not only their spec.
  const resumable = useResource(() => api.environments.resumable(), []);
  const resumableById = new Map((resumable.data ?? []).map((item) => [item.environment.envId, item]));
  const [resuming, setResuming] = useState<string>();
  const resume = async (item: Resumable) => {
    setResuming(item.environment.envId);
    try {
      const env = await api.environments.resume(item.environment.envId);
      toast.ok(`Resuming ${item.environment.name} from its snapshot of ${relativeTime(item.latest.createdAt, now)}`);
      navigate(`/environments/${encodeURIComponent(env.envId)}`);
    } catch (error) {
      toast.error(error);
    } finally {
      setResuming(undefined);
    }
  };

  const loadMore = async () => {
    const cursor = list.data?.nextCursor;
    if (!cursor) return;
    setMore("loading");
    try {
      const page = await api.environments.deleted({ cursor });
      list.set((current = { items: [] }) => ({ items: [...current.items, ...page.items], nextCursor: page.nextCursor }));
      setMore(undefined);
    } catch (error) {
      setMore(error);
    }
  };

  const recreate = async (env: EnvironmentDetail) => {
    const ok = await confirm(`Recreate ${env.name}?`, <RecreateSummary env={env} />, "Recreate", "primary");
    if (!ok) return;
    setRecreating(env.envId);
    try {
      const created = await api.environments.recreate(env.envId);
      toast.ok(`Recreated ${env.name} as ${created.name}`);
      navigate(`/environments/${encodeURIComponent(created.envId)}`);
    } catch (error) {
      toast.error(error);
    } finally {
      setRecreating(undefined);
    }
  };

  return (
    <>
      <p className="muted small">Deleted environments stay here for a while so you can recreate them from the same spec. Their disks are gone; where snapshots were taken, Resume brings back their threads, agent sessions and uncommitted work too.</p>
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading label="Loading recently deleted environments" />
      ) : items.length === 0 ? (
        <Empty title="Nothing deleted recently">
          <p>Environments you delete, and ones removed after their ttl, show up here.</p>
        </Empty>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table env-table">
              <thead>
                <tr>
                  <th scope="col">Environment</th>
                  <th scope="col" className="hide-sm">
                    Template and provider
                  </th>
                  <th scope="col" className="hide-sm">
                    Deleted
                  </th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((env) => (
                  <tr key={env.envId}>
                    <td>
                      <span className="env-name">{env.name}</span> <span className="env-id">{env.envId}</span>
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
                        <span className="mono">{env.template ?? "no template"}</span> · {env.provider} · deleted {relativeTime(env.deletedAt, now)} · {deletedBy(env, me)}
                      </div>
                    </td>
                    <td className="hide-sm nowrap">
                      {env.template ? <span className="mono small">{env.template}</span> : <span className="muted">no template</span>}
                      <div className="cell-sub">{env.provider}</div>
                    </td>
                    <td className="hide-sm nowrap">
                      <span title={absoluteTime(env.deletedAt)}>{relativeTime(env.deletedAt, now)}</span>
                      <div className="cell-sub">{deletedBy(env, me)}</div>
                    </td>
                    <td className="row-actions">
                      <div className="actions">
                        {(() => {
                          const item = resumableById.get(env.envId);
                          if (!item || env.owner !== me) return null;
                          return item.resumedAs ? (
                            <Link href={`/environments/${encodeURIComponent(item.resumedAs)}`} className="small">
                              Resumed as {item.resumedAsName ?? item.resumedAs}
                            </Link>
                          ) : (
                            <Button size="sm" variant="primary" icon="history" busy={resuming === env.envId} disabled={resuming !== undefined} onClick={() => resume(item)} title={`From its snapshot of ${relativeTime(item.latest.createdAt, now)}`}>
                              Resume
                            </Button>
                          );
                        })()}
                        <Button size="sm" busy={recreating === env.envId} disabled={recreating !== undefined || env.owner !== me} onClick={() => recreate(env)}>
                          Recreate
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {list.data.nextCursor && (
            <div className="load-more">
              <Button busy={more === "loading"} onClick={loadMore}>
                Load more
              </Button>
              {more !== undefined && more !== "loading" && <span className="muted small">{describeError(more)}</span>}
            </div>
          )}
        </>
      )}
      {confirmDialog}
    </>
  );
}

/** What recreating brings back, so the confirmation is specific. */
function RecreateSummary({ env }: { env: EnvironmentDetail }) {
  const spec = env.spec as { image?: string; customizations?: { islet?: { repo?: { url: string; ref?: string } } } } | undefined;
  const repo = spec?.customizations?.islet?.repo;
  return (
    <div className="stack-sm">
      <p>A new environment, with a new ID, from the spec this one was created with. Policy and your secrets are applied as they are today; the workspace starts fresh.</p>
      <dl className="facts">
        <dt>Template</dt>
        <dd className="mono">{env.template ?? "—"}</dd>
        <dt>Provider</dt>
        <dd>{env.provider}</dd>
        {spec?.image && (
          <>
            <dt>Image</dt>
            <dd className="mono small">{spec.image}</dd>
          </>
        )}
        {repo && (
          <>
            <dt>Repo</dt>
            <dd className="mono small">
              {repo.url}
              {repo.ref ? `@${repo.ref}` : ""}
            </dd>
          </>
        )}
        <dt>Runtimes</dt>
        <dd className="mono small">{runtimeRefs(env.runtimes, [CONTROL_RUNTIME]) || <span className="muted">none besides control</span>}</dd>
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
      </dl>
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
  onAction: (a: EnvAction) => void;
  onConnect: () => void;
  busy: string | undefined;
}) {
  const detail = useResource<EnvironmentDetail | undefined>(() => (envId ? api.environments.get(envId) : Promise.resolve(undefined)), [envId]);
  const env: EnvironmentDetail | undefined = live ? { ...detail.data, ...live } : detail.data;
  const now = useNow(30_000);
  const spec = detail.data?.spec;
  const specText = useMemo(() => (spec ? JSON.stringify(spec, null, 2) : ""), [spec]);
  const deadlines = env ? lifecycleDeadlines(env, now) : {};
  const alwaysOn = useAlwaysOn();
  // Fork, in place under the actions: from how it is now, or from one of its snapshots (`from`).
  const [forking, setForking] = useState<{ from?: string } | undefined>();
  // Move, in the same place: one panel at a time.
  const [moving, setMoving] = useState(false);
  useEffect(() => setMoving(false), [envId]);
  const { query } = useLocation();
  // The list's row menu opens the drawer with ?fork=1: open the panel, and take it out of the URL.
  // Another environment closes the panel, unless the URL asks for it.
  useEffect(() => setForking(query.get("fork") === "1" ? {} : undefined), [envId]);
  useEffect(() => {
    if (envId && query.get("fork") === "1") {
      setForking({});
      setQuery({ fork: undefined });
    }
  }, [envId, query]);

  return (
    <Dialog
      open={!!envId}
      onClose={onClose}
      variant="drawer"
      size="lg"
      title={env ? <EnvTitle env={env} onRenamed={detail.reload} /> : <span className="mono">{envId}</span>}
      description={env?.template ? `from ${env.template} on ${env.provider}` : undefined}
    >
      {detail.error !== undefined && !env ? (
        <ErrorState error={detail.error} onRetry={detail.reload} />
      ) : !env ? (
        <Loading />
      ) : (
        <div className="stack">
          <div className="drawer-status" aria-live="polite">
            <StateBadge state={env.state} phase={env.phase} pause={env.pause} />
            <HealthBadges env={env} />
            <EnvActions env={env} busy={busy} onAction={onAction} onConnect={onConnect} onFork={() => (setMoving(false), setForking({}))} onMove={() => (setForking(undefined), setMoving(true))} quiet={!!forking || moving} />
          </div>
          {moving && <MovePanel envId={env.envId} envName={env.name} provider={env.provider} onClose={() => setMoving(false)} onMoved={() => (setMoving(false), detail.reload())} />}
          {forking && (
            <ForkPanel
              key={forking.from ?? ""}
              envId={env.envId}
              envName={env.name}
              snapshot={forking.from}
              onClose={() => setForking(undefined)}
              onForked={(id) => navigate(`/environments/${encodeURIComponent(id)}`)}
            />
          )}
          <RecoveryBanner env={env} />
          {env.state === "failed" && !env.recovery?.gaveUp && <FailureCallout env={env} />}
          {env.state === "ready" && env.phase === "degraded" && !env.recovery && (
            <Callout tone="warn" title="Degraded: some runtimes are down">
              {env.message}
            </Callout>
          )}
          {env.state !== "failed" && env.phase !== "degraded" && env.message && <Callout tone="info">{env.message}</Callout>}
          {env.pause && (env.state === "paused" || env.state === "pausing") && <PausedCallout env={env} pause={env.pause} now={now} />}
          {env.diagnostics && <Why diagnostics={env.diagnostics} now={now} />}
          {(env.state === "provisioning" || env.state === "bootstrapping" || env.state === "pending") && <Progress env={env} />}
          <dl className="facts">
            <dt>ID</dt>
            <dd>
              <span className="mono small">{env.envId}</span> <CopyButton value={env.envId} label="Copy" />
            </dd>
            <dt>Owner</dt>
            <dd>{env.owner}</dd>
            <dt>Provider</dt>
            <dd>
              {env.provider}
              {env.placement && (env.placement.region || env.placement.arch) && (
                <span className="muted"> · {[env.placement.region, env.placement.arch, env.placement.capacity === "spot" ? "spot" : undefined].filter(Boolean).join(", ")}</span>
              )}
            </dd>
            {env.agent && (
              <>
                <dt>Agent</dt>
                <dd>
                  <Link href="/agents" className="mono">
                    {env.agent.name}
                  </Link>{" "}
                  {env.agent.revoked ? (
                    <>
                      <Badge tone="warn">Agent revoked</Badge>
                      <div className="small muted">
                        Changes to this environment fail. Enroll an agent again on the <Link href="/agents">Agents</Link> page and start it with provider <code>{env.provider}</code> in its agent.yaml.
                      </div>
                    </>
                  ) : env.agent.online ? (
                    <Badge tone="ok">Online</Badge>
                  ) : (
                    <>
                      <Badge tone="warn">Agent offline</Badge>
                      <div className="small muted">
                        {env.agent.lastSeenAt ? `Last seen ${relativeTime(env.agent.lastSeenAt, Date.now())}. ` : ""}Changes to this environment fail until the agent polls again; start it with <code>islet agent start</code>.
                      </div>
                    </>
                  )}
                </dd>
              </>
            )}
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
            <dd>
              <RuntimeList env={env} alwaysOn={alwaysOn} />
            </dd>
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
          {(() => {
            const ceiling = (env.spec?.customizations as { islet?: { zones?: ZoneCeiling } } | undefined)?.islet?.zones;
            return <ZonesSection envId={env.envId} ceiling={ceiling} envActive={env.state !== "paused" && env.state !== "pausing"} refresh={env.state} />;
          })()}
          <CostSection env={env} />
          <PortsSection envId={env.envId} name={env.name} active={env.state === "ready"} access={env.access} />
          <SharingSection env={env} />
          <SnapshotsSection
            envId={env.envId}
            envName={env.name}
            refresh={`${env.state}|${env.pause?.since ?? ""}`}
            onFork={(from) => setForking({ from })}
            onRestored={detail.reload}
          />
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

/** What the broker said, as a sentence, with the next step when the name is taken. */
export function renameError(cause: unknown): string {
  const text = sentence(describeError(cause).replace(/\.$/, "")) ?? "The rename failed.";
  return isApiError(cause) && cause.code === "conflict" ? `${text} Pick another name, or rename that environment first.` : text;
}

/** The drawer's title: the name, its envId, and Rename in place (no dialog over the drawer). */
export function EnvTitle({ env, onRenamed }: { env: Environment; onRenamed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(env.name);
  const [saving, setSaving] = useState(false);
  // The broker's answer to the last save; any edit clears it.
  const [serverError, setServerError] = useState<string>();
  const toast = useToast();
  const me = loadSession()?.user.id;
  const renameButton = useRef<HTMLButtonElement>(null);
  // Back on Rename when the form goes, by Cancel, Escape or a save, so the keyboard is where it was.
  const [refocus, setRefocus] = useState(false);
  useEffect(() => {
    if (!editing && refocus) {
      renameButton.current?.focus();
      setRefocus(false);
    }
  }, [editing, refocus]);
  const stop = () => (setEditing(false), setRefocus(true));
  const check = EnvironmentName.safeParse(draft);
  // Checked as it is typed: the rule it breaks, said as a sentence.
  const live = draft !== env.name && !check.success ? sentence(check.error.issues[0]?.message) : undefined;
  const error = serverError ?? live;
  const save = async () => {
    if (!check.success) return;
    setSaving(true);
    setServerError(undefined);
    try {
      await api.environments.rename(env.envId, draft);
      toast.ok(`Renamed to ${draft}. Its ID and links stay the same.`);
      stop();
      onRenamed();
    } catch (cause) {
      setServerError(renameError(cause));
      // The name is what to fix: the keyboard goes back to it, where the message is.
      requestAnimationFrame(() => document.getElementById(`rename-${env.envId}`)?.focus());
    } finally {
      setSaving(false);
    }
  };
  if (!editing) {
    return (
      <span className="drawer-title">
        <span className="drawer-title-name">{env.name}</span>
        {(env.access ? env.access === "owner" || env.access === "admin" : env.owner === me) && (
          <Button ref={renameButton} size="sm" variant="ghost" onClick={() => (setDraft(env.name), setServerError(undefined), setEditing(true))}>
            Rename
          </Button>
        )}
      </span>
    );
  }
  return (
    <form
      className="rename-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="sr-only" htmlFor={`rename-${env.envId}`}>
        New name
      </label>
      <input
        id={`rename-${env.envId}`}
        className="input"
        value={draft}
        autoFocus
        spellCheck={false}
        maxLength={39}
        aria-invalid={!!error}
        aria-describedby={error ? `rename-${env.envId}-error` : undefined}
        onChange={(event) => (setDraft(event.target.value.toLowerCase()), setServerError(undefined))}
        onKeyDown={(event) => event.key === "Escape" && (event.preventDefault(), event.stopPropagation(), stop())}
      />
      <Button size="sm" type="submit" variant="primary" busy={saving} disabled={draft === env.name || !check.success}>
        Save
      </Button>
      <Button size="sm" onClick={stop}>
        Cancel
      </Button>
      {error && (
        <span id={`rename-${env.envId}-error`} className="field-error small" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

/** "a name cannot contain --" as a sentence. */
export const sentence = (text: string | undefined) => (text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : undefined);

/**
 * What a paused environment kept, what it costs, and the provider's own notes, all from its pause level,
 * in the badge's words ("Paused, stopped", "Archived").
 */
export function PausedCallout({ env, pause, now }: { env: Environment; pause: NonNullable<Environment["pause"]>; now: number }) {
  const archiving = env.state === "pausing" && env.phase === "archiving";
  // While archiving, how long it has been, once it is long enough to wonder (3 s), by the second.
  const tick = useNow(archiving ? 1000 : 60_000);
  const waited = Math.floor((tick - Date.parse(pause.since)) / 1000);
  const when = env.state === "paused" ? ` ${relativeTime(pause.since, now)}` : "";
  // What it kept, unless the provider's own note already says (an archive's: the disk is deleted).
  const kept = pause.survives === "snapshot" ? "" : `${survivesText(pause)}, `;
  return (
    <Callout tone={pause.notes.some((n) => n.severity === "warning") ? "warn" : "info"}>
      <p className="small">
        {archiving
          ? `Taking a snapshot. The disk is deleted once it is saved.${waited >= 3 ? ` ${waited < 90 ? `${waited} s` : `${Math.round(waited / 60)} min`} so far.` : ""}`
          : `${capitalize(stateWords(env.state, env.phase, pause))}${when}: ${kept}${billingText(pause, env.cost?.currency)}. Resuming takes ${resumeText(pause)}.`}
      </p>
      {pause.notes.map((note) => (
        <p key={note.text} className={note.severity === "warning" ? "small text-warn" : "small muted"}>
          {note.text}
        </p>
      ))}
    </Callout>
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

/**
 * Whether a ready environment runs something a client connects to (a web or SSH runtime besides control). A broker
 * that does not report what runs leaves the answer to connect.
 */
export function canConnect(env: Pick<Environment, "state" | "running">, alwaysOn: readonly string[] = [CONTROL_RUNTIME]): boolean {
  if (env.state !== "ready") return false;
  return !env.running || env.running.some((r) => r.kind !== "none" && !alwaysOn.includes(r.name));
}

/** The runtimes the broker runs in every environment (control): Islet's own, never listed as what an environment runs. */
export function useAlwaysOn(): readonly string[] {
  const hello = useResource(() => getHello(), []);
  return hello.data?.runtimes.filter((r) => r.always).map((r) => r.name) ?? [CONTROL_RUNTIME];
}

/** The runtimes a create asked for, without control (every environment runs it). */
const runtimeRefs = (runtimes: Environment["runtimes"], alwaysOn: readonly string[]) =>
  runtimes
    .filter((r) => !alwaysOn.includes(r.name))
    .map((r) => (r.version ? `${r.name}@${r.version}` : r.name))
    .join(", ");

/**
 * What runs in the environment: once it is ready, each runtime it started with its health (a dot and a word) and
 * each it skipped with why; before that, what it asked for. Control is in every environment and is not listed.
 */
export function RuntimeList({ env, alwaysOn = [CONTROL_RUNTIME] }: { env: Pick<Environment, "state" | "runtimes" | "running" | "skipped">; alwaysOn?: readonly string[] }) {
  if (env.state !== "ready" || !env.running) {
    const refs = runtimeRefs(env.runtimes, alwaysOn);
    return refs ? <span className="mono small">{refs}</span> : <span className="muted small">None besides control</span>;
  }
  const running = env.running.filter((r) => !alwaysOn.includes(r.name));
  const skipped = env.skipped ?? [];
  if (!running.length && !skipped.length) return <span className="muted small">None besides control: reach it with <code>islet shell</code> or <code>islet run</code></span>;
  return (
    <ul className="runtime-list">
      {running.map((r) => (
        <li key={r.name}>
          <span className={`state tone-${r.healthy ? "ok" : "bad"}`}>
            <span className="dot" aria-hidden="true" />
            <span className="mono">{r.name}</span>
            <span>{r.healthy ? "running" : "down"}</span>
          </span>
          {!r.healthy && r.error && <span className="muted small runtime-why">{r.error}</span>}
        </li>
      ))}
      {skipped.map((r) => (
        <li key={r.name}>
          <span className="state tone-warn">
            <span className="dot" aria-hidden="true" />
            <span className="mono">{r.name}</span>
            <span>skipped</span>
          </span>
          <span className="muted small runtime-why">{sentenceCase(r.reason)}</span>
        </li>
      ))}
    </ul>
  );
}

const sentenceCase = (text: string) => (text ? `${text[0]!.toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}` : text);

export function ConnectDialog({ envId, onClose }: { envId: string | undefined; onClose: () => void }) {
  const result = useResource(() => (envId ? api.environments.connect(envId) : Promise.resolve(undefined)), [envId]);
  // What the broker left out and why (an address only the owner may use, say), shown as it wrote it.
  const notes = result.data?.notes?.length ? (
    <Callout tone="info" title="Left out">
      <ul className="connect-notes">
        {result.data.notes.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </Callout>
  ) : null;
  return (
    <Dialog open={!!envId} onClose={onClose} title="Connect" description={envId ? <span className="mono">{envId}</span> : undefined} size="lg">
      {result.error !== undefined ? (
        <ErrorState error={result.error} onRetry={result.reload} />
      ) : !result.data ? (
        <Loading label="Minting connection tokens" />
      ) : result.data.endpoints.length === 0 ? (
        <div className="stack">
          <Callout tone="info" title="Nothing to connect to from here">
            <p>
              This environment runs nothing that takes connections, such as <code>t3-server</code>, <code>code-server</code> or <code>sshd</code>. Reach it from a terminal with{" "}
              <code>islet shell</code>, or create one that runs them.
            </p>
            <p>
              <Button size="sm" onClick={() => (onClose(), setQuery({ new: "1" }))}>
                New environment
              </Button>
            </p>
          </Callout>
          {notes}
        </div>
      ) : (
        <div className="stack">
          {result.data.endpoints.map((endpoint, i) => (
            <EndpointCard key={`${endpoint.runtime}-${i}`} endpoint={endpoint} />
          ))}
          {notes}
          <p className="muted small">Tokens are short-lived and scoped to this environment. Connect again for fresh ones.</p>
        </div>
      )}
    </Dialog>
  );
}

function EndpointCard({ endpoint }: { endpoint: Endpoint }) {
  if (endpoint.kind === "ws") {
    const openUrl = endpoint.token ? `${endpoint.url.replace(/^ws(s?):/, "http$1:")}${endpoint.url.includes("?") ? "&" : "?"}islet_token=${encodeURIComponent(endpoint.token)}` : endpoint.url.replace(/^ws(s?):/, "http$1:");
    return (
      <section className="endpoint card-inset">
        <header className="endpoint-head">
          <div>
            <strong>{endpoint.runtime}</strong>
            <span className="endpoint-kind">server</span>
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
          <span className="endpoint-kind">SSH server</span>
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

