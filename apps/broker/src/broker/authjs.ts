import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { IsletError } from "@islet/protocol";

/**
 * Browser sign-in the way Auth.js does it, which the project-kit contract (docs/contract.md, "Google sign-in")
 * asks of an app with its own sign-in: the callback is `/api/auth/callback/<provider>` on the app's origin, and
 * a preview, which Google will not redirect to (no wildcard redirect URIs), sends the provider to the dev
 * deployment's callback instead, with its own origin in a `state` signed with AUTH_SECRET. The dev deployment
 * checks the signature and the origin and sends the browser on to the preview's callback, query unchanged.
 */
export const AUTHJS_CALLBACK_PREFIX = "/api/auth/callback/";
export const AUTHJS_CALLBACK_ROUTE = /^\/api\/auth\/callback\/([a-z0-9][a-z0-9-]{0,30})$/;

/** How long a signed state is honoured: the sign-in flow's own lifetime. */
const STATE_TTL_MS = 10 * 60_000;

export interface AuthjsState {
  /** The origin of the deployment that started the sign-in. */
  origin: string;
  /** That deployment's own random state, which names its flow row. */
  inner: string;
}

/** The key states are signed with: derived from AUTH_SECRET, so the secret itself signs nothing else of ours. */
export function stateKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), Buffer.from("islet authjs state v1"), 32));
}

export function signState(key: Buffer, state: AuthjsState, now: number): string {
  const payload = Buffer.from(JSON.stringify({ o: state.origin, s: state.inner, e: now + STATE_TTL_MS })).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

/**
 * The state a callback carries, once its signature and age check out. Anything else is refused with a reason
 * that names no secret.
 */
export function readState(key: Buffer, value: string | null, now: number): AuthjsState {
  const refused = (why: string) => new IsletError("unauthorized", `the sign-in did not complete: ${why}; start again from the sign-in page`);
  const [payload, mac, extra] = (value ?? "").split(".");
  if (!payload || !mac || extra !== undefined) throw refused("its state is not one this Islet issued");
  const expected = createHmac("sha256", key).update(payload).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw refused("its state was altered or signed with another secret");
  let parsed: { o?: unknown; s?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as typeof parsed;
  } catch {
    throw refused("its state is not one this Islet issued");
  }
  if (typeof parsed.o !== "string" || typeof parsed.s !== "string" || typeof parsed.e !== "number") throw refused("its state is not one this Islet issued");
  if (parsed.e < now) throw refused("it took too long");
  return { origin: parsed.o, inner: parsed.s };
}

/**
 * Whether `origin` may be sent a proxied callback: an exact origin, `http://localhost:*` / `http://127.0.0.1:*`
 * (any port), or a pattern with one `*` that stands for letters, digits and dashes within one DNS label
 * (`https://islet-*-example-team.vercel.app`).
 */
export function originAllowed(origin: string, patterns: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  for (const pattern of patterns) {
    if (pattern === origin) return true;
    const port = /^(https?:\/\/[^/:*]+):\*$/.exec(pattern);
    if (port) {
      if (`${url.protocol}//${url.hostname}` === port[1]) return true;
      continue;
    }
    const star = pattern.indexOf("*");
    if (star < 0 || pattern.indexOf("*", star + 1) >= 0) continue;
    const [before, after] = [pattern.slice(0, star), pattern.slice(star + 1)];
    if (!origin.startsWith(before) || !origin.endsWith(after) || origin.length <= before.length + after.length) continue;
    if (/^[a-z0-9-]+$/.test(origin.slice(before.length, origin.length - after.length))) return true;
  }
  return false;
}

/**
 * The previews a dev deployment may return sign-ins to, from its own Vercel URLs: its deployment URL
 * (`<project>-<hash>-<team>.vercel.app`) and branch URL (`<project>-git-<branch>-<team>.vercel.app`) share the
 * project's prefix and the team's suffix, which every preview of the project has too. No team is named in code.
 */
export function vercelPreviewPattern(deploymentHost: string | undefined, branchHost: string | undefined): string | undefined {
  if (!deploymentHost || !branchHost) return undefined;
  const a = deploymentHost.toLowerCase();
  const b = branchHost.toLowerCase();
  if (!a.endsWith(".vercel.app") || !b.endsWith(".vercel.app") || a === b) return undefined;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const prefix = a.slice(0, a.lastIndexOf("-", p - 1) + 1);
  const common = a.slice(a.length - s);
  const suffix = common.slice(common.indexOf("-"));
  // The project's name, then a dash; a dash, then the team and .vercel.app.
  if (!prefix || prefix === "-" || !suffix.startsWith("-") || suffix === "-.vercel.app" || !/^[a-z0-9-]+-$/.test(prefix)) return undefined;
  return `https://${prefix}*${suffix}`;
}
