import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { Duplex } from "node:stream";
import { homedir } from "node:os";
import { parse as parseYaml } from "yaml";
import { HangarError } from "@hangar/protocol";

export interface KubeAuth {
  server: string;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  token?: string;
  insecureSkipTlsVerify?: boolean;
  namespace?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface KubeClient {
  /** JSON request against the API (`raw`: the body as text, e.g. pod logs). Resolves to `undefined` on 404 when `allow404` is set. */
  request<T = KubeObject>(method: string, path: string, body?: unknown, options?: { allow404?: boolean; contentType?: string; raw?: boolean }): Promise<T>;
  exec(namespace: string, pod: string, container: string, command: string[], stdin?: string): Promise<ExecResult>;
}

export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    creationTimestamp?: string;
    resourceVersion?: string;
    deletionTimestamp?: string;
    ownerReferences?: unknown[];
  };
  spec?: Record<string, unknown>;
  status?: Record<string, unknown>;
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  items?: KubeObject[];
  [key: string]: unknown;
}

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

const fileOrData = (data: unknown, file: unknown, base: string, allowFiles = true): Buffer | undefined => {
  if (typeof data === "string") return Buffer.from(data, "base64");
  if (typeof file === "string") {
    if (!allowFiles) throw new HangarError("invalid_spec", `this kubeconfig may not reference local files (${file}); embed the *-data fields instead`);
    return readFileSync(file.startsWith("/") ? file : `${base}/${file}`);
  }
  return undefined;
};

/** Load credentials: an explicit kubeconfig, else the in-cluster service account, else ~/.kube/config. */
export function loadKubeAuth(options: { kubeconfig?: string; context?: string } = {}): KubeAuth {
  const inCluster = process.env.KUBERNETES_SERVICE_HOST && existsSync(`${SA_DIR}/token`);
  if (!options.kubeconfig && inCluster) {
    const host = process.env.KUBERNETES_SERVICE_HOST!;
    return {
      server: `https://${host.includes(":") ? `[${host}]` : host}:${process.env.KUBERNETES_SERVICE_PORT ?? "443"}`,
      ca: readFileSync(`${SA_DIR}/ca.crt`),
      // Re-read on every load: projected tokens rotate.
      token: readFileSync(`${SA_DIR}/token`, "utf8").trim(),
      namespace: readFileSync(`${SA_DIR}/namespace`, "utf8").trim(),
    };
  }
  const path = options.kubeconfig ?? process.env.KUBECONFIG?.split(":")[0] ?? `${homedir()}/.kube/config`;
  if (!existsSync(path)) throw new HangarError("backend_unavailable", `no kubeconfig at ${path} and not running in a cluster`);
  return parseKubeconfig(readFileSync(path, "utf8"), options.context, path.replace(/\/[^/]*$/, "") || ".");
}

type Named<T> = { name: string } & T;

/** `allowFiles: false` refuses file references (certificate paths, tokenFile), for kubeconfigs from untrusted users. */
export function parseKubeconfig(text: string, contextName?: string, base = ".", options: { allowFiles?: boolean } = {}): KubeAuth {
  const allowFiles = options.allowFiles ?? true;
  const config = parseYaml(text) as {
    "current-context"?: string;
    contexts?: Named<{ context: { cluster: string; user: string; namespace?: string } }>[];
    clusters?: Named<{ cluster: Record<string, unknown> }>[];
    users?: Named<{ user: Record<string, unknown> }>[];
  };
  const name = contextName ?? config["current-context"];
  const context = config.contexts?.find((c) => c.name === name)?.context;
  if (!context) throw new HangarError("backend_unavailable", `kubeconfig has no context ${name ?? "(none)"}`);
  const cluster = config.clusters?.find((c) => c.name === context.cluster)?.cluster;
  const user = config.users?.find((u) => u.name === context.user)?.user ?? {};
  if (!cluster || typeof cluster.server !== "string") throw new HangarError("backend_unavailable", `kubeconfig has no cluster ${context.cluster}`);
  if (user.exec || user["auth-provider"]) {
    throw new HangarError("backend_unavailable", "kubeconfig exec and auth-provider plugins are not supported; use a token or client certificate");
  }
  if (!allowFiles && typeof user.tokenFile === "string") throw new HangarError("invalid_spec", "this kubeconfig may not reference local files (tokenFile)");
  const tokenFile = typeof user.tokenFile === "string" ? readFileSync(user.tokenFile, "utf8").trim() : undefined;
  const auth: KubeAuth = { server: cluster.server.replace(/\/$/, "") };
  const ca = fileOrData(cluster["certificate-authority-data"], cluster["certificate-authority"], base, allowFiles);
  const cert = fileOrData(user["client-certificate-data"], user["client-certificate"], base, allowFiles);
  const key = fileOrData(user["client-key-data"], user["client-key"], base, allowFiles);
  const token = typeof user.token === "string" ? user.token : tokenFile;
  if (ca) auth.ca = ca;
  if (cert) auth.cert = cert;
  if (key) auth.key = key;
  if (token) auth.token = token;
  if (cluster["insecure-skip-tls-verify"] === true) auth.insecureSkipTlsVerify = true;
  if (context.namespace) auth.namespace = context.namespace;
  return auth;
}

/** Credentials given as values (e.g. entered in a web console). Never reads local files. */
export interface KubeAuthValues {
  server?: string | undefined;
  /** PEM bundle for the API server. */
  ca?: string | undefined;
  insecureSkipTlsVerify?: boolean | undefined;
  token?: string | undefined;
  /** PEM client certificate and key. */
  certificate?: string | undefined;
  key?: string | undefined;
  /** Kubeconfig text; it carries its own server. */
  kubeconfig?: string | undefined;
  context?: string | undefined;
}

export function kubeAuthFromValues(values: KubeAuthValues): KubeAuth {
  const base: KubeAuth = values.kubeconfig
    ? parseKubeconfig(values.kubeconfig, values.context, ".", { allowFiles: false })
    : { server: (values.server ?? "").replace(/\/$/, "") };
  if (!base.server) throw new HangarError("invalid_spec", "the API server URL is required", { path: "apiServer" });
  const auth: KubeAuth = { ...base };
  if (values.ca) auth.ca = Buffer.from(values.ca);
  if (values.insecureSkipTlsVerify) auth.insecureSkipTlsVerify = true;
  if (values.token) auth.token = values.token;
  if (values.certificate) auth.cert = Buffer.from(values.certificate);
  if (values.key) auth.key = Buffer.from(values.key);
  return auth;
}

function requestOptions(auth: KubeAuth, method: string, path: string, headers: Record<string, string>): { url: URL; options: RequestOptions } {
  const url = new URL(path, `${auth.server}/`);
  const options: RequestOptions = {
    method,
    headers: { accept: "application/json", ...headers, ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}) },
    rejectUnauthorized: !auth.insecureSkipTlsVerify,
  };
  if (auth.ca) options.ca = auth.ca;
  if (auth.cert) options.cert = auth.cert;
  if (auth.key) options.key = auth.key;
  return { url, options };
}

const send = (url: URL, options: RequestOptions) => (url.protocol === "https:" ? httpsRequest(url, options) : httpRequest(url, options));

function apiError(status: number, body: string, method: string, path: string): HangarError {
  let message = body.slice(0, 300);
  try {
    message = (JSON.parse(body) as { message?: string }).message ?? message;
  } catch {}
  const what = `${method} ${path}: ${message}`;
  if (status === 404) return new HangarError("not_found", what);
  if (status === 409) return new HangarError("conflict", what);
  if (status === 401) return new HangarError("unauthorized", `kubernetes rejected the provider's credentials: ${what}`, { retryable: false });
  if (status === 403) return new HangarError("forbidden", `kubernetes RBAC denied ${what}`);
  if (status === 422 || status === 400) return new HangarError("invalid_spec", `kubernetes rejected ${what}`);
  return new HangarError("backend_unavailable", `kubernetes ${status} on ${what}`);
}

export function kubeClient(auth: KubeAuth | (() => KubeAuth)): KubeClient {
  const current = typeof auth === "function" ? auth : () => auth;
  return {
    request(method, path, body, options = {}) {
      const a = current();
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = payload
        ? { "content-type": options.contentType ?? "application/json", "content-length": String(Buffer.byteLength(payload)) }
        : {};
      const { url, options: reqOptions } = requestOptions(a, method, path, headers);
      return new Promise((resolve, reject) => {
        const req = send(url, reqOptions);
        req.setTimeout(30_000, () => req.destroy(new Error("timed out")));
        req.on("error", (error) => reject(new HangarError("backend_unavailable", `kubernetes API ${a.server} unreachable: ${error.message}`)));
        req.on("response", (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => {
            const status = res.statusCode ?? 0;
            if (status === 404 && options.allow404) return resolve(undefined as never);
            if (status >= 300) return reject(apiError(status, text, method, path));
            if (options.raw) return resolve(text as never);
            try {
              resolve((text ? JSON.parse(text) : {}) as never);
            } catch {
              reject(new HangarError("backend_unavailable", `kubernetes returned non-JSON for ${method} ${path}`));
            }
          });
        });
        req.end(payload);
      });
    },
    exec(namespace, pod, container, command, stdin) {
      const query = new URLSearchParams({ container, stdout: "true", stderr: "true", ...(stdin === undefined ? {} : { stdin: "true" }) });
      for (const part of command) query.append("command", part);
      return execOverWebSocket(current(), `/api/v1/namespaces/${namespace}/pods/${pod}/exec?${query}`, stdin);
    },
  };
}

/** One masked client frame (RFC 6455 §5.3): opcode 2 (binary) or 8 (close). */
export function encodeFrame(payload: Buffer, opcode = 2): Buffer {
  const mask = randomBytes(4);
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x80 | opcode, 0x80 | length]) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (length >= 126 && length < 65536) {
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else if (length >= 65536) {
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i]! ^= mask[i % 4]!;
  return Buffer.concat([header, mask, masked]);
}

/** Parse complete frames from `buffer`; returns them and the unconsumed rest. Handles masked frames too (for tests). */
export function decodeFrames(buffer: Buffer): { frames: { opcode: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { opcode: number; payload: Buffer }[] = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const opcode = buffer[offset]! & 0x0f;
    const masked = (buffer[offset + 1]! & 0x80) !== 0;
    let length = buffer[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length < cursor + 2) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length < cursor + 8) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : undefined;
    if (masked) cursor += 4;
    if (buffer.length < cursor + length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (maskKey) for (let i = 0; i < payload.length; i++) payload[i]! ^= maskKey[i % 4]!;
    frames.push({ opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/**
 * The pod exec subresource over the `v4.channel.k8s.io` WebSocket protocol: every binary message is
 * one channel byte (0 stdin, 1 stdout, 2 stderr, 3 status) plus data. Stdin cannot be half-closed in
 * v4, so callers that send stdin must read a known number of bytes (e.g. `head -c N`).
 */
function execOverWebSocket(auth: KubeAuth, path: string, stdin: string | undefined): Promise<ExecResult> {
  const key = randomBytes(16).toString("base64");
  const { url, options } = requestOptions(auth, "GET", path, {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": key,
    "sec-websocket-protocol": "v4.channel.k8s.io",
    // A real API server answers an upgrade that only accepts application/json with 406 Not Acceptable.
    accept: "*/*",
  });
  return new Promise((resolve, reject) => {
    const req = send(url, options);
    const fail = (message: string) => reject(new HangarError("backend_unavailable", `exec ${path.split("?")[0]}: ${message}`));
    req.setTimeout(60_000, () => req.destroy(new Error("timed out")));
    req.on("error", (error) => fail(error.message));
    req.on("response", (res: IncomingMessage) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => reject(apiError(res.statusCode ?? 0, text, "exec", path.split("?")[0]!)));
    });
    req.on("upgrade", (res: IncomingMessage, socket: Duplex, head: Buffer) => {
      const expected = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      if (res.headers["sec-websocket-accept"] !== expected) {
        socket.destroy();
        return fail("bad Sec-WebSocket-Accept");
      }
      let buffer: Buffer = Buffer.alloc(0);
      const out = { stdout: "", stderr: "", status: "" };
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        socket.destroy();
        let exitCode = 0;
        if (out.status) {
          const status = JSON.parse(out.status) as { status?: string; message?: string; details?: { causes?: { reason?: string; message?: string }[] } };
          if (status.status !== "Success") {
            const code = status.details?.causes?.find((c) => c.reason === "ExitCode")?.message;
            if (code === undefined) return fail(status.message ?? out.status);
            exitCode = Number(code);
          }
        }
        resolve({ stdout: out.stdout, stderr: out.stderr, exitCode });
      };
      const consume = (chunk: Buffer) => {
        const { frames, rest } = decodeFrames(Buffer.concat([buffer, chunk]));
        buffer = rest;
        for (const frame of frames) {
          if (frame.opcode === 8) return finish();
          if (frame.opcode !== 2 && frame.opcode !== 1) continue;
          const channel = frame.payload[0];
          const data = frame.payload.subarray(1).toString("utf8");
          if (channel === 1) out.stdout += data;
          else if (channel === 2) out.stderr += data;
          else if (channel === 3) out.status += data;
        }
      };
      socket.on("data", consume);
      socket.on("end", finish);
      socket.on("close", finish);
      socket.on("error", (error) => !done && fail(error.message));
      if (head.length) consume(head);
      if (stdin !== undefined) socket.write(encodeFrame(Buffer.concat([Buffer.from([0]), Buffer.from(stdin)])));
    });
    req.end();
  });
}
