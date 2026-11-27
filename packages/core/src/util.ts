import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted at every level, so equal values serialize identically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = sortKeys(value[key]);
  }
  return out;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function specHash(spec: unknown): string {
  return `sha256:${sha256(canonicalJson(spec))}`;
}

const SIZE_UNITS: Record<string, number> = { kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 };

/** "8gb" → bytes. */
export function parseSize(size: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(kb|mb|gb|tb)$/i.exec(size.trim());
  if (!match) throw new Error(`invalid size: ${size}`);
  return Number(match[1]) * SIZE_UNITS[match[2]!.toLowerCase()]!;
}

const DURATION_UNITS: Record<string, number> = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 };

/** "2h" → milliseconds. */
export function parseDuration(duration: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(duration.trim());
  if (!match) throw new Error(`invalid duration: ${duration}`);
  return Number(match[1]) * DURATION_UNITS[match[2]!]!;
}

/**
 * Glob match where `**` crosses `/` and `*` does not. Patterns without wildcards must match exactly,
 * except that a pattern ending in `/**` also matches the bare prefix.
 */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === "**" || pattern === "*") return true;
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      source += ".*";
      i++;
    } else if (ch === "*") {
      source += "[^/]*";
    } else {
      source += ch.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (new RegExp(`^${source}$`).test(value)) return true;
  return pattern.endsWith("/**") && value === pattern.slice(0, -3);
}

export function globAny(patterns: readonly string[], value: string): boolean {
  return patterns.some((pattern) => globMatch(pattern, value));
}

export function getPath(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}
