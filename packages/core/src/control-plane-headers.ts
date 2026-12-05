/**
 * Extra headers the agent and the CLI send to the control plane, from `ISLET_CONTROL_PLANE_HEADERS` (a JSON
 * object of header names to values). A control plane behind an access gate that wants a header of its own, such as
 * a dev or preview deployment on Vercel with Deployment Protection (`x-vercel-protection-bypass`), is reachable
 * that way. The values are secrets: they are never logged, and they go only to the control plane's origin.
 */
export const CONTROL_PLANE_HEADERS_ENV = "ISLET_CONTROL_PLANE_HEADERS";

/** Headers no configuration may set: they carry the request's own credential or framing. */
const RESERVED = new Set(["authorization", "cookie", "host", "content-length", "content-type", "transfer-encoding", "connection"]);

/** The configured headers, checked; an empty object when none are. Throws on a value that is not usable. */
export function controlPlaneHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const raw = env[CONTROL_PLANE_HEADERS_ENV]?.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${CONTROL_PLANE_HEADERS_ENV} is not JSON: give an object of header names to values, such as {"x-vercel-protection-bypass": "<secret>"}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${CONTROL_PLANE_HEADERS_ENV} must be a JSON object of header names to values`);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const lower = name.toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(lower)) throw new Error(`${CONTROL_PLANE_HEADERS_ENV}: ${JSON.stringify(name)} is not a header name`);
    if (RESERVED.has(lower)) throw new Error(`${CONTROL_PLANE_HEADERS_ENV}: ${lower} is set by Islet itself`);
    if (typeof value !== "string" || /[\r\n]/.test(value)) throw new Error(`${CONTROL_PLANE_HEADERS_ENV}: the value of ${lower} must be a string on one line`);
    headers[lower] = value;
  }
  return headers;
}

/**
 * A fetch that adds `headers` to every request to `origin` (the control plane's) and to nothing else, so the
 * values never reach another host (a JWKS elsewhere, a snapshot store's presigned URL).
 */
export function withControlPlaneHeaders(origin: string, headers: Record<string, string>, base: typeof fetch = fetch): typeof fetch {
  if (!Object.keys(headers).length) return base;
  const target = new URL(origin).origin;
  const wrapped = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let same = false;
    try {
      same = new URL(url).origin === target;
    } catch {
      same = false;
    }
    if (!same) return base(input, init);
    const merged = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    for (const [name, value] of Object.entries(headers)) if (!merged.has(name)) merged.set(name, value);
    return base(input, { ...init, headers: merged });
  };
  return Object.assign(wrapped, { preconnect: (base as { preconnect?: unknown }).preconnect }) as typeof fetch;
}

/**
 * Installs withControlPlaneHeaders as the process's fetch (the agent process, the CLI): every client in it that
 * talks to the control plane sends the headers, and the values are registered with `redact`, so a log line never
 * repeats them. Returns whether any were configured.
 */
export function installControlPlaneHeaders(origin: string, env: Record<string, string | undefined> = process.env, redact?: (value: string) => void): boolean {
  const headers = controlPlaneHeaders(env);
  if (!Object.keys(headers).length) return false;
  for (const value of Object.values(headers)) redact?.(value);
  globalThis.fetch = withControlPlaneHeaders(origin, headers, globalThis.fetch);
  return true;
}
