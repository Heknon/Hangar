import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_TYPE } from "@hangar/protocol";
import { z } from "zod";
import { json, type ArtifactoryClient } from "./client.ts";
import { readJson, writePrivate, type PkgConfig, type PkgPaths } from "./config.ts";

export interface Distro {
  id: string;
  versionId: string;
  codename: string | undefined;
  family: "debian" | "rhel" | undefined;
  /** Keys tried against the operator's `default` map, most specific first: debian-12, rhel-9.4, rhel-9, debian-bookworm. */
  keys: string[];
}

export function parseOsRelease(text: string): Distro {
  const fields: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Z_]+)=("?)(.*)\2\s*$/.exec(line.trim());
    if (match) fields[match[1]!] = match[3]!;
  }
  const id = (fields.ID ?? "").toLowerCase();
  const versionId = fields.VERSION_ID ?? "";
  const codename = fields.VERSION_CODENAME || fields.UBUNTU_CODENAME || undefined;
  const like = `${id} ${fields.ID_LIKE ?? ""}`;
  const family = /debian|ubuntu/.test(like) ? "debian" : /rhel|fedora|centos/.test(like) ? "rhel" : undefined;
  const major = versionId.split(".")[0];
  const keys = [...new Set([`${id}-${versionId}`, ...(major ? [`${id}-${major}`] : []), ...(codename ? [`${id}-${codename}`] : [])])].filter((key) => !key.endsWith("-"));
  return { id, versionId, codename, family, keys };
}

export function detectDistro(sysRoot = "/"): Distro | undefined {
  for (const path of ["etc/os-release", "usr/lib/os-release"]) {
    const full = join(sysRoot, path);
    if (existsSync(full)) return parseOsRelease(readFileSync(full, "utf8"));
  }
  return undefined;
}

export interface OsDefault {
  repo: string;
  /** How it was chosen, for doctor and the setup log. */
  how: string;
}

const Cached = z.record(z.string(), z.object({ repo: z.string(), how: z.string() }));

/**
 * apt and rpm defaults are per release. The operator's map wins; without an entry for this release,
 * search the repositories of that type for one named after it (`bookworm`, `rhel9`, `el9`) and remember the choice.
 */
export async function osDefault(ecosystem: "apt" | "rpm", distro: Distro, config: PkgConfig, paths: PkgPaths, client: ArtifactoryClient | undefined): Promise<OsDefault | undefined> {
  const map = config.ecosystems[ecosystem]?.default ?? {};
  const key = distro.keys.find((candidate) => map[candidate]);
  if (key) return { repo: map[key]!, how: `configured for ${key}` };
  const cache = readJson(paths.distro, Cached) ?? {};
  const cacheKey = `${ecosystem}:${distro.keys[0]}`;
  if (cache[cacheKey]) return cache[cacheKey];
  if (!client) return undefined;
  const listed = await client.get(`/api/repositories?packageType=${PACKAGE_TYPE[ecosystem]}`).catch(() => undefined);
  const repos = (listed?.status === 200 ? (json<{ key: string }[]>(listed) ?? []) : []).map((repo) => repo.key);
  const major = distro.versionId.split(".")[0] ?? "";
  const hints = ecosystem === "apt" ? [distro.codename ?? "", `${distro.id}${major}`] : [`${distro.id}${major}`, `${distro.id}-${major}`, `el${major}`];
  const found = hints.filter(Boolean).flatMap((hint) => repos.filter((repo) => repo.toLowerCase().includes(hint.toLowerCase())))[0];
  if (!found) return undefined;
  const choice = { repo: found, how: `no default for ${distro.keys[0]}; chose ${found}, the ${PACKAGE_TYPE[ecosystem]} repository named after this release` };
  try {
    writePrivate(paths.distro, `${JSON.stringify({ ...cache, [cacheKey]: choice })}\n`, undefined, 0o644);
  } catch {
    // Only root writes the cache; remoteUser's lookups just search again.
  }
  return choice;
}
