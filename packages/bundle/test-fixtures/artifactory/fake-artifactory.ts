// An Artifactory-shaped server for hangar package's tests: repository list, PyPI simple indexes with real
// wheels, npm metadata, docker tags, maven-metadata.xml, GOPROXY, AQL, Debian repositories with real
// (tiny) .debs, rpm metadata paths, token checks, and the broker's credentials endpoint. Node builtins only, so the Docker test runs it as a sidecar with the bundle's node.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { crc32, gzipSync } from "node:zlib";

export const TOKENS: Record<string, string> = { "alice-token": "alice", "bob-token": "bob" };
export const ENV_TOKEN = "hgv_pkg_test";

interface Repo {
  key: string;
  type: "LOCAL" | "REMOTE" | "VIRTUAL";
  packageType: string;
  /** Needs a token: anonymous reads get 401. */
  private?: boolean;
  /** Users who get 403. */
  deny?: string[];
}

export const REPOS: Repo[] = [
  { key: "pypi-official", type: "VIRTUAL", packageType: "pypi" },
  { key: "pypi-ml", type: "LOCAL", packageType: "pypi", private: true },
  { key: "pypi-secret", type: "LOCAL", packageType: "pypi", private: true, deny: ["alice"] },
  { key: "pypi-remote", type: "REMOTE", packageType: "pypi" },
  { key: "npm-official", type: "VIRTUAL", packageType: "npm" },
  { key: "npm-internal", type: "LOCAL", packageType: "npm", private: true },
  { key: "docker-official", type: "VIRTUAL", packageType: "docker" },
  { key: "docker-team", type: "LOCAL", packageType: "docker" },
  { key: "debian-bookworm", type: "REMOTE", packageType: "debian" },
  { key: "debian-team", type: "LOCAL", packageType: "debian" },
  { key: "rhel9-baseos", type: "REMOTE", packageType: "rpm" },
  { key: "rocky9-extra", type: "LOCAL", packageType: "rpm" },
  { key: "maven-official", type: "VIRTUAL", packageType: "maven" },
  { key: "maven-team", type: "LOCAL", packageType: "maven", private: true },
  { key: "go-official", type: "VIRTUAL", packageType: "go" },
  { key: "go-team", type: "LOCAL", packageType: "go" },
];

/** package → versions, per repository. pypi-official is virtual over pypi-remote, so they share content. */
export const PYPI: Record<string, Record<string, string[]>> = {
  "pypi-official": { "hangar-demo": ["1.0.0"], requests: ["2.31.0", "2.32.3"] },
  "pypi-remote": { "hangar-demo": ["1.0.0"], requests: ["2.31.0", "2.32.3"] },
  "pypi-ml": { "hangar-ml": ["0.3.0", "0.4.0"] },
  "pypi-secret": { "hangar-ml": ["9.9.9"], "top-secret": ["1.0"] },
};
export const NPM: Record<string, Record<string, string[]>> = {
  "npm-official": { "left-pad": ["1.2.0", "1.3.0"] },
  "npm-internal": { "@acme/utils": ["2.0.0", "2.1.0"], "@acme/preview": ["0.9.0", "0.10.0-beta.1"] },
};
/** Dist-tags other than the default `latest` (the newest version); a repository need not have `latest` at all. */
const NPM_TAGS: Record<string, Record<string, string>> = { "@acme/preview": { next: "0.10.0-beta.1" } };
export const DOCKER: Record<string, Record<string, string[]>> = {
  "docker-official": { "library/python": ["3.11", "3.12"], "acme/builder": ["1.0"] },
  "docker-team": { "acme/builder": ["1.0", "1.1"] },
};
export const DEB: Record<string, Record<string, string[]>> = { "debian-bookworm": { jq: ["1.6-2.1"] }, "debian-team": { ripgrep: ["13.0.0-4"] } };
export const RPM: Record<string, Record<string, [string, string][]>> = { "rhel9-baseos": { jq: [["1.6", "17.el9"]] }, "rocky9-extra": { ripgrep: [["13.0.0", "3.el9"]] } };
/** group:artifact → versions; `release` in maven-metadata.xml is the last one. */
export const MAVEN: Record<string, Record<string, string[]>> = {
  "maven-official": { "org.slf4j:slf4j-api": ["2.0.9", "2.0.13"] },
  "maven-team": { "com.acme:widgets": ["1.0.0", "1.1.0", "1.2.0-SNAPSHOT"] },
};
/** module → versions; @latest is the last one. go-team's module has capitals, so its paths are case-encoded. */
export const GO: Record<string, Record<string, string[]>> = {
  "go-official": { "github.com/acme/kit": ["v1.0.0", "v1.2.0"] },
  "go-team": { "github.com/Acme/Widgets": ["v0.1.0", "v0.2.0"] },
};
/** What each Debian repository's Release says about itself: a remote of Debian, and an Artifactory local. */
const DEB_ORIGIN: Record<string, string> = { "debian-bookworm": "Debian", "debian-team": "Artifactory" };
export const DEB_SUITE = "bookworm";

// --- a real, installable wheel -------------------------------------------------------------------

function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const b64 = (data: string) => createHash("sha256").update(data).digest("base64url");

export function wheel(name: string, version: string): { file: string; data: Buffer } {
  const module = name.replace(/-/g, "_");
  const info = `${module}-${version}.dist-info`;
  const files: Record<string, string> = {
    [`${module}/__init__.py`]: `VERSION = ${JSON.stringify(version)}\n`,
    [`${info}/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
    [`${info}/WHEEL`]: "Wheel-Version: 1.0\nGenerator: fake-artifactory\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
  };
  files[`${info}/RECORD`] = `${Object.entries(files).map(([path, text]) => `${path},sha256=${b64(text)},${Buffer.byteLength(text)}`).join("\n")}\n${info}/RECORD,,\n`;
  return { file: `${module}-${version}-py3-none-any.whl`, data: zip(files) };
}

// --- real, installable (tiny) .debs and their repository metadata -------------------------------

function tar(entries: { name: string; data?: string }[]): Buffer<ArrayBufferLike> {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const header = Buffer.alloc(512);
    const field = (offset: number, length: number, value: string) => header.write(value, offset, length, "ascii");
    const octal = (offset: number, length: number, value: number) => field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
    field(0, 100, entry.name);
    octal(100, 8, entry.data === undefined ? 0o755 : 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, data.length);
    octal(136, 12, 946684800);
    field(148, 8, "        ");
    field(156, 1, entry.data === undefined ? "5" : "0");
    field(257, 8, "ustar\x0000");
    field(265, 32, "root");
    field(297, 32, "root");
    let sum = 0;
    for (const byte of header) sum += byte;
    field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

function ar(members: Record<string, Buffer<ArrayBufferLike>>): Buffer<ArrayBufferLike> {
  const parts: Buffer<ArrayBufferLike>[] = [Buffer.from("!<arch>\n")];
  for (const [name, data] of Object.entries(members)) {
    parts.push(Buffer.from(`${name.padEnd(16)}${"946684800".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\x60\n`), data);
    if (data.length % 2) parts.push(Buffer.from("\n"));
  }
  return Buffer.concat(parts);
}

const debControl = (name: string, version: string) => `Package: ${name}\nVersion: ${version}\nArchitecture: all\nMaintainer: Hangar tests <tests@hangar.invalid>\nDescription: a stand-in ${name} for Hangar's tests\n`;

/** A .deb with uncompressed members (dpkg reads them), so its bytes don't depend on node's zlib. */
export function deb(name: string, version: string): { file: string; path: string; data: Buffer } {
  const doc = `./usr/share/doc/${name}/`;
  const control = tar([{ name: "./" }, { name: "./control", data: debControl(name, version) }]);
  const data = tar([{ name: "./" }, { name: "./usr/" }, { name: "./usr/share/" }, { name: "./usr/share/doc/" }, { name: doc }, { name: `${doc}hangar-fake`, data: `${name} ${version}\n` }]);
  const file = `${name}_${version}_all.deb`;
  return { file, path: `pool/main/${name[0]}/${name}/${file}`, data: ar({ "debian-binary": Buffer.from("2.0\n"), "control.tar": control, "data.tar": data }) };
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function debPackages(repo: string): string {
  return Object.entries(DEB[repo] ?? {})
    .flatMap(([name, versions]) => versions.map((version) => ({ name, version, built: deb(name, version) })))
    .map(({ name, version, built }) => `${debControl(name, version)}Filename: ${built.path}\nSize: ${built.data.length}\nSHA256: ${sha256(built.data)}\n`)
    .join("\n");
}

export const DEB_ARCHES = ["amd64", "arm64"];

/** The suite's Release; tests sign it (InRelease) with a throwaway key, since apt refuses unsigned repositories. */
export function debRelease(repo: string): string {
  const packages = debPackages(repo);
  const origin = DEB_ORIGIN[repo] ?? "Artifactory";
  return `Origin: ${origin}\nLabel: ${origin}\nSuite: ${DEB_SUITE}\nCodename: ${DEB_SUITE}\nDate: Sat, 01 Jan 2000 00:00:00 UTC\nArchitectures: ${DEB_ARCHES.join(" ")}\nComponents: main\nSHA256:\n${DEB_ARCHES.map((arch) => ` ${sha256(packages)} ${Buffer.byteLength(packages)} main/binary-${arch}/Packages`).join("\n")}\n`;
}

/** Empty but valid rpm-md metadata, so dnf loads the repository (and asks it for packages) without real .rpms. */
export function rpmRepodata(): Record<string, Buffer> {
  const ns = { primary: "common", filelists: "filelists", other: "other" } as const;
  const files: Record<string, Buffer> = {};
  const entries = Object.entries(ns).map(([type, name]) => {
    const open = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<${type === "primary" ? "metadata" : type === "filelists" ? "filelists" : "otherdata"} xmlns="http://linux.duke.edu/metadata/${name}" packages="0">\n</${type === "primary" ? "metadata" : type === "filelists" ? "filelists" : "otherdata"}>\n`);
    const gz = gzipSync(open);
    files[`${type}.xml.gz`] = gz;
    return `  <data type="${type}">\n    <checksum type="sha256">${sha256(gz)}</checksum>\n    <open-checksum type="sha256">${sha256(open)}</open-checksum>\n    <location href="repodata/${type}.xml.gz"/>\n    <timestamp>946684800</timestamp>\n    <size>${gz.length}</size>\n    <open-size>${open.length}</open-size>\n  </data>`;
  });
  files["repomd.xml"] = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<repomd xmlns="http://linux.duke.edu/metadata/repo" xmlns:rpm="http://linux.duke.edu/metadata/rpm">\n  <revision>946684800</revision>\n${entries.join("\n")}\n</repomd>\n`);
  return files;
}

// --- AQL ----------------------------------------------------------------------------------------

interface Item {
  repo: string;
  path: string;
  name: string;
  properties: Record<string, string>;
}

function items(): Item[] {
  const out: Item[] = [];
  for (const [repo, pkgs] of Object.entries(PYPI)) for (const [name, versions] of Object.entries(pkgs)) for (const v of versions) out.push({ repo, path: name, name: wheel(name, v).file, properties: {} });
  for (const [repo, pkgs] of Object.entries(NPM)) for (const [name, versions] of Object.entries(pkgs)) for (const v of versions) out.push({ repo, path: `${name}/-`, name: `${name.split("/").at(-1)}-${v}.tgz`, properties: {} });
  for (const [repo, images] of Object.entries(DOCKER)) for (const [image, tags] of Object.entries(images)) for (const tag of tags) out.push({ repo, path: `${image}/${tag}`, name: "manifest.json", properties: {} });
  for (const [repo, pkgs] of Object.entries(DEB)) for (const [name, versions] of Object.entries(pkgs)) for (const v of versions) out.push({ repo, path: `pool/main/${name[0]}/${name}`, name: `${name}_${v}_all.deb`, properties: { "deb.name": name, "deb.version": v } });
  for (const [repo, pkgs] of Object.entries(MAVEN))
    for (const [coordinates, versions] of Object.entries(pkgs))
      for (const v of versions) {
        const [group, artifact] = coordinates.split(":") as [string, string];
        for (const ext of ["pom", "jar"]) out.push({ repo, path: `${group.replace(/\./g, "/")}/${artifact}/${v}`, name: `${artifact}-${v}.${ext}`, properties: {} });
      }
  for (const [repo, modules] of Object.entries(GO)) for (const [module, versions] of Object.entries(modules)) for (const v of versions) for (const ext of ["info", "mod", "zip"]) out.push({ repo, path: `${goEscape(module)}/@v`, name: `${v}.${ext}`, properties: {} });
  for (const [repo, pkgs] of Object.entries(RPM)) for (const [name, versions] of Object.entries(pkgs)) for (const [v, r] of versions) out.push({ repo, path: "Packages", name: `${name}-${v}-${r}.x86_64.rpm`, properties: { "rpm.metadata.name": name, "rpm.metadata.version": v, "rpm.metadata.release": r } });
  return out;
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

function aql(query: string, canRead: (repo: string) => boolean): Item[] {
  const start = query.indexOf("items.find(") + "items.find(".length;
  const end = query.indexOf(").include(");
  const criteria = JSON.parse(query.slice(start, end === -1 ? query.lastIndexOf(")") : end)) as Record<string, unknown>;
  const repos = criteria.$or ? (criteria.$or as { repo: string }[]).map((c) => c.repo) : criteria.repo ? [criteria.repo as string] : undefined;
  const matches = (value: string, condition: unknown) => (typeof condition === "string" ? value === condition : glob((condition as { $match: string }).$match).test(value));
  return items().filter((item) => {
    if (!canRead(item.repo) || (repos && !repos.includes(item.repo))) return false;
    for (const [key, condition] of Object.entries(criteria)) {
      if (key === "$or" || key === "repo") continue;
      if (key.startsWith("@")) {
        if (item.properties[key.slice(1)] !== condition) return false;
      } else if (key === "name" || key === "path") {
        if (!matches(item[key], condition)) return false;
      }
    }
    return true;
  });
}

// --- the server ---------------------------------------------------------------------------------

export interface FakeArtifactory {
  /** Artifactory base URL, ending in /artifactory. */
  url: string;
  /** Every request: method, path (below /artifactory or not) and the user it authenticated as. */
  requests: { method: string; path: string; user?: string | undefined }[];
  close: () => Promise<void>;
}

const goEscape = (path: string) => path.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

function userOf(req: IncomingMessage): string | null | undefined {
  const header = req.headers.authorization ?? "";
  const bearer = /^Bearer (.+)$/.exec(header)?.[1];
  const basic = /^Basic (.+)$/.exec(header)?.[1];
  const token = bearer ?? (basic ? Buffer.from(basic, "base64").toString().split(":").slice(1).join(":") : undefined);
  if (token === undefined) return undefined;
  return TOKENS[token] ?? null;
}

export function handler(options: { publicUrl: () => string; record: (entry: FakeArtifactory["requests"][number]) => void; inRelease?: (repo: string) => string | undefined }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const user = userOf(req);
    options.record({ method: req.method ?? "GET", path: url.pathname, user: user ?? undefined });
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (url.pathname === "/v1/environment/credentials") {
      if (req.headers.authorization !== `Bearer ${ENV_TOKEN}`) return send(401, { error: { code: "unauthorized", message: "invalid environment credential" } });
      return send(200, { forges: [], artifactory: { url: options.publicUrl(), username: "alice", token: "alice-token" } });
    }
    if (user === null) return send(401, { errors: [{ status: 401, message: "Bad credentials" }] });

    if (url.pathname === "/access/api/v1/tokens/me") {
      if (!user) return send(401, { errors: [{ message: "unauthorized" }] });
      return send(200, { token_id: "t1", subject: `jfrt@01fake/users/${user}`, expiry: 1893456000 });
    }
    if (!url.pathname.startsWith("/artifactory/")) return send(404, { errors: [{ message: "not found" }] });
    const path = url.pathname.slice("/artifactory".length);
    const repoInfo = (key: string) => REPOS.find((repo) => repo.key === key);
    const access = (key: string): number => {
      const repo = repoInfo(key);
      if (!repo) return 404;
      if (repo.private && !user) return 401;
      if (user && repo.deny?.includes(user)) return 403;
      return 200;
    };
    const canRead = (key: string) => access(key) === 200;
    const denied = (key: string) => {
      const status = access(key);
      return status === 200 ? false : (send(status, { errors: [{ status, message: status === 404 ? "repository not found" : "forbidden" }] }), true);
    };

    if (path === "/api/system/ping") {
      // Like real Artifactory: the ping only produces text/plain.
      const accept = req.headers.accept ?? "*/*";
      return /text\/plain|text\/\*|\*\/\*/.test(accept) ? send(200, "OK", "text/plain") : send(406, { errors: [{ status: 406, message: "Not Acceptable" }] });
    }
    if (path === "/api/repositories") {
      const type = url.searchParams.get("packageType");
      return send(200, REPOS.filter((repo) => !type || repo.packageType === type).map(({ key, type: kind, packageType }) => ({ key, type: kind, packageType: packageType.charAt(0).toUpperCase() + packageType.slice(1), url: `${options.publicUrl()}/${key}` })));
    }
    if (path === "/api/search/aql" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const results = aql(body, canRead).map((item) => ({ repo: item.repo, path: item.path, name: item.name, properties: Object.entries(item.properties).map(([key, value]) => ({ key, value })) }));
      return send(200, { results, range: { start_pos: 0, end_pos: results.length, total: results.length } });
    }
    let match = /^\/api\/pypi\/([^/]+)\/simple\/([^/]+)\/?$/.exec(path);
    if (match) {
      const [, repo, name] = match;
      if (denied(repo!)) return;
      const versions = Object.entries(PYPI[repo!] ?? {}).find(([pkg]) => normalize(pkg) === normalize(decodeURIComponent(name!)))?.[1];
      if (!versions) return send(404, "<html><body>Not Found</body></html>", "text/html");
      const pkg = Object.keys(PYPI[repo!]!).find((p) => normalize(p) === normalize(name!))!;
      const links = versions.map((v) => {
        const w = wheel(pkg, v);
        return `<a href="../../packages/${w.file}#sha256=${createHash("sha256").update(w.data).digest("hex")}">${w.file}</a><br/>`;
      });
      return send(200, `<!DOCTYPE html><html><body><h1>Links for ${pkg}</h1>${links.join("\n")}</body></html>`, "text/html");
    }
    match = /^\/api\/pypi\/([^/]+)\/packages\/(.+)$/.exec(path);
    if (match) {
      const [, repo, file] = match;
      if (denied(repo!)) return;
      for (const [pkg, versions] of Object.entries(PYPI[repo!] ?? {})) for (const v of versions) if (wheel(pkg, v).file === file) return send(200, wheel(pkg, v).data, "application/octet-stream");
      return send(404, "not found", "text/plain");
    }
    match = /^\/api\/npm\/([^/]+)\/(.+)$/.exec(path);
    if (match) {
      const [, repo, raw] = match;
      if (denied(repo!)) return;
      const name = decodeURIComponent(raw!);
      const versions = NPM[repo!]?.[name];
      if (!versions) return send(404, { error: "not_found" });
      return send(200, {
        name,
        "dist-tags": NPM_TAGS[name] ?? { latest: versions.at(-1) },
        versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${options.publicUrl()}/api/npm/${repo}/${name}/-/${name.split("/").at(-1)}-${v}.tgz`, shasum: "0".repeat(40) } }])),
      });
    }
    match = /^\/api\/docker\/([^/]+)\/v2\/(.+)\/tags\/list$/.exec(path);
    if (match) {
      const [, repo, image] = match;
      if (denied(repo!)) return;
      const tags = DOCKER[repo!]?.[image!];
      return tags ? send(200, { name: image, tags }) : send(404, { errors: [{ code: "NAME_UNKNOWN" }] });
    }
    match = /^\/api\/go\/([^/]+)\/(.+)\/@(v\/list|latest|v\/(.+)\.(info|mod))$/.exec(path);
    if (match) {
      const [, repo, escaped, what, version, ext] = match;
      if (denied(repo!)) return;
      const versions = Object.entries(GO[repo!] ?? {}).find(([module]) => goEscape(module) === escaped)?.[1];
      // Like proxy.golang.org and Artifactory: 404 (or 410) for what isn't there.
      if (!versions) return send(404, "not found", "text/plain");
      if (what === "v/list") return send(200, `${versions.join("\n")}\n`, "text/plain");
      if (what === "latest") return send(200, { Version: versions.at(-1), Time: "2024-01-01T00:00:00Z" });
      if (!versions.includes(version!)) return send(404, "not found", "text/plain");
      return ext === "info" ? send(200, { Version: version, Time: "2024-01-01T00:00:00Z" }) : send(200, `module ${Object.keys(GO[repo!]!).find((m) => goEscape(m) === escaped)}\n`, "text/plain");
    }
    match = /^\/([^/]+)\/(.+)\/([^/]+)\/maven-metadata\.xml$/.exec(path);
    if (match && repoInfo(match[1]!)?.packageType === "maven") {
      const [, repo, groupPath, artifact] = match;
      if (denied(repo!)) return;
      const versions = MAVEN[repo!]?.[`${groupPath!.replace(/\//g, ".")}:${artifact}`];
      if (!versions) return send(404, { errors: [{ status: 404, message: "File not found." }] });
      const release = versions.filter((v) => !v.endsWith("-SNAPSHOT")).at(-1);
      return send(
        200,
        `<?xml version="1.0" encoding="UTF-8"?>\n<metadata>\n  <groupId>${groupPath!.replace(/\//g, ".")}</groupId>\n  <artifactId>${artifact}</artifactId>\n  <versioning>\n    <latest>${versions.at(-1)}</latest>\n    <release>${release}</release>\n    <versions>\n${versions.map((v) => `      <version>${v}</version>`).join("\n")}\n    </versions>\n  </versioning>\n</metadata>\n`,
        "application/xml",
      );
    }
    // apt and dnf fetch repository metadata straight from the repository's path.
    match = /^\/([^/]+)\/(dists|repodata|pool)\/(.*)$/.exec(path);
    if (match) {
      const [, repo, kind, rest] = match;
      if (denied(repo!)) return;
      if (kind === "repodata" && repoInfo(repo!)?.packageType === "rpm") {
        const file = rpmRepodata()[rest!];
        return file ? send(200, file, rest!.endsWith(".xml") ? "application/xml" : "application/gzip") : send(404, "not found", "text/plain");
      }
      if (repoInfo(repo!)?.packageType !== "debian") return send(404, "not found", "text/plain");
      if (kind === "pool") {
        for (const [name, versions] of Object.entries(DEB[repo!] ?? {})) for (const v of versions) if (deb(name, v).path === `pool/${rest}`) return send(200, deb(name, v).data, "application/vnd.debian.binary-package");
        return send(404, "not found", "text/plain");
      }
      const suite = `${DEB_SUITE}/`;
      if (!rest!.startsWith(suite)) return send(404, "not found", "text/plain");
      const file = rest!.slice(suite.length);
      if (file === "Release") return send(200, debRelease(repo!), "text/plain");
      if (file === "InRelease") {
        const signed = options.inRelease?.(repo!);
        return signed ? send(200, signed, "text/plain") : send(404, "not found", "text/plain");
      }
      if (DEB_ARCHES.some((arch) => file === `main/binary-${arch}/Packages`)) return send(200, debPackages(repo!), "text/plain");
      return send(404, "not found", "text/plain");
    }
    send(404, { errors: [{ status: 404, message: `no route ${req.method} ${path}` }] });
  };
}

export async function fakeArtifactory(options: { tls?: { cert: string; key: string }; host?: string; inRelease?: (repo: string) => string | undefined } = {}): Promise<FakeArtifactory> {
  const requests: FakeArtifactory["requests"] = [];
  let base = "";
  const handle = handler({ publicUrl: () => base, record: (entry) => requests.push(entry), ...(options.inRelease ? { inRelease: options.inRelease } : {}) });
  const server: Server = options.tls ? createHttps(options.tls, (req, res) => void handle(req, res)) : createHttp((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `${options.tls ? "https" : "http"}://${options.host ?? "127.0.0.1"}:${(server.address() as AddressInfo).port}/artifactory`;
  return { url: base, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

// As a sidecar: https on 443 (Artifactory, with /certs) and http on 80 (the broker's credentials endpoint); logs each request.
// Signed Release files, when the test made them, are /certs/<repo>.InRelease.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = handler({
    publicUrl: () => process.env.FAKE_ARTIFACTORY_URL ?? "https://artifactory.test/artifactory",
    record: (entry) => process.stdout.write(`request ${entry.method} ${entry.path} ${entry.user ?? "-"}\n`),
    inRelease: (repo) => (existsSync(join("/certs", `${repo}.InRelease`)) ? readFileSync(join("/certs", `${repo}.InRelease`), "utf8") : undefined),
  });
  createHttps({ cert: readFileSync("/certs/server.pem"), key: readFileSync("/certs/server.key") }, (req, res) => void handle(req, res)).listen(443);
  createHttp((req, res) => void handle(req, res)).listen(80, () => process.stdout.write("fake artifactory ready\n"));
}
