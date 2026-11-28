import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

/**
 * A tiny History API router. The broker serves index.html for console paths, so deep links work;
 * routes are matched in the app with `match()`.
 */

type Listener = () => void;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l());
if (typeof window !== "undefined") window.addEventListener("popstate", emit);

/** Guards (e.g. unsaved builder changes) may veto navigation. */
let guard: ((to: string) => boolean) | undefined;
export function setNavigationGuard(fn: ((to: string) => boolean) | undefined) {
  guard = fn;
}

export function navigate(to: string, options: { replace?: boolean } = {}) {
  const current = location.pathname + location.search;
  if (to === current) return;
  if (guard && !guard(to)) return;
  if (options.replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  window.scrollTo({ top: 0 });
  emit();
}

const subscribe = (l: Listener) => (listeners.add(l), () => listeners.delete(l));
const snapshot = () => location.pathname + location.search;

export function useLocation(): { path: string; query: URLSearchParams } {
  const href = useSyncExternalStore(subscribe, snapshot, () => "/");
  const [path = "/", search = ""] = href.split("?");
  return { path, query: new URLSearchParams(search) };
}

/** `match("/templates/:name", "/templates/web")` → `{ name: "web" }`. */
export function match(pattern: string, path: string): Record<string, string> | undefined {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    const part = p[i]!;
    if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(s[i]!);
    else if (part !== s[i]) return undefined;
  }
  return params;
}

export function setQuery(updates: Record<string, string | undefined>, options: { replace?: boolean } = { replace: true }) {
  const query = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v === "") query.delete(k);
    else query.set(k, v);
  }
  const search = query.toString();
  navigate(location.pathname + (search ? `?${search}` : ""), options);
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (rest.target && rest.target !== "_self") return;
    event.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}
