import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { BootstrapReport, MaterializedReport } from "@hangar/protocol";
import { inProcessClient, waitForState } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { buildBundle } from "./build.ts";

const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping bundle Docker integration tests: `docker info` failed");

const packageRoot = join(import.meta.dirname, "..");
const prefix = `hangar-test-bundle-${process.pid}`;
const containers: string[] = [];

const docker = (args: string[], input?: string) =>
  execFileSync("docker", args, { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).toString().trim();

function runContainer(name: string): string {
  containers.push(name);
  docker([
    "run", "-d", "--name", name, "-p", "127.0.0.1::8080",
    "-v", `${join(packageRoot, "dist", "opt", "hangar")}:/opt/hangar:ro`,
    "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`,
    "--tmpfs", "/run/hangar",
    "--entrypoint", "/opt/hangar/bin/hangar-init",
    IMAGE,
  ]);
  return name;
}

const writeInputs = (name: string, inputs: unknown) =>
  docker(["exec", "-i", name, "sh", "-c", "umask 077; cat > /run/hangar/inputs.json"], JSON.stringify(inputs));

async function waitForReport(name: string, timeoutMs = 30_000): Promise<BootstrapReport> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = spawnSync("docker", ["exec", name, "cat", "/run/hangar/bootstrap.json"]);
    if (result.status === 0) {
      const report = JSON.parse(result.stdout.toString()) as BootstrapReport;
      if (report.state !== "running") return report;
    }
    if (Date.now() > deadline) throw new Error(`${name} did not finish bootstrapping:\n${docker(["logs", name])}`);
    await sleep(200);
  }
}

function echo(url: string, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => socket.send(message));
    socket.once("message", (data) => {
      socket.close();
      resolve(data.toString());
    });
    socket.once("error", reject);
  });
}

const inputs = {
  envId: "env-e2e",
  owner: "alice",
  runtimes: [{ name: "echo" }],
  secrets: { "llm-key": "sk-e2e-secret" },
  assertion: { issuer: "https://hangar.test", jwksUrl: "https://hangar.test/.well-known/jwks.json" },
  spec: {
    image: IMAGE,
    remoteUser: "dev",
    workspaceFolder: "/workspaces/demo",
    postCreateCommand: "echo created >> ~/created.txt",
    postStartCommand: "echo started >> ~/started.txt",
    remoteEnv: { LLM_KEY: "${secret:llm-key}" },
    customizations: {
      hangar: {
        agents: ["claude-code", "codex", "opencode"],
        secrets: ["llm-key"],
        mcp: {
          tools: { type: "stdio", command: "/opt/mcp/tools", env: { KEY: "${secret:llm-key}" } },
          docs: { type: "http", url: "https://mcp.example.com/mcp" },
        },
        skills: ["file:///opt/hangar-fixtures/skills/hello"],
      },
    },
  },
};

describe.skipIf(!dockerOk)("bundle in Docker", () => {
  beforeAll(async () => {
    await buildBundle();
  }, 120_000);
  afterAll(() => {
    for (const name of containers) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    for (const id of docker(["ps", "-aq", "--filter", `name=${prefix}-p-`]).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
    for (const v of docker(["volume", "ls", "-q", "--filter", `name=${prefix}-p-`]).split("\n").filter(Boolean)) spawnSync("docker", ["volume", "rm", "-f", v], { stdio: "ignore" });
  });

  it("bootstraps, serves the echo runtime, stops fast and skips postCreate on restart", async () => {
    const name = runContainer(`${prefix}-echo`);
    writeInputs(name, inputs);
    const report = await waitForReport(name);
    expect(report, JSON.stringify(report)).toMatchObject({ state: "ready", runtimes: [{ name: "echo", kind: "ws", port: 8080, healthy: true }] });

    const address = docker(["port", name, "8080/tcp"]).split("\n")[0]!;
    expect(await echo(`ws://${address}/`, "hello hangar")).toBe("hello hangar");
    const identity = (await (await fetch(`http://${address}/hangar-env`)).json()) as { env: Record<string, string> };
    expect(identity.env).toEqual({
      HANGAR_ENV_ID: "env-e2e",
      HANGAR_OWNER: "alice",
      HANGAR_ASSERTION_ISSUER: "https://hangar.test",
      HANGAR_ASSERTION_JWKS_URL: "https://hangar.test/.well-known/jwks.json",
    });

    const materialized = JSON.parse(docker(["exec", name, "cat", "/run/hangar/materialized.json"])) as MaterializedReport;
    expect(materialized.agents).toEqual(["claude-code", "codex", "opencode"]);
    expect(materialized.mcp.map((server) => server.name)).toEqual(["tools", "docs"]);
    expect(materialized.skills).toMatchObject([{ name: "hello", digest: expect.stringMatching(/^sha256:/) }]);
    expect(docker(["exec", name, "stat", "-c", "%a %U", "/home/dev/.claude.json", "/home/dev/.codex/config.toml"])).toBe("600 dev\n600 dev");
    expect(JSON.parse(docker(["exec", name, "cat", "/home/dev/.claude.json"])).mcpServers.tools.env.KEY).toBe("sk-e2e-secret");
    expect(docker(["exec", name, "stat", "-c", "%a %U", "/run/hangar/secrets/llm-key"])).toBe("400 dev");
    expect(docker(["exec", name, "cat", "/run/hangar/inputs.json"])).not.toContain("sk-e2e-secret");

    const started = Date.now();
    docker(["stop", name]);
    expect(Date.now() - started).toBeLessThan(5000);

    docker(["start", name]);
    writeInputs(name, inputs);
    expect(await waitForReport(name)).toMatchObject({ state: "ready" });
    expect(docker(["exec", name, "cat", "/home/dev/created.txt"])).toBe("created");
    expect(docker(["exec", name, "cat", "/home/dev/started.txt"])).toBe("started\nstarted");
    expect(await echo(`ws://${docker(["port", name, "8080/tcp"]).split("\n")[0]}/`, "again")).toBe("again");
  }, 90_000);

  it("fails clearly when the image has no git or a runtime is unknown", async () => {
    const noGit = runContainer(`${prefix}-nogit`);
    const unknown = runContainer(`${prefix}-unknown`);
    writeInputs(noGit, { ...inputs, spec: { ...inputs.spec, customizations: { hangar: { repo: { url: "https://github.com/octocat/Hello-World.git" } } } } });
    writeInputs(unknown, { ...inputs, runtimes: [{ name: "jupyter" }] });
    const [gitReport, unknownReport] = await Promise.all([waitForReport(noGit), waitForReport(unknown)]);
    expect(gitReport).toMatchObject({ state: "failed", step: "clone", message: expect.stringContaining("git is not installed") });
    expect(gitReport.log.at(-1)).toContain("git is not installed");
    expect(unknownReport).toMatchObject({ state: "failed", step: "inputs", message: expect.stringContaining("runtime jupyter is not in this bundle") });
  }, 60_000);

  it("records a busy runtime's activity in bootstrap.json and the docker provider's lastActiveAt, and reports a crashed runtime as degraded", async () => {
    const client = inProcessClient(dockerProvider({ bundleDir: join(packageRoot, "dist", "opt", "hangar"), namePrefix: `${prefix}-p` }, { log: () => {} }));
    const spec = { image: IMAGE, containerEnv: { HANGAR_ACTIVITY_POLL_MS: "300" }, customizations: { hangar: {} } };
    const { envId } = await client.call("create", { requestId: "activity", owner: "alice", spec, specHash: "h", runtimes: [{ name: "echo" }] });
    const name = `${prefix}-p-${envId}`;
    const ready = await waitForState(client, envId, ["ready"], { timeoutMs: 60_000 });
    expect(ready.phase).toBeUndefined();
    expect(docker(["exec", name, "stat", "-c", "%U", "/run/hangar/activity"])).toBe("root");
    const endpoint = (await client.call("connect", { envId })).endpoints[0]!;
    if (endpoint.kind !== "ws") throw new Error("expected a ws endpoint");

    await sleep(1100);
    await fetch(`${endpoint.url}/hangar-busy`);
    const busyAt = Date.now();
    let status = await client.call("status", { envId });
    for (const deadline = Date.now() + 10_000; Date.parse(status.lastActiveAt) < busyAt - 1000 && Date.now() < deadline; ) {
      await sleep(200);
      status = await client.call("status", { envId });
    }
    expect(Date.parse(status.lastActiveAt)).toBeGreaterThan(Date.parse(ready.lastActiveAt));
    const report = JSON.parse(docker(["exec", name, "cat", "/run/hangar/bootstrap.json"])) as BootstrapReport;
    expect(report.activeAt).toBe(status.lastActiveAt);
    expect(docker(["exec", name, "ls", "/run/hangar/activity"])).toBe("echo");

    await fetch(`${endpoint.url}/hangar-crash`);
    for (const deadline = Date.now() + 15_000; status.phase !== "degraded" && Date.now() < deadline; ) {
      await sleep(200);
      status = await client.call("status", { envId });
    }
    expect(status).toMatchObject({ state: "ready", phase: "degraded", message: "unhealthy runtime: echo (echo: crashing on request)", problem: { code: "runtime_crashed", phase: "runtime:echo" } });
    expect(status.diagnostics?.logs[0]?.lines.length).toBeGreaterThan(0);
    await client.call("delete", { envId });
  }, 120_000);
});
