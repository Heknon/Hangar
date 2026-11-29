import type { PkgCredentials } from "./config.ts";

/**
 * Tool configs as text. Each takes the file's current text (ours on tmpfs, else the user's own) and
 * returns it with Hangar's keys set and everything else kept, so rewriting is idempotent and a user's
 * `npm config set` or their own ~/.npmrc survives.
 */

export const pypiIndex = (url: string, repo: string) => `${url}/api/pypi/${repo}/simple`;
export const npmRegistry = (url: string, repo: string) => `${url}/api/npm/${repo}/`;
export const goProxy = (url: string, repo: string) => `${url}/api/go/${repo}`;

const MARK = "# hangar";

/** INI `[section] key = value` set in place (undefined removes the key); other sections, keys and comments are kept. */
export function setIni(existing: string | undefined, section: string, values: Record<string, string | undefined>): string {
  const lines = (existing ?? "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const out: string[] = [];
  const written = new Set<string>();
  let current = "";
  let seen = false;
  const put = (key: string) => {
    const value = values[key];
    if (value !== undefined && !written.has(key)) out.push(`${key} = ${value}`);
    written.add(key);
  };
  const rest = () => Object.keys(values).forEach(put);
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      if (current === section) rest();
      current = header[1]!.trim();
      seen ||= current === section;
      out.push(line);
      continue;
    }
    const key = /^\s*([^=#;\s]+)\s*=/.exec(line)?.[1];
    if (current === section && key !== undefined && key in values) put(key);
    else out.push(line);
  }
  if (!seen && Object.values(values).some((value) => value !== undefined)) {
    if (out.length && out.at(-1) !== "") out.push("");
    out.push(`[${section}]`);
    current = section;
  }
  if (current === section) rest();
  return `${out.join("\n")}\n`;
}

export function pipConf(existing: string | undefined, index: string, cert: string | undefined): string {
  return setIni(existing, "global", { "index-url": index, cert, "extra-index-url": undefined });
}

/** uv.toml: one default `[[index]]`; the user's other settings are kept, their own default index and index-url are replaced. */
export function uvToml(existing: string | undefined, index: string): string {
  const kept: string[] = [];
  let table = "";
  let block: string[] | undefined;
  const endBlock = () => {
    if (block && !block.some((line) => /^\s*default\s*=\s*true/.test(line) || line.includes(MARK))) kept.push(...block);
    block = undefined;
  };
  for (const line of (existing ?? "").split("\n")) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (header) {
      endBlock();
      table = header[1]!;
      if (/^\s*\[\[/.test(line) && table === "index") {
        block = [line];
        continue;
      }
    }
    if (block) block.push(line);
    else if (!((table === "" || table === "pip") && /^\s*(extra-)?index-url\s*=/.test(line))) kept.push(line);
  }
  endBlock();
  const body = kept.join("\n").replace(/\s+$/, "");
  return `${body ? `${body}\n\n` : ""}[[index]] ${MARK}: Artifactory, the only index\nname = "hangar"\nurl = ${JSON.stringify(index)}\ndefault = true\n`;
}

/** .npmrc: `registry`, the token for every npm repository on the host, and the CA; other lines kept. */
export function npmrc(existing: string | undefined, url: string, registry: string, credentials: PkgCredentials | undefined, cafile: string | undefined): string {
  const authPrefix = `${url.replace(/^https?:/, "")}/api/npm/`;
  const owned = (line: string) => {
    const key = /^\s*([^=\s]+)\s*=/.exec(line)?.[1];
    return key === "registry" || key === "cafile" || key === "always-auth" || (key?.startsWith(authPrefix) ?? false);
  };
  const kept = (existing ?? "").split("\n").filter((line) => line.trim() && !owned(line) && !line.startsWith(MARK));
  const ours = [`${MARK}: Artifactory`, `registry=${registry}`, ...(credentials ? [`${authPrefix}:_authToken=${credentials.token}`] : []), ...(cafile ? [`cafile=${cafile}`] : [])];
  return `${[...kept, ...ours].join("\n")}\n`;
}

interface NetrcEntry {
  machine: string;
  tokens: string[];
}

function parseNetrc(text: string): NetrcEntry[] {
  const words = text.replace(/#.*$/gm, "").split(/\s+/).filter(Boolean);
  const entries: NetrcEntry[] = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "machine" || words[i] === "default") {
      entries.push({ machine: words[i] === "default" ? "" : (words[++i] ?? ""), tokens: [] });
    } else entries.at(-1)?.tokens.push(words[i]!);
  }
  return entries;
}

/** netrc for pip, uv, go and curl --netrc: the Artifactory host's entry replaced, every other machine kept. */
export function netrc(existing: string | undefined, host: string, credentials: PkgCredentials | undefined): string {
  const machine = host.replace(/:\d+$/, "");
  const entries = parseNetrc(existing ?? "").filter((entry) => entry.machine !== machine);
  if (credentials) entries.push({ machine, tokens: ["login", credentials.username ?? "token", "password", credentials.token] });
  return entries.map((entry) => `${entry.machine ? `machine ${entry.machine}` : "default"} ${entry.tokens.join(" ")}\n`).join("");
}

/** docker and podman auths for the registry; other registries, helpers and settings kept. */
export function dockerConfig(existing: string | undefined, registry: string, credentials: PkgCredentials | undefined): string {
  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(existing ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch {
    config = {};
  }
  const auths = { ...(config.auths as Record<string, unknown> | undefined) };
  delete auths[registry];
  if (credentials) auths[registry] = { auth: Buffer.from(`${credentials.username ?? "token"}:${credentials.token}`).toString("base64") };
  const credHelpers = { ...(config.credHelpers as Record<string, unknown> | undefined) };
  delete credHelpers[registry];
  return `${JSON.stringify({ ...config, auths, ...(Object.keys(credHelpers).length ? { credHelpers } : { credHelpers: undefined }) }, null, 2)}\n`;
}

/** go's env file (GOENV): GOPROXY at Artifactory only; GOSUMDB off because sum.golang.org is unreachable here. */
export function goEnv(existing: string | undefined, proxy: string): string {
  const kept = (existing ?? "").split("\n").filter((line) => line.trim() && !/^(GOPROXY|GOSUMDB|GONOSUMDB|GOPRIVATE)=/.test(line));
  return `${[...kept, `GOPROXY=${proxy}`, "GOSUMDB=off"].join("\n")}\n`;
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The repository id `find` tells Maven users to give a non-default repository: unmirrored, with the credential. */
export const MAVEN_EXTRA = "hangar-extra";

/**
 * Maven global settings (MAVEN_ARGS --global-settings). Maven merges the user's ~/.m2/settings.xml over
 * these itself, so we never rewrite theirs; doctor reports a user mirror that takes over from ours.
 */
export function mavenSettings(url: string, repo: string, credentials: PkgCredentials | undefined): string {
  const server = (id: string) => `    <server>\n      <id>${id}</id>\n      <username>${xml(credentials!.username ?? "token")}</username>\n      <password>${xml(credentials!.token)}</password>\n    </server>`;
  const servers = credentials ? `\n  <servers>\n${server("hangar")}\n${server(MAVEN_EXTRA)}\n  </servers>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by hangar package: every Maven repository but ${MAVEN_EXTRA} is mirrored by Artifactory's ${xml(repo)}. -->
<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0">${servers}
  <mirrors>
    <mirror>
      <id>hangar</id>
      <mirrorOf>*,!${MAVEN_EXTRA}</mirrorOf>
      <url>${xml(`${url}/${repo}`)}</url>
    </mirror>
  </mirrors>
</settings>
`;
}

/** What in the user's own settings.xml takes precedence over Hangar's global one (Maven lets user settings win). */
export function mavenOverrides(userSettings: string): string[] {
  const text = userSettings.replace(/<!--[\s\S]*?-->/g, "");
  const field = (block: string, tag: string) => new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`).exec(block)?.[1] ?? "";
  const found: string[] = [];
  for (const [block] of text.matchAll(/<mirror>[\s\S]*?<\/mirror>/g)) {
    const id = field(block, "id");
    const of = field(block, "mirrorOf").split(",").map((entry) => entry.trim());
    if (id === "hangar") found.push("a <mirror> with id hangar replaces Hangar's");
    else if (of.some((entry) => ["*", "external:*", "external:http:*", "central"].includes(entry))) found.push(`mirror ${id || "(no id)"} (mirrorOf ${of.join(",")}) is used instead of Hangar's`);
  }
  for (const [block] of text.matchAll(/<server>[\s\S]*?<\/server>/g)) {
    const id = field(block, "id");
    if (id === "hangar" || id === MAVEN_EXTRA) found.push(`a <server> with id ${id} replaces Hangar's Artifactory credential`);
  }
  return found;
}

/** deb822 source for the Artifactory Debian repository, signed by the operator's key or the system keyring. */
export function aptSources(url: string, repo: string, suite: string, components: readonly string[], signedBy: string | undefined, comment = "the only apt source; the image's own are moved aside (*.hangar-disabled)"): string {
  return `# Written by hangar package: ${comment}.
Types: deb
URIs: ${url}/${repo}
Suites: ${suite}
Components: ${components.join(" ")}
${signedBy ? `Signed-By: ${signedBy}\n` : ""}`;
}

export function aptAuth(host: string, credentials: PkgCredentials | undefined): string {
  return credentials ? `machine ${host} login ${credentials.username ?? "token"} password ${credentials.token}\n` : "";
}

export function yumRepo(url: string, repo: string, credentials: PkgCredentials | undefined, gpgKey: string | undefined, cacert: string | undefined, extra?: { id: string; includepkgs: readonly string[] }): string {
  const header = extra
    ? `# Written by hangar package install for one install, then removed: only ${extra.includepkgs.join(" ")} may come from ${repo}.\n[${extra.id}]\nname=Artifactory ${repo} (hangar package install)\nbaseurl=${url}/${repo}\nenabled=0\nincludepkgs=${extra.includepkgs.join(" ")}`
    : `# Written by hangar package: the only yum/dnf repository; the image's own are moved aside (*.hangar-disabled).\n[hangar-${repo}]\nname=Artifactory ${repo}\nbaseurl=${url}/${repo}\nenabled=1`;
  return `${header}
${gpgKey ? `gpgcheck=1\ngpgkey=file://${gpgKey}` : "gpgcheck=1"}
${credentials ? `username=${credentials.username ?? "token"}\npassword=${credentials.token}\n` : ""}${cacert ? `sslcacert=${cacert}\n` : ""}`;
}

/**
 * apt preferences that let a temporary source provide exactly `packages` (bare names) and nothing else:
 * apt applies a package's own stanza before `Package: *`.
 */
export function aptPin(release: string, packages: readonly string[]): string {
  return `# Written by hangar package install for one install, then removed.
Package: ${packages.join(" ")}
Pin: release ${release}
Pin-Priority: 990

Package: *
Pin: release ${release}
Pin-Priority: -1
`;
}
