import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import type { Environment } from "@hangar/protocol";
import type { Ctx } from "./io.ts";
import { fullTree } from "./commands/full.ts";
import { run } from "./main.ts";
import type { Tree } from "./registry.ts";

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(prefix = "hangar-test-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export interface Captured {
  code: number;
  out: string;
  err: string;
}

export interface CliOptions {
  env?: Record<string, string | undefined>;
  stdin?: string;
  cwd?: string;
  /** stderr is a terminal (progress rewrites in place). */
  tty?: boolean;
  /** A person at a terminal (stdin and stderr), answering the questions asked with these, in order. */
  answers?: string[];
  tree?: Tree;
}

/** Run the CLI in-process with captured output. */
export async function cli(argv: string[], options: CliOptions = {}): Promise<Captured> {
  let out = "";
  let err = "";
  const answers = [...(options.answers ?? [])];
  const ctx: Ctx = {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, HANGAR_CONFIG: join(tempDir(), "config.json"), ...options.env },
    cwd: options.cwd ?? process.cwd(),
    out: (s) => void (out += s),
    err: (s) => void (err += s),
    isTTY: options.tty ?? options.answers !== undefined,
    stdinIsTTY: options.answers !== undefined,
    readStdin: async () => options.stdin ?? "",
    promptSecret: async () => {
      throw new Error("no terminal in tests");
    },
    prompt: async (question) => {
      err += question;
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`the test gave no answer to: ${question}`);
      err += `${answer}\n`;
      return answer;
    },
  };
  const code = await run(options.tree ?? fullTree, argv, ctx);
  return { code, out, err };
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export type Handler = (req: RecordedRequest, res: ServerResponse) => unknown;

export async function serve(handler: Handler): Promise<{ url: string; requests: RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url ?? "/", "http://x");
    let body: unknown = text;
    if ((req.headers["content-type"] ?? "").includes("json") && text) body = JSON.parse(text);
    else if ((req.headers["content-type"] ?? "").includes("x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(text));
    const recorded = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body };
    requests.push(recorded);
    try {
      await handler(recorded, res);
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const sendJson = (res: ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

export const sendError = (res: ServerResponse, status: number, code: string, message: string, path?: string) =>
  sendJson(res, status, { error: { code, message, retryable: false, ...(path ? { path } : {}) } });

export function environment(envId: string, overrides: Partial<Environment> = {}): Environment {
  const at = new Date().toISOString();
  return { envId, name: envId, owner: "alice", state: "pending", createdAt: at, lastActiveAt: at, specHash: "sha256:abc", labels: {}, runtimes: [], provider: "docker", pauseLevels: [], ...overrides };
}
