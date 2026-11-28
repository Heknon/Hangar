import type { Environment, ListEnvironmentsQuery, State } from "@hangar/protocol";

/** The Environments page's filters, as they appear in the URL. */
export interface EnvFilters {
  state: StateFilter;
  q: string;
  template: string;
  provider: string;
  /** `key=value` */
  label: string;
}

export type StateFilter = "" | "ready" | "stopped" | "failed";

export const STATE_FILTERS: { value: StateFilter; label: string }[] = [
  { value: "", label: "All" },
  { value: "ready", label: "Ready" },
  { value: "stopped", label: "Stopped" },
  { value: "failed", label: "Failed" },
];

const STATES: Record<Exclude<StateFilter, "">, State[]> = { ready: ["ready"], stopped: ["stopped", "stopping"], failed: ["failed"] };

export function filtersFrom(query: URLSearchParams): EnvFilters {
  const state = query.get("state") ?? "";
  return {
    state: state in STATES ? (state as StateFilter) : "",
    q: query.get("q") ?? "",
    template: query.get("template") ?? "",
    provider: query.get("provider") ?? "",
    label: query.get("label") ?? "",
  };
}

export const hasFilters = (f: EnvFilters) => !!(f.state || f.q.trim() || f.template || f.provider || f.label.trim());

/** A label filter is used once it reads `key=value`. */
const labelPair = (label: string): [string, string] | undefined => {
  const eq = label.indexOf("=");
  return eq > 0 ? [label.slice(0, eq).trim(), label.slice(eq + 1).trim()] : undefined;
};

export function listQuery(f: EnvFilters): Partial<ListEnvironmentsQuery> {
  const pair = labelPair(f.label);
  return {
    ...(f.state ? { state: STATES[f.state] } : {}),
    ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.template ? { template: f.template } : {}),
    ...(f.provider ? { provider: f.provider } : {}),
    ...(pair ? { label: [`${pair[0]}=${pair[1]}`] } : {}),
  };
}

/** The broker's filter, client side: decides whether a new environment from the live stream belongs on screen. */
export function matchesFilters(env: Environment, f: EnvFilters): boolean {
  if (f.state && !(STATES[f.state].includes(env.state) || (f.state === "failed" && env.recovery?.gaveUp))) return false;
  if (f.template && env.template !== f.template) return false;
  if (f.provider && env.provider !== f.provider) return false;
  const pair = labelPair(f.label);
  if (pair && env.labels[pair[0]] !== pair[1]) return false;
  const q = f.q.trim().toLowerCase();
  if (q && ![env.envId, env.template ?? "", ...Object.entries(env.labels).flat()].some((text) => text.toLowerCase().includes(q))) return false;
  return true;
}

export interface EnvPage {
  items: Environment[];
  nextCursor?: string | undefined;
}

/**
 * One event from the all-environments stream applied to the loaded rows: rows on screen update in
 * place (even if they no longer match, so nothing jumps), deleted ones go, and a new environment
 * that matches appears at the top. Older ones the stream reports are left for "Load more".
 */
export function applyEvent(page: EnvPage, env: Environment, filters: EnvFilters): EnvPage {
  const index = page.items.findIndex((e) => e.envId === env.envId);
  if (env.state === "deleted") return index === -1 ? page : { ...page, items: page.items.filter((e) => e.envId !== env.envId) };
  if (index !== -1) {
    const items = [...page.items];
    items[index] = env;
    return { ...page, items };
  }
  if (!matchesFilters(env, filters)) return page;
  const newest = page.items[0];
  const isNew = newest ? env.createdAt > newest.createdAt : !page.nextCursor;
  return isNew ? { ...page, items: [env, ...page.items] } : page;
}
