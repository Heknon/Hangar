import { PACKAGE_TYPE, type Ecosystem } from "@hangar/protocol";
import { json, type ArtifactoryClient, type HttpResult } from "./client.ts";
import type { PkgConfig } from "./config.ts";
import { registryOf } from "./setup.ts";
import { goProxy, MAVEN_EXTRA, npmRegistry, pypiIndex } from "./writers.ts";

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
  /** Text to paste rather than run: maven's pom.xml and Gradle dependency. */
  snippets?: string[];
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

export const FINDABLE: readonly Ecosystem[] = ["pypi", "npm", "docker", "apt", "rpm", "maven", "go"];

/** PEP 503: lowercase, runs of `-`, `_` and `.` become `-`. */
export const normalizePypi = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

/** `latest`: what the index itself calls current (npm's latest dist-tag, maven's release, go's @latest). */
type Lookup = { status: "found"; versions: string[]; latest?: string | undefined } | { status: "missing" } | { status: "skipped"; reason: string } | { status: "unsupported" };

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
      const metadata = json<{ versions?: Record<string, unknown>; "dist-tags"?: Record<string, string> }>(result);
      const versions = Object.keys(metadata?.versions ?? {});
      return versions.length ? { status: "found", versions, latest: metadata?.["dist-tags"]?.latest } : { status: "missing" };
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
    case "maven": {
      const [group, artifact] = name.split(":") as [string, string];
      const result = await client.get(`/${repo}/${group.replace(/\./g, "/")}/${artifact}/maven-metadata.xml`, "application/xml, text/xml, */*");
      if (result.status === 404) return { status: "missing" };
      if (result.status !== 200) return denied(result) ?? { status: "unsupported" };
      const { versions, release } = mavenMetadata(result.body);
      return versions.length ? { status: "found", versions, latest: release } : { status: "missing" };
    }
    case "go": {
      const base = `/api/go/${repo}/${goEscape(name)}/@`;
      const list = await client.get(`${base}v/list`, "text/plain, */*");
      if (list.status === 404 || list.status === 410) return { status: "missing" };
      if (list.status !== 200) return denied(list) ?? { status: "unsupported" };
      const versions = sortVersions(list.body.split("\n").map((line) => line.trim()).filter(Boolean));
      // A proxy may list nothing it hasn't cached yet; @latest still answers.
      const latest = await client.get(`${base}latest`).then((result) => (result.status === 200 ? json<{ Version?: string }>(result)?.Version : undefined));
      const all = latest && !versions.includes(latest) ? [...versions, latest] : versions;
      return all.length ? { status: "found", versions: all, latest } : { status: "missing" };
    }
  }
}

/** Version info for a version a go proxy doesn't list (pseudo-versions, uncached tags). */
async function goVersionExists(client: ArtifactoryClient, repo: string, module: string, version: string): Promise<boolean> {
  const result = await client.get(`/api/go/${repo}/${goEscape(module)}/@v/${goEscape(version)}.info`);
  return result.status === 200;
}

/** GOPROXY's case encoding: `github.com/Azure/x` is requested as `github.com/!azure/x`. */
export const goEscape = (path: string) => path.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
const goUnescape = (path: string) => path.replace(/!([a-z])/g, (_, letter: string) => letter.toUpperCase());

export function mavenMetadata(xml: string): { versions: string[]; release?: string } {
  const block = /<versions>([\s\S]*?)<\/versions>/.exec(xml)?.[1] ?? "";
  const versions = unique([...block.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)].map((match) => match[1]!));
  const release = /<release>\s*([^<\s]+)\s*<\/release>/.exec(xml)?.[1];
  return { versions, ...(release ? { release } : {}) };
}

const byVersion = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
const sortVersions = (versions: string[]) => [...versions].sort(byVersion);
/** The newest version that isn't a pre-release or snapshot, else the newest. */
const newest = (versions: readonly string[]) => {
  const sorted = sortVersions([...versions]);
  return sorted.filter((v) => !/SNAPSHOT|-(alpha|beta|rc|pre)|-0\.\d{14}-/i.test(v)).at(-1) ?? sorted.at(-1);
};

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
      // <image>/<tag>/manifest.json
      return file === "manifest.json" ? path.split("/").slice(0, -2).join("/") || undefined : undefined;
    case "apt":
      return /^([^_]+)_/.exec(file)?.[1];
    case "rpm":
      return /^(.+?)-\d[^-]*-[^-]+\.[^.]+\.rpm$/.exec(file)?.[1];
    case "maven": {
      // <group path>/<artifact>/<version>/<artifact>-<version>.pom
      const parts = path.split("/");
      if (!file.endsWith(".pom") || parts.length < 4) return undefined;
      return `${parts.slice(0, -3).join(".")}:${parts.at(-3)}`;
    }
    case "go": {
      const at = path.lastIndexOf("/@v/");
      return file.endsWith(".mod") && at > 0 ? goUnescape(path.slice(0, at)) : undefined;
    }
  }
}

/** AQL criteria for artifacts whose package name may be like `name`: by file name, or by path for docker and go. */
function nameCriteria(ecosystem: Ecosystem, pattern: (part: string) => string, name: string): string {
  const lower = name.toLowerCase();
  switch (ecosystem) {
    case "docker":
      return `"path":{"$match":${aqlEscape(pattern(lower))}},"name":"manifest.json"`;
    case "maven":
      return `"name":{"$match":${aqlEscape(`${pattern(lower.split(":").at(-1)!)}.pom`)}}`;
    case "go":
      return `"path":{"$match":${aqlEscape(`*${pattern(goEscape(name).split("/").at(-1)!)}`)}},"name":{"$match":"*.mod"}`;
    default:
      return `"name":{"$match":${aqlEscape(pattern(lower.replace(/^@[^/]+\//, "")))}}`;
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
  const field = nameCriteria(ecosystem, (part) => `${part.replace(/[^a-z0-9!]/g, "").slice(0, 2)}*`, ecosystem === "pypi" ? normalizePypi(name) : name);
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

type Commands = { commands: string[]; snippets?: string[]; note?: string };

function commandsFor(ecosystem: Ecosystem, ctx: FindContext, repo: string, isDefault: boolean, name: string, version: string | undefined, found: { versions: readonly string[]; latest?: string | undefined }): Commands {
  const url = ctx.config.url;
  const os = ctx.config.osPackages;
  const osNote = os.state === "allowed" ? undefined : `OS packages ${os.reason}`;
  const withNote = (commands: Commands): Commands => (osNote ? { ...commands, note: commands.note ? `${commands.note}. ${osNote}` : osNote } : commands);
  /** From another repository: hangar package adds it for this one install, limited to the packages named. */
  const osExtra = (spec: string): Commands =>
    os.state === "allowed"
      ? { commands: [`${os.sudo}hangar package install ${ecosystem} ${spec} --repo ${repo}`], note: `${repo} is not this environment's ${ecosystem} source (${ctx.osDefault ?? "none"}); hangar package adds it for this install only, for ${spec} alone` }
      : { commands: [], note: `${repo} is not this environment's ${ecosystem} source (${ctx.osDefault ?? "none"}), and OS packages ${os.reason}` };
  switch (ecosystem) {
    case "pypi": {
      const spec = version ? `${name}==${version}` : name;
      if (isDefault) return { commands: [`uv pip install ${spec}`, `pip install ${spec}`] };
      const index = pypiIndex(url, repo);
      return { commands: [`uv pip install --index-url ${index} ${spec}`, `pip install --index-url ${index} ${spec}`] };
    }
    case "npm": {
      // A bare name means the latest dist-tag, which a repository need not have.
      const spec = version ? `${name}@${version}` : found.latest ? name : `${name}@${newest(found.versions)}`;
      return { commands: [isDefault ? `npm install ${spec}` : `npm install ${spec} --registry ${npmRegistry(url, repo)}`] };
    }
    case "docker":
      return { commands: [`docker pull ${registryOf(ctx.config)}/${repo}/${name}:${version ?? suggestedTag(found.versions)}`] };
    case "apt": {
      const spec = version ? `${name}=${version}` : name;
      return isDefault ? withNote({ commands: [`${os.sudo}apt-get install ${spec}`] }) : osExtra(spec);
    }
    case "rpm": {
      const spec = version ? `${name}-${version.split("-")[0]}` : name;
      return isDefault ? withNote({ commands: [`${os.sudo}dnf install ${spec}`] }) : osExtra(spec);
    }
    case "maven": {
      const [group, artifact] = name.split(":") as [string, string];
      const chosen = version ?? found.latest ?? newest(found.versions)!;
      const coordinates = `${name}:${chosen}`;
      const snippets = [
        `<dependency>\n  <groupId>${group}</groupId>\n  <artifactId>${artifact}</artifactId>\n  <version>${chosen}</version>\n</dependency>`,
        `implementation("${coordinates}")`,
      ];
      if (isDefault) return { commands: [`mvn dependency:get -Dartifact=${coordinates}`], snippets };
      const repoUrl = `${url}/${repo}`;
      return {
        commands: [`mvn dependency:get -Dartifact=${coordinates} -DremoteRepositories=${MAVEN_EXTRA}::default::${repoUrl}`],
        snippets: [...snippets, `<repository>\n  <id>${MAVEN_EXTRA}</id>\n  <url>${repoUrl}</url>\n</repository>`],
        note: `${repo} is not the default; to build with it, add the <repository> to the pom (Hangar's Maven settings leave the id ${MAVEN_EXTRA} unmirrored and give it the Artifactory credential)`,
      };
    }
    case "go": {
      const spec = `${name}@${version ?? found.latest ?? newest(found.versions)}`;
      if (isDefault) return { commands: [`go get ${spec}`] };
      const fallback = defaultRepo("go", ctx);
      // The default first: go falls through on 404, so dependencies keep coming from the default.
      return { commands: [`GOPROXY=${fallback ? `${goProxy(url, fallback)},` : ""}${goProxy(url, repo)} go get ${spec}`] };
    }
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
export async function findPackage(ctx: FindContext, ecosystem: Ecosystem, name: string, asked?: string): Promise<FindResult> {
  const version = ecosystem === "go" && asked && !asked.startsWith("v") ? `v${asked}` : asked;
  const result: FindResult = { ecosystem, name, ...(version ? { version } : {}), found: [], skipped: [], searched: [], summary: "" };
  if (!FINDABLE.includes(ecosystem)) {
    result.summary = `find supports ${FINDABLE.join(", ")}; use search_packages for ${ecosystem}`;
    return result;
  }
  if (ecosystem === "maven" && !/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(name)) {
    result.summary = `maven packages are named group:artifact (like org.slf4j:slf4j-api), not ${name}`;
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
    let matches = version ? found.versions.includes(version) || found.versions.some((v) => v.startsWith(`${version}-`)) : true;
    if (!matches && version && ecosystem === "go" && (await goVersionExists(ctx.client, repo, name, version))) {
      matches = true;
      found.versions.push(version);
    }
    if (!matches) continue;
    const { commands, snippets, note } = commandsFor(ecosystem, ctx, repo, isDefault, name, version, found);
    result.found.push({ repo, type: types.get(repo) ?? (isDefault ? "DEFAULT" : ""), default: isDefault, versions: keepVersions(found.versions, version), commands, ...(snippets ? { snippets } : {}), ...(note ? { note } : {}) });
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
  const term = query.toLowerCase().replace(/[^a-z0-9@/_.:-]/g, "");
  const field = nameCriteria(ecosystem, (part) => `*${part}*`, term);
  const result = await ctx.client.aql(`items.find({"$or":[${keys.map((key) => `{"repo":${aqlEscape(key)}}`).join(",")}],${field}}).include("name","path","repo").limit(1000)`);
  const byName = new Map<string, Set<string>>();
  for (const item of result.status === 200 ? (json<{ results?: { name: string; path: string; repo: string }[] }>(result)?.results ?? []) : []) {
    const name = nameFromFile(ecosystem, item.name, item.path === "." ? item.name : `${item.path}/${item.name}`);
    if (!name || !name.toLowerCase().includes(term.replace(/^@[^/]+\//, "").split(":").at(-1)!)) continue;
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
