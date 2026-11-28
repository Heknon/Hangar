import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { decodeFrames, type KubeObject } from "./kube.ts";

export interface ExecCall {
  namespace: string;
  pod: string;
  container: string;
  command: string[];
  stdin: string;
}
/** Answers a request before the generic CRUD does (e.g. access reviews); undefined falls through. */
export type FakeRoute = (request: { method: string; path: string; body: KubeObject | undefined }) => { status: number; body: unknown } | undefined;
export type ExecHandler = (call: ExecCall) => { stdout?: string; stderr?: string; exitCode?: number };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** RFC 7386 JSON merge patch. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const out: Record<string, unknown> = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

function matches(labels: Record<string, string> = {}, selector: string | null): boolean {
  if (!selector) return true;
  return selector.split(",").every((term) => {
    const [key, value] = term.split("=");
    return value === undefined ? key! in labels : labels[key!] === value;
  });
}

/** The discovery documents a real API server serves, for the kinds the tests use. */
const DISCOVERY: Record<string, { name: string; kind: string; namespaced: boolean }[]> = {
  "/api/v1": [
    { name: "pods", kind: "Pod", namespaced: true },
    { name: "services", kind: "Service", namespaced: true },
    { name: "configmaps", kind: "ConfigMap", namespaced: true },
    { name: "secrets", kind: "Secret", namespaced: true },
    { name: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true },
    { name: "namespaces", kind: "Namespace", namespaced: false },
    { name: "persistentvolumes", kind: "PersistentVolume", namespaced: false },
  ],
  "/apis/apps/v1": [
    { name: "deployments", kind: "Deployment", namespaced: true },
    { name: "statefulsets", kind: "StatefulSet", namespaced: true },
  ],
  "/apis/batch/v1": [{ name: "jobs", kind: "Job", namespaced: true }],
};

/** A tiny in-memory kube-apiserver: CRUD by path, merge patch, label selectors and WebSocket exec. */
export class FakeKubeApi {
  readonly objects = new Map<string, KubeObject>();
  readonly requests: string[] = [];
  onRequest: () => void = () => {};
  exec: ExecHandler = () => ({ exitCode: 0 });
  routes: FakeRoute[] = [];
  token = "test-token";
  /** Pod logs by `<pod>/<container>`, with ` (previous)` for the prior instance. */
  logs = new Map<string, string>();
  private server: Server | undefined;
  private version = 0;

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(({ status, body }) => {
        const text = typeof body === "string";
        res.writeHead(status, { "content-type": text ? "text/plain" : "application/json" });
        res.end(text ? body : JSON.stringify(body));
      });
    });
    this.server.on("upgrade", (req, socket) => this.upgrade(req, socket));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server?.close();
  }

  collectionOf(path: string): string {
    return path.slice(0, path.lastIndexOf("/"));
  }

  list(collection: string): KubeObject[] {
    return [...this.objects].filter(([path]) => this.collectionOf(path) === collection).map(([, o]) => o);
  }

  /** Stores the object with a fresh resourceVersion, as the API server does on every write. */
  put(path: string, object: KubeObject): KubeObject {
    const stored = { ...object, metadata: { ...object.metadata, resourceVersion: String(++this.version) } };
    this.objects.set(path, stored);
    return stored;
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    if (req.headers.authorization !== `Bearer ${this.token}`) return { status: 401, body: { message: "Unauthorized" } };
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;
    this.requests.push(`${req.method} ${path}`);
    this.onRequest();
    const raw = await text(req);
    const body = raw ? (JSON.parse(raw) as KubeObject) : undefined;
    const discovered = DISCOVERY[path];
    if (req.method === "GET" && discovered) return { status: 200, body: { resources: discovered } };
    for (const route of this.routes) {
      const answer = route({ method: req.method ?? "GET", path, body });
      if (answer) return answer;
    }
    const existing = this.objects.get(path);
    const notFound = { status: 404, body: { kind: "Status", message: `${path} not found` } };
    switch (req.method) {
      case "GET": {
        const log = /\/pods\/([^/]+)\/log$/.exec(path);
        if (log) {
          const key = `${log[1]}/${url.searchParams.get("container")}${url.searchParams.get("previous") === "true" ? " (previous)" : ""}`;
          const text = this.logs.get(key);
          if (text === undefined) return { status: 400, body: { message: `container ${key} is waiting to start` } };
          const tail = Number(url.searchParams.get("tailLines") ?? "0");
          return { status: 200, body: tail ? text.split("\n").slice(-tail - 1).join("\n") : text };
        }
        if (existing) return { status: 200, body: existing };
        const field = /^involvedObject\.name=(.+)$/.exec(url.searchParams.get("fieldSelector") ?? "")?.[1];
        const items = this.list(path)
          .filter((o) => matches(o.metadata.labels, url.searchParams.get("labelSelector")))
          .filter((o) => !field || (o.involvedObject as { name?: string } | undefined)?.name === field);
        if (items.length || /\/(secrets|pods|services|events|persistentvolumeclaims|networkpolicies|configmaps|deployments)$/.test(path)) return { status: 200, body: { items } };
        return notFound;
      }
      case "POST": {
        const item = `${path}/${body!.metadata.name}`;
        if (this.objects.has(item)) return { status: 409, body: { message: `${item} already exists` } };
        const created = { ...body!, metadata: { ...body!.metadata, uid: randomUUID(), creationTimestamp: new Date().toISOString() } };
        return { status: 201, body: this.put(item, created) };
      }
      case "PUT":
        if (!existing) return notFound;
        return { status: 200, body: this.put(path, { ...body!, metadata: { ...body!.metadata, uid: existing.metadata.uid!, creationTimestamp: existing.metadata.creationTimestamp! } }) };
      case "PATCH": {
        // Server-side apply creates what is not there yet (and, unlike a merge patch, replaces our fields).
        if (req.headers["content-type"] === "application/apply-patch+yaml") {
          const applied = { ...body!, metadata: { ...body!.metadata, uid: existing?.metadata.uid ?? randomUUID(), creationTimestamp: existing?.metadata.creationTimestamp ?? new Date().toISOString() } };
          return { status: existing ? 200 : 201, body: this.put(path, { ...applied, ...(existing?.status ? { status: existing.status } : {}) } as KubeObject) };
        }
        if (!existing) return notFound;
        // A resourceVersion in the patch is a precondition: someone else wrote first.
        const expected = body?.metadata?.resourceVersion;
        if (expected !== undefined && expected !== existing.metadata.resourceVersion) return { status: 409, body: { message: `${path}: the object has been modified` } };
        if (body?.metadata) delete body.metadata.resourceVersion;
        return { status: 200, body: this.put(path, mergePatch(existing, body) as KubeObject) };
      }
      case "DELETE":
        if (!existing) return notFound;
        this.objects.delete(path);
        return { status: 200, body: { kind: "Status", status: "Success" } };
      default:
        return { status: 405, body: {} };
    }
  }

  private upgrade(req: IncomingMessage, socket: Duplex): void {
    const url = new URL(req.url ?? "/", "http://fake");
    const match = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/exec$/.exec(url.pathname);
    // Like a real API server: an upgrade that only accepts JSON is not acceptable.
    if (req.headers.accept === "application/json") {
      socket.end("HTTP/1.1 406 Not Acceptable\r\ncontent-type: text/plain\r\n\r\n406: Not Acceptable");
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.token}` || !match || !this.objects.has(`/api/v1/namespaces/${match[1]}/pods/${match[2]}`)) {
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\n\r\n{\"message\":\"pod not found\"}");
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: v4.channel.k8s.io\r\n\r\n`);
    const call: ExecCall = { namespace: match[1]!, pod: match[2]!, container: url.searchParams.get("container") ?? "", command: url.searchParams.getAll("command"), stdin: "" };
    const wantsStdin = url.searchParams.get("stdin") === "true";
    const frame = (channel: number, data: string) => {
      const payload = Buffer.concat([Buffer.from([channel]), Buffer.from(data)]);
      const header = payload.length < 126 ? Buffer.from([0x82, payload.length]) : Buffer.from([0x82, 126, payload.length >> 8, payload.length & 0xff]);
      return Buffer.concat([header, payload]);
    };
    const run = () => {
      this.requests.push(`EXEC ${call.pod} ${call.command.at(-1)}`);
      const result = this.exec(call);
      if (result.stdout) socket.write(frame(1, result.stdout));
      if (result.stderr) socket.write(frame(2, result.stderr));
      const status = result.exitCode
        ? { status: "Failure", reason: "NonZeroExitCode", details: { causes: [{ reason: "ExitCode", message: String(result.exitCode) }] } }
        : { status: "Success" };
      socket.write(frame(3, JSON.stringify(status)));
      socket.end(Buffer.from([0x88, 0]));
    };
    if (!wantsStdin) return run();
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = decodeFrames(Buffer.concat([buffer, chunk]));
      buffer = rest;
      for (const f of frames) if (f.payload[0] === 0) call.stdin += f.payload.subarray(1).toString("utf8");
      if (frames.length) run();
    });
  }
}
