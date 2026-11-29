import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HangarError, RuntimeManifest, type RuntimeRequest } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { satisfies } from "./semver.ts";

export interface RuntimeEntry {
  manifest: RuntimeManifest;
  dir: string;
}

export function loadRuntimes(dir: string): Map<string, RuntimeEntry> {
  const out = new Map<string, RuntimeEntry>();
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name, "runtime.json");
    if (!entry.isDirectory() || !existsSync(path)) continue;
    const manifest = parseOrThrow(RuntimeManifest, JSON.parse(readFileSync(path, "utf8")), path);
    if (manifest.name !== entry.name) throw new HangarError("internal", `${path} names runtime ${manifest.name}, not ${entry.name}`);
    out.set(manifest.name, { manifest, dir: join(dir, entry.name) });
  }
  return out;
}

/** The bundle's always-on runtimes (control) first, then the requested ones plus everything they require, dependencies first. */
export function resolveRuntimes(requests: readonly RuntimeRequest[], catalog: Map<string, RuntimeEntry>): RuntimeEntry[] {
  const order: RuntimeEntry[] = [];
  const visiting = new Set<string>();
  const visit = (name: string, version: string | undefined, from: string | undefined) => {
    const entry = catalog.get(name);
    if (!entry) {
      const available = [...catalog.keys()].sort().join(", ") || "none";
      const via = from ? ` (required by ${from})` : "";
      throw new HangarError("not_found", `runtime ${name}${via} is not in this bundle; available: ${available}`, { path: "runtimes" });
    }
    if (!satisfies(entry.manifest.version, version)) {
      throw new HangarError("not_found", `runtime ${name}@${version} was requested but the bundle has ${entry.manifest.version}`, { path: "runtimes" });
    }
    if (order.includes(entry)) return;
    if (visiting.has(name)) throw new HangarError("internal", `runtime ${name} requires itself`);
    visiting.add(name);
    for (const dependency of entry.manifest.requires) visit(dependency, undefined, name);
    visiting.delete(name);
    order.push(entry);
  };
  const always = (name: string) => !!catalog.get(name)?.manifest.always;
  const implied = [...catalog.values()].filter((entry) => entry.manifest.always && !requests.some((request) => request.name === entry.manifest.name)).map((entry): RuntimeRequest => ({ name: entry.manifest.name }));
  for (const request of [...implied, ...requests.filter((r) => always(r.name)), ...requests.filter((r) => !always(r.name))]) visit(request.name, request.version, undefined);
  return order;
}
