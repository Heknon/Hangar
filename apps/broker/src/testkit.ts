import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Policy, type Environment, type ErrorBody, type Template, type Verb } from "@hangar/protocol";
import type { ProviderClient } from "@hangar/provider-kit";
import { BrokerConfig } from "./config.ts";
import type { RepoReader } from "./broker/repo.ts";
import type { AuditEntry } from "./broker/audit.ts";

export const TOKENS = { alice: "alice-token-0123456789", bob: "bob-token-0123456789ab", root: "root-token-0123456789a" };
export const GATEWAY_SECRET = "gateway-secret-0123456789";

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "hangar-broker-test-"));
}

export function testConfig(dataDir: string, extra: Record<string, unknown> = {}): BrokerConfig {
  return BrokerConfig.parse({
    instanceName: "test",
    publicUrl: "https://hangar.test",
    gatewayUrl: "wss://envs.test",
    listen: { host: "127.0.0.1", port: 0 },
    dataDir,
    auth: {
      kind: "token",
      tokens: {
        [TOKENS.alice]: { user: "alice" },
        [TOKENS.bob]: { user: "bob" },
        [TOKENS.root]: { user: "root", admin: true },
      },
    },
    providers: { local: { cli: ["unused"] } },
    gatewaySecret: GATEWAY_SECRET,
    ...extra,
  });
}

export const testPolicy = (limits = { running: 2, total: 3 }): Policy =>
  Policy.parse({
    apiVersion: "hangar/1",
    kind: "Policy",
    images: { allow: ["registry.internal/**"] },
    networkProfiles: { restricted: { egress: [], default: true }, open: { egress: ["**"] } },
    secrets: { "gitlab-token": { from: "user:gitlab" } },
    mcp: { allowHttp: ["https://mcp.internal/**"] },
    limits: { perUser: limits },
  });

export const testTemplates = (): Map<string, Template> =>
  new Map([
    ["default", { name: "default", spec: { image: "registry.internal/base:1", customizations: { hangar: { lifecycle: { idleTimeout: "1h" } } } } }],
    [
      "python",
      {
        name: "python",
        description: "Python 3.12",
        spec: { image: "registry.internal/python:3.12", postCreateCommand: "uv sync", customizations: { hangar: { secrets: ["gitlab-token"] } } },
      },
    ],
  ]);

/** A repo reader serving fixed files by URL. */
export function fakeRepoReader(files: Record<string, string>): RepoReader & { credentials: (string | undefined)[] } {
  const credentials: (string | undefined)[] = [];
  return {
    credentials,
    async read({ url }, credential) {
      credentials.push(credential);
      const text = files[url];
      return text === undefined ? undefined : { path: ".hangar/devcontainer.json", text };
    },
  };
}

/** Records every request a provider receives. */
export function spyClient(inner: ProviderClient): ProviderClient & { calls: { verb: Verb; request: unknown }[] } {
  const calls: { verb: Verb; request: unknown }[] = [];
  return {
    description: inner.description,
    calls,
    call(verb, request) {
      calls.push({ verb, request });
      return inner.call(verb, request);
    },
  };
}

export function readAudit(dataDir: string): AuditEntry[] {
  const path = join(dataDir, "audit.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditEntry);
}

export type ApiBody = Record<string, unknown> & { error?: ErrorBody };

export function api(baseUrl: string, token: string | undefined) {
  return async <T = ApiBody>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  };
}

/** Read server-sent events until `until` returns true for an event's data. */
export async function readEvents(url: string, token: string, until: (env: Environment) => boolean): Promise<Environment[]> {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok || !response.body) throw new Error(`events: HTTP ${response.status}`);
  const events: Environment[] = [];
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = block.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
      if (!data) continue;
      const event = JSON.parse(data) as Environment;
      events.push(event);
      if (until(event)) {
        await response.body.cancel().catch(() => undefined);
        return events;
      }
    }
  }
  return events;
}

/** A plain node:http request, so tests can set the Host header. */
export function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: options.method ?? "GET", headers: options.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
