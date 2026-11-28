// An Artifactory-shaped server for hangar-pkg's tests: repository list, PyPI simple indexes with real
// wheels, npm metadata, docker tags, AQL, apt/rpm metadata paths, token checks, and the broker's
// credentials endpoint. Node builtins only, so the Docker test runs it as a sidecar with the bundle's node.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";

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
  "npm-internal": { "@acme/utils": ["2.0.0", "2.1.0"] },
};
export const DOCKER: Record<string, Record<string, string[]>> = {
  "docker-official": { "library/python": ["3.11", "3.12"], "acme/builder": ["1.0"] },
  "docker-team": { "acme/builder": ["1.0", "1.1"] },
};
export const DEB: Record<string, Record<string, string[]>> = { "debian-bookworm": { jq: ["1.6-2.1"] }, "debian-team": { ripgrep: ["13.0.0-4"] } };
export const RPM: Record<string, Record<string, [string, string][]>> = { "rhel9-baseos": { jq: [["1.6", "17.el9"]] }, "rocky9-extra": { ripgrep: [["13.0.0", "3.el9"]] } };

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
  for (const [repo, pkgs] of Object.entries(DEB)) for (const [name, versions] of Object.entries(pkgs)) for (const v of versions) out.push({ repo, path: `pool/main/${name[0]}/${name}`, name: `${name}_${v}_amd64.deb`, properties: { "deb.name": name, "deb.version": v } });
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

const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

function userOf(req: IncomingMessage): string | null | undefined {
  const header = req.headers.authorization ?? "";
  const bearer = /^Bearer (.+)$/.exec(header)?.[1];
  const basic = /^Basic (.+)$/.exec(header)?.[1];
  const token = bearer ?? (basic ? Buffer.from(basic, "base64").toString().split(":").slice(1).join(":") : undefined);
  if (token === undefined) return undefined;
  return TOKENS[token] ?? null;
}

export function handler(options: { publicUrl: () => string; record: (entry: FakeArtifactory["requests"][number]) => void }) {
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
        "dist-tags": { latest: versions.at(-1) },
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
    // apt and dnf fetch repository metadata straight from the repository's path.
    match = /^\/([^/]+)\/(dists|repodata)\//.exec(path);
    if (match) {
      if (denied(match[1]!)) return;
      return send(404, "not found", "text/plain");
    }
    send(404, { errors: [{ status: 404, message: `no route ${req.method} ${path}` }] });
  };
}

export async function fakeArtifactory(options: { tls?: { cert: string; key: string }; host?: string } = {}): Promise<FakeArtifactory> {
  const requests: FakeArtifactory["requests"] = [];
  let base = "";
  const handle = handler({ publicUrl: () => base, record: (entry) => requests.push(entry) });
  const server: Server = options.tls ? createHttps(options.tls, (req, res) => void handle(req, res)) : createHttp((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `${options.tls ? "https" : "http"}://${options.host ?? "127.0.0.1"}:${(server.address() as AddressInfo).port}/artifactory`;
  return { url: base, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

// As a sidecar: https on 443 (Artifactory, with /certs) and http on 80 (the broker's credentials endpoint); logs each request.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = handler({
    publicUrl: () => process.env.FAKE_ARTIFACTORY_URL ?? "https://artifactory.test/artifactory",
    record: (entry) => process.stdout.write(`request ${entry.method} ${entry.path} ${entry.user ?? "-"}\n`),
  });
  createHttps({ cert: readFileSync("/certs/server.pem"), key: readFileSync("/certs/server.key") }, (req, res) => void handle(req, res)).listen(443);
  createHttp((req, res) => void handle(req, res)).listen(80, () => process.stdout.write("fake artifactory ready\n"));
}
