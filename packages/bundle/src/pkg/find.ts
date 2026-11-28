import { PACKAGE_TYPE, type Ecosystem } from "@hangar/protocol";
import { json, type ArtifactoryClient, type HttpResult } from "./client.ts";
import type { PkgConfig } from "./config.ts";
import { registryOf } from "./setup.ts";
import { npmRegistry, pypiIndex } from "./writers.ts";

export interface Repository {
  key: string;
  type: string;
  packageType: string;
  default: boolean;
}

export interface Location {
  repo: string;
  type: string;
  default: boolean;
  /** Newest last, at most 20 (the version asked for is always included when present). */
  versions: string[];
  commands: string[];
  note?: string;
}

export interface FindResult {
  ecosystem: Ecosystem;
  name: string;
  version?: string;
  found: Location[];
  /** Repositories that could not be searched: no read access, or an error. */
  skipped: { repo: string; reason: string }[];
  searched: string[];
  closeMatches?: string[];
  summary: string;
}

export interface FindContext {
  client: ArtifactoryClient;
  config: PkgConfig;
  /** The apt/rpm default for this image's release, when there is one. */
  osDefault?: string | undefined;
}

export const FINDABLE: readonly Ecosystem[] = ["pypi", "npm", "docker", "apt", "rpm"];

/** PEP 503: lowercase, runs of `-`, `_` and `.` become `-`. */
export const normalizePypi = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

type Lookup = { status: "found"; versions: string[] } | { status: "missing" } | { status: "skipped"; reason: string } | { status: "unsupported" };

const denied = (result: HttpResult): Lookup | undefined =>
  result.status === 401 || result.status === 403 ? { status: "skipped", reason: `no read access (HTTP ${result.status})` } : undefined;

const unique = (values: string[]) => [...new Set(values)];

/** Versions from a PyPI simple page's file names: `name-1.0.tar.gz`, `name-1.0-py3-none-any.whl`. */
export function pypiVersions(html: string): string[] {
  const files = [...html.matchAll(/<a\b[^>]*>([^<]+)<\/a>/gi)].map((match) => match[1]!.trim());
  return unique(
    files
      .map((file) => {
        if (file.endsWith(".whl")) return file.split("-")[1];
        return /^.+?-(\d[^-]*?)(\.tar\.gz|\.tar\.bz2|\.zip|\.tgz)$/.exec(file)?.[1];
      })
      .filter((version): version is string => !!version),
  );
}

const aqlEscape = (value: string) => JSON.stringify(value);

async function aqlProperty(client: ArtifactoryClient, repo: string, property: string, name: string, versionProps: string[]): Promise<Lookup> {
  const query = `items.find({"repo":${aqlEscape(repo)},"@${property}":${aqlEscape(name)}}).include("name","repo",${versionProps.map((p) => aqlEscape(`@${p}`)).join(",")})`;
  const result = await client.aql(query);
  const refused = denied(result);
  if (refused) return refused;
  if (result.status !== 200) return { status: "skipped", reason: `AQL search failed (HTTP ${result.status})` };
  const items = json<{ results?: { properties?: { key: string; value: string }[] }[] }>(result)?.results ?? [];
  if (!items.length) return { status: "missing" };
  const versions = items.map((item) => {
    const props = Object.fromEntries((item.properties ?? []).map((p) => [p.key, p.value]));
    return versionProps.map((p) => props[p]).filter(Boolean).join("-");
  });
  return { status: "found", versions: unique(versions.filter(Boolean)) };
}

async function lookup(ecosystem: Ecosystem, client: ArtifactoryClient, repo: string, name: string): Promise<Lookup> {
  switch (ecosystem) {
    case "pypi": {
      const result = await client.get(`/api/pypi/${repo}/simple/${normalizePypi(name)}/`, "text/html");
      if (result.status === 404) return { status: "missing" };
      if (result.status !== 200) return denied(result) ?? { status: "unsupported" };
      const versions = pypiVersions(result.body);
      return versions.length ? { status: "found", versions } : { status: "missing" };
    }
    case "npm": {
      const result = await client.get(`/api/npm/${repo}/${name.replace("/", "%2f")}`);
      if (result.status === 404) return { status: "missing" };
      if (result.status !== 200) return denied(result) ?? { status: "unsupported" };
      const versions = Object.keys(json<{ versions?: Record<string, unknown> }>(result)?.versions ?? {});
      return versions.length ? { status: "found", versions } : { status: "missing" };
    }
    case "docker": {
      const result = await client.get(`/api/docker/${repo}/v2/${name}/tags/list`);
      if (result.status === 404) return { status: "missing" };
      if (result.status !== 200) return denied(result) ?? { status: "unsupported" };
      const tags = json<{ tags?: string[] | null }>(result)?.tags ?? [];
      return tags.length ? { status: "found", versions: tags } : { status: "missing" };
    }
    case "apt":
      return aqlProperty(client, repo, "deb.name", name, ["deb.version"]);
    case "rpm":
      return aqlProperty(client, repo, "rpm.metadata.name", name, ["rpm.metadata.version", "rpm.metadata.release"]);
    default:
      return { status: "unsupported" };
  }
}

/** Package names out of artifact file names, for close matches. */
export function nameFromFile(ecosystem: Ecosystem, file: string, path: string): string | undefined {
  switch (ecosystem) {
    case "pypi":
      return file.endsWith(".whl") ? normalizePypi(file.split("-")[0]!) : /^(.+?)-\d/.exec(file)?.[1]?.toLowerCase().replace(/[-_.]+/g, "-");
    case "npm": {
      const scoped = /^(@[^/]+\/[^/]+)\/-\//.exec(path)?.[1];
      return scoped ?? /^(.+?)-\d[^-]*\.tgz$/.exec(file)?.[1];
    }
    case "docker":
      return file === "manifest.json" ? path.split("/").slice(0, -1).join("/") || undefined : undefined;
    case "apt":
      return /^([^_]+)_/.exec(file)?.[1];
    case "rpm":
      return /^(.+?)-\d[^-]*-[^-]+\.[^.]+\.rpm$/.exec(file)?.[1];
    default:
      return undefined;
  }
}

export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}

async function closeMatches(ecosystem: Ecosystem, client: ArtifactoryClient, repos: readonly string[], name: string): Promise<string[]> {
  if (!repos.length) return [];
  const target = ecosystem === "pypi" ? normalizePypi(name) : name.toLowerCase();
  const bare = target.replace(/^@[^/]+\//, "");
  const prefix = bare.replace(/[^a-z0-9]/g, "").slice(0, 2);
  const field = ecosystem === "docker" ? `"path":{"$match":${aqlEscape(`${prefix}*`)}},"name":"manifest.json"` : `"name":{"$match":${aqlEscape(`${prefix}*`)}}`;
  const query = `items.find({"$or":[${repos.map((repo) => `{"repo":${aqlEscape(repo)}}`).join(",")}],${field}}).include("name","path","repo").limit(500)`;
  const result = await client.aql(query).catch(() => undefined);
  const items = result?.status === 200 ? (json<{ results?: { name: string; path: string }[] }>(result)?.results ?? []) : [];
  const names = unique(items.map((item) => nameFromFile(ecosystem, item.name, item.path === "." ? item.name : `${item.path}/${item.name}`)).filter((n): n is string => !!n));
  return names
    .map((candidate) => ({ candidate, distance: editDistance(candidate.toLowerCase().replace(/^@[^/]+\//, ""), bare) }))
    .filter(({ candidate, distance }) => candidate.toLowerCase() !== target && (distance <= 2 || candidate.toLowerCase().includes(bare)))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 10)
    .map(({ candidate }) => candidate);
}

/** The tag to suggest when none was asked for: `latest` only if it exists, else the newest-looking tag. */
export function suggestedTag(tags: readonly string[]): string {
  if (tags.includes("latest")) return "latest";
  return [...tags].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) ?? "latest";
}

function commandsFor(ecosystem: Ecosystem, ctx: FindContext, repo: string, isDefault: boolean, name: string, version: string | undefined, available: readonly string[]): { commands: string[]; note?: string } {
  const url = ctx.config.url;
  const sudo = ctx.config.osPackages.sudo;
  const osNote = ctx.config.osPackages.state === "allowed" ? undefined : `OS packages ${ctx.config.osPackages.reason}`;
  switch (ecosystem) {
    case "pypi": {
      const spec = version ? `${name}==${version}` : name;
      if (isDefault) return { commands: [`uv pip install ${spec}`, `pip install ${spec}`] };
      const index = pypiIndex(url, repo);
      return { commands: [`uv pip install --index-url ${index} ${spec}`, `pip install --index-url ${index} ${spec}`] };
    }
    case "npm": {
      const spec = version ? `${name}@${version}` : name;
      return { commands: [isDefault ? `npm install ${spec}` : `npm install ${spec} --registry ${npmRegistry(url, repo)}`] };
    }
    case "docker":
      return { commands: [`docker pull ${registryOf(ctx.config)}/${repo}/${name}:${version ?? suggestedTag(available)}`] };
    case "apt": {
      const command = `${sudo}apt-get install ${version ? `${name}=${version}` : name}`;
      if (isDefault) return { commands: [command], ...(osNote ? { note: osNote } : {}) };
      return { commands: [], note: `${repo} is not this environment's apt source (${ctx.osDefault ?? "none"}), so apt-get cannot install from it; ask for it to become the default (customizations.hangar.packages.apt)` };
    }
    case "rpm": {
      const spec = version ? `${name}-${version.split("-")[0]}` : name;
      if (isDefault) return { commands: [`${sudo}dnf install ${spec}`], ...(osNote ? { note: osNote } : {}) };
      return {
        commands: [`${sudo}dnf install --repofrompath=${repo},${url}/${repo} ${spec}`],
        note: `${repo} is not this environment's configured repository; --repofrompath sends no credentials, so this only works if ${repo} allows anonymous reads${osNote ? `. OS packages ${ctx.config.osPackages.reason}` : ""}`,
      };
    }
    default:
      return { commands: [] };
  }
}

export function defaultRepo(ecosystem: Ecosystem, ctx: FindContext): string | undefined {
  const value = ctx.config.ecosystems[ecosystem];
  if (!value) return undefined;
  if (ecosystem === "apt" || ecosystem === "rpm") return ctx.osDefault;
  return (value as { default: string }).default;
}

export async function listRepositories(client: ArtifactoryClient, ecosystem?: Ecosystem): Promise<{ repos: { key: string; type: string; packageType: string }[]; error?: string }> {
  const result = await client.get(`/api/repositories${ecosystem ? `?packageType=${PACKAGE_TYPE[ecosystem]}` : ""}`);
  if (result.status !== 200) return { repos: [], error: `cannot list repositories (HTTP ${result.status})` };
  const all = json<{ key: string; type?: string; packageType?: string }[]>(result) ?? [];
  const seen = new Set<string>();
  const repos = all
    .filter((repo) => !seen.has(repo.key) && seen.add(repo.key))
    .map((repo) => ({ key: repo.key, type: (repo.type ?? "").toUpperCase(), packageType: (repo.packageType ?? "").toLowerCase() }))
    .filter((repo) => !ecosystem || !repo.packageType || repo.packageType === PACKAGE_TYPE[ecosystem]);
  return { repos };
}

const VERSION_LIMIT = 20;
const keepVersions = (versions: string[], wanted: string | undefined) => {
  const tail = versions.slice(-VERSION_LIMIT);
  return wanted && versions.includes(wanted) && !tail.includes(wanted) ? [wanted, ...tail.slice(1)] : tail;
};

/**
 * find_package: the default repository first, then every other repository of the package's type
 * (local, remote and virtual alike), each through its native index. Only "found nowhere" means unavailable.
 */
export async function findPackage(ctx: FindContext, ecosystem: Ecosystem, name: string, version?: string): Promise<FindResult> {
  const result: FindResult = { ecosystem, name, ...(version ? { version } : {}), found: [], skipped: [], searched: [], summary: "" };
  if (!FINDABLE.includes(ecosystem)) {
    result.summary = `find supports ${FINDABLE.join(", ")}; use search_packages for ${ecosystem}`;
    return result;
  }
  const fallback = defaultRepo(ecosystem, ctx);
  const listed = await listRepositories(ctx.client, ecosystem);
  if (listed.error) result.skipped.push({ repo: "(repository list)", reason: listed.error });
  const types = new Map(listed.repos.map((repo) => [repo.key, repo.type]));
  const order = unique([...(fallback ? [fallback] : []), ...listed.repos.map((repo) => repo.key)]);

  for (const repo of order) {
    const isDefault = repo === fallback;
    let found: Lookup;
    try {
      found = await lookup(ecosystem, ctx.client, repo, name);
    } catch (error) {
      result.skipped.push({ repo, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    result.searched.push(repo);
    if (found.status === "skipped") result.skipped.push({ repo, reason: found.reason });
    if (found.status === "unsupported") result.skipped.push({ repo, reason: `its ${ecosystem} index did not answer` });
    if (found.status !== "found") continue;
    const matches = version ? found.versions.includes(version) || found.versions.some((v) => v.startsWith(`${version}-`)) : true;
    if (!matches) continue;
    const { commands, note } = commandsFor(ecosystem, ctx, repo, isDefault, name, version, found.versions);
    result.found.push({ repo, type: types.get(repo) ?? (isDefault ? "DEFAULT" : ""), default: isDefault, versions: keepVersions(found.versions, version), commands, ...(note ? { note } : {}) });
  }

  const what = `${name}${version ? ` ${version}` : ""}`;
  if (result.found.length) {
    const first = result.found[0]!;
    result.summary = first.default ? `${what} is in the default repository ${first.repo}` : `${what} is not in the default repository${fallback ? ` ${fallback}` : ""}; found in ${result.found.map((l) => l.repo).join(", ")}`;
  } else {
    result.closeMatches = await closeMatches(ecosystem, ctx.client, result.searched, name);
    result.summary = `${what} was found in none of the ${result.searched.length} ${ecosystem} repositories searched${result.skipped.length ? ` (${result.skipped.length} could not be searched)` : ""}${result.closeMatches.length ? `; close matches: ${result.closeMatches.join(", ")}` : ""}`;
  }
  return result;
}

/** search_packages: names matching `query` across every repository of the type (AQL), plus docker's catalog. */
export async function searchPackages(ctx: FindContext, ecosystem: Ecosystem, query: string): Promise<{ name: string; repos: string[] }[]> {
  const { repos } = await listRepositories(ctx.client, ecosystem);
  const keys = unique([...(defaultRepo(ecosystem, ctx) ? [defaultRepo(ecosystem, ctx)!] : []), ...repos.map((repo) => repo.key)]);
  if (!keys.length) return [];
  const term = query.toLowerCase().replace(/[^a-z0-9@/_.-]/g, "");
  const field = ecosystem === "docker" ? `"path":{"$match":${aqlEscape(`*${term}*`)}},"name":"manifest.json"` : `"name":{"$match":${aqlEscape(`*${term}*`)}}`;
  const result = await ctx.client.aql(`items.find({"$or":[${keys.map((key) => `{"repo":${aqlEscape(key)}}`).join(",")}],${field}}).include("name","path","repo").limit(1000)`);
  const byName = new Map<string, Set<string>>();
  for (const item of result.status === 200 ? (json<{ results?: { name: string; path: string; repo: string }[] }>(result)?.results ?? []) : []) {
    const name = nameFromFile(ecosystem, item.name, item.path === "." ? item.name : `${item.path}/${item.name}`);
    if (!name || !name.toLowerCase().includes(term.replace(/^@[^/]+\//, ""))) continue;
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name)!.add(item.repo);
  }
  return [...byName].map(([name, found]) => ({ name, repos: [...found] })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 50);
}

/** docker_tags: an image's tags in every docker repository that has it. */
export async function dockerTags(ctx: FindContext, image: string): Promise<{ repo: string; tags: string[] }[]> {
  const found = await findPackage(ctx, "docker", image);
  return found.found.map((location) => ({ repo: location.repo, tags: location.versions }));
}
