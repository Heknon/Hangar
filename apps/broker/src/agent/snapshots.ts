import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { AgentSnapshotBegun, AgentSnapshotRestoring, AgentStoreRequest, IsletError, type AgentSnapshotStore, type ErrorBody } from "@islet/protocol";
import { addSecrets, redactSecrets, type Logger } from "@islet/telemetry";
import { filesystemStore, s3Store, storeLocation, type SnapshotStore } from "../broker/snapshot-store.ts";
import type { AgentSnapshotsConfig, AgentSnapshotStoreConfig } from "./config.ts";

/** The store agent.yaml names, and what the control plane is told about it (its name, kind and location). */
export function agentSnapshotStore(config: AgentSnapshotStoreConfig, env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): { store: SnapshotStore; info: AgentSnapshotStore } {
  if ("filesystem" in config) {
    const dir = resolve(config.filesystem.dir);
    return { store: filesystemStore(dir), info: { name: config.name, kind: "filesystem", location: storeLocation({ kind: "filesystem", id: storeIdOf(dir) }) } };
  }
  const s3 = config.s3;
  const credential = (name: string) => {
    const value = env[name];
    if (!value) throw new IsletError("backend_unavailable", `the agent's snapshot store needs ${name} in its environment`);
    return value;
  };
  const store = s3Store({
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: s3.bucket,
    prefix: s3.prefix,
    forcePathStyle: s3.forcePathStyle,
    credentials: () => ({ accessKeyId: credential(s3.accessKeyIdEnv), secretAccessKey: credential(s3.secretAccessKeyEnv), sessionToken: env[s3.sessionTokenEnv] }),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { store, info: { name: config.name, kind: "s3", location: storeLocation({ kind: "s3", endpoint: s3.endpoint, bucket: s3.bucket, prefix: s3.prefix }) } };
}

/** The file in a store's directory that names it. */
export const STORE_ID_FILE = ".islet-store-id";

/**
 * The random id a directory store holds, written on first use: two agents are at one place only when they read the
 * same id, so only when they share the directory itself (one host, or a mount both have). A host name and a path
 * would not do: cloned machines share both and are still two places.
 */
export function storeIdOf(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, STORE_ID_FILE);
  if (!existsSync(file)) {
    // Written whole and then linked into place, so an agent starting at the same moment reads one id or the other
    // whole, never half of one; the link fails for whoever comes second, who reads the first's.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, `${randomBytes(16).toString("hex")}\n`, { mode: 0o600 });
    try {
      linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  const id = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{32}$/.test(id)) throw new IsletError("invalid_spec", `${file} does not hold a store id (32 hex digits); remove it and the agent writes a new one, unless another agent shares this directory`);
  return id;
}

/** Calls on the store the control plane queues (`snapshots.delete`, `snapshots.copy`): it never reads the archives. */
export async function runStoreCall(store: SnapshotStore, verb: string, raw: Record<string, unknown>): Promise<Record<string, never>> {
  const request = AgentStoreRequest.parse(raw);
  if (verb === "snapshots.delete") {
    if (!request.key) throw new IsletError("invalid_spec", "snapshots.delete needs a key");
    await store.delete(request.key);
    return {};
  }
  if (verb === "snapshots.copy") {
    if (!request.from || !request.to) throw new IsletError("invalid_spec", "snapshots.copy needs from and to");
    const body = await store.get(request.from);
    if (!body) throw new IsletError("not_found", "the archive to copy is gone from the agent's store");
    await store.put(request.to, body);
    return {};
  }
  throw new IsletError("invalid_spec", `${verb} is not a store call`);
}

export interface SnapshotServerOptions {
  config: AgentSnapshotsConfig;
  store: SnapshotStore;
  controlPlane: string;
  /** A POST to the control plane with the agent's credential (agent.ts). */
  post: <T>(path: string, body: unknown, timeoutMs?: number) => Promise<T>;
  logger: Logger;
  fetch?: typeof fetch;
}

const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];

/** What the environment is answered for an error: as the control plane would, a refused credential 401. */
function sendError(res: ServerResponse, error: unknown): void {
  const wrapped = IsletError.wrap(error);
  const status = wrapped.code === "forbidden" && wrapped.path === "token" ? 401 : wrapped.code === "not_found" ? 410 : wrapped.httpStatus;
  const body: { error: ErrorBody } = { error: { ...wrapped.toBody(), message: redactSecrets(wrapped.message) } };
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The body, up to `max` bytes (413 past it), and its sha256. */
async function readArchive(req: IncomingMessage, max: number): Promise<{ body: Buffer; digest: string }> {
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new IsletError("quota_exceeded", `the snapshot is larger than ${max} bytes (the control plane's policy snapshots.maxSize)`);
    hash.update(chunk);
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks), digest: `sha256:${hash.digest("hex")}` };
}

/**
 * The agent's snapshot endpoint (docs/agent.md, "Snapshots"): what an environment on one of its providers puts its
 * light snapshot to and restores from, at `islet.snapshotUrl`, with its own credential. The archive goes to the
 * agent's store; the control plane is asked, with the environment's credential and the agent's, what to do, and
 * records the snapshot's id, size and digest. A restore the agent's store does not hold, which the control plane
 * reads (custody broker), the agent fetches from it.
 */
export async function startSnapshotServer(options: SnapshotServerOptions): Promise<{ server: Server; url: string; close(): Promise<void> }> {
  const { store, post, logger } = options;
  const doFetch = options.fetch ?? fetch;

  const put = async (req: IncomingMessage, res: ServerResponse, token: string, reason: string) => {
    const length = Number(req.headers["content-length"]);
    const begun = AgentSnapshotBegun.parse(await post("/v1/agent/snapshots:begin", { token, reason, ...(Number.isFinite(length) && length >= 0 ? { size: length } : {}) }));
    const { body, digest } = await readArchive(req, begun.maxBytes);
    if (!body.length) throw new IsletError("invalid_spec", "the snapshot is empty");
    await store.put(begun.key, body);
    try {
      const recorded = await post("/v1/agent/snapshots", { token, snapshotId: begun.snapshotId, reason, size: body.length, digest });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(recorded));
    } catch (error) {
      // Not recorded: the archive goes too, rather than sit in the store with no row.
      await store.delete(begun.key).catch((cleanup: unknown) => logger.warn("A snapshot's archive could not be deleted after its record failed", { error: cleanup }));
      throw error;
    }
  };

  const get = async (res: ServerResponse, token: string) => {
    const restoring = AgentSnapshotRestoring.parse(await post("/v1/agent/snapshots:restore", { token }));
    if ("none" in restoring) return void (res.writeHead(204, { "cache-control": "no-store" }), res.end());
    if ("controlPlane" in restoring) {
      // Kept where the control plane reads it (its own store, a bucket): passed through as it answers.
      const upstream = await doFetch(`${options.controlPlane}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) });
      const length = upstream.headers.get("content-length");
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-store", ...(length ? { "content-length": length } : {}) });
      if (!upstream.body) return void res.end();
      return void Readable.fromWeb(upstream.body as never).pipe(res);
    }
    const body = await store.get(restoring.key);
    if (!body) throw new IsletError("not_found", `snapshot ${restoring.snapshotId} is gone from this agent's store`);
    const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    if (restoring.digest && restoring.digest !== digest) throw new IsletError("not_found", `snapshot ${restoring.snapshotId} in this agent's store is not what was stored (its digest differs)`);
    res.writeHead(200, { "content-type": "application/gzip", "content-length": String(body.length), "cache-control": "no-store" });
    // The last byte waits until the restore is recorded: the environment has its archive at that byte, and an
    // upload it makes right after must find the restore recorded (as the control plane does it).
    if (body.length > 1) res.write(body.subarray(0, body.length - 1));
    await post("/v1/agent/snapshots:restored", { token, snapshotId: restoring.snapshotId }).catch((error: unknown) => logger.warn("The agent could not record a restore", { error }));
    res.end(body.subarray(body.length - 1));
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://agent");
    const token = bearer(req);
    if (url.pathname !== "/v1/environment/snapshot" || (req.method !== "PUT" && req.method !== "GET")) {
      res.writeHead(404, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: { code: "not_found", message: `no route ${req.method} ${url.pathname}`, retryable: false } }));
    }
    if (!token) return sendError(res, new IsletError("forbidden", "an environment credential is required", { path: "token" }));
    addSecrets([token]);
    const work = req.method === "PUT" ? put(req, res, token, url.searchParams.get("reason") ?? "manual") : get(res, token);
    work.catch((error: unknown) => {
      if (!(error instanceof IsletError) || error.code === "internal") logger.warn("A snapshot request to the agent failed", { error });
      req.resume();
      sendError(res, error);
    });
  });
  const { host, port } = options.config.listen;
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => done());
  });
  const bound = (server.address() as { port: number }).port;
  const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  return {
    server,
    url: (options.config.url ?? `http://${reachable}:${bound}`).replace(/\/$/, ""),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
