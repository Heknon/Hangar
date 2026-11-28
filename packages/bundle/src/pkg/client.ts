import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import type { PkgCredentials } from "./config.ts";

export interface HttpResult {
  status: number;
  body: string;
}

export interface ClientOptions {
  url: string;
  credentials?: PkgCredentials | undefined;
  /** Extra PEM roots for Artifactory's TLS. */
  ca?: string | undefined;
  timeoutMs?: number;
}

/** A small Artifactory REST client over node:http(s), so a corporate CA works without restarting node. */
export function artifactoryClient(options: ClientOptions) {
  const base = options.url.replace(/\/+$/, "");
  const ca = options.ca ? [...rootCertificates, options.ca] : undefined;
  const call = (method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<HttpResult> =>
    new Promise((resolve, reject) => {
      const target = new URL(`${base}${path}`);
      const auth: Record<string, string> = options.credentials ? { authorization: `Bearer ${options.credentials.token}` } : {};
      const send = target.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(target, { method, headers: { accept: "application/json", ...auth, ...headers }, timeout: options.timeoutMs ?? 20_000, ...(ca ? { ca } : {}) }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("timeout", () => req.destroy(new Error(`timed out after ${options.timeoutMs ?? 20_000} ms`)));
      req.on("error", (error) => reject(new Error(`cannot reach Artifactory at ${base}: ${error.message}`)));
      req.end(body);
    });
  return {
    base,
    host: new URL(base).host,
    authenticated: !!options.credentials,
    get: (path: string, accept?: string) => call("GET", path, undefined, accept ? { accept } : {}),
    aql: (query: string) => call("POST", "/api/search/aql", query, { "content-type": "text/plain" }),
  };
}
export type ArtifactoryClient = ReturnType<typeof artifactoryClient>;

export function json<T>(result: HttpResult): T | undefined {
  try {
    return JSON.parse(result.body) as T;
  } catch {
    return undefined;
  }
}
