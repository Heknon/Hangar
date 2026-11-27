import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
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
const networks: string[] = [];

const docker = (args: string[], input?: string) =>
  execFileSync("docker", args, { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).toString().trim();

function runContainer(name: string, extra: string[] = [], image = IMAGE): string {
  containers.push(name);
  docker([
    "run", "-d", "--name", name, "-p", "127.0.0.1::8080",
    "-v", `${join(packageRoot, "dist", "opt", "hangar")}:/opt/hangar:ro`,
    "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`,
    "--tmpfs", "/run/hangar",
    ...extra,
    "--entrypoint", "/opt/hangar/bin/hangar-init",
    image,
  ]);
  return name;
}

/** A CA and a server certificate for the fake forge's hosts. */
function certificates(): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-test-certs-"));
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=hangar test CA", "-keyout", "ca.key", "-out", "ca.pem");
  ssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=forge", "-keyout", "server.key", "-out", "server.csr");
  execFileSync("sh", ["-c", "printf 'subjectAltName=DNS:github.test,DNS:gitlab.test\\nbasicConstraints=CA:FALSE\\n' > ext.cnf"], { cwd: dir });
  ssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext.cnf", "-out", "server.pem");
  execFileSync("chmod", ["-R", "a+rX", dir]);
  return dir;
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
    await buildBundle({ forgeClis: true });
  }, 300_000);
  afterAll(() => {
    for (const name of containers) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    for (const name of networks) spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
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

  it("clones and pushes with the forge credential agent's helper, and the bundled gh and glab are signed in", async () => {
    const SCM = "mirror.gcr.io/library/buildpack-deps:bookworm-scm";
    const network = `${prefix}-forge`;
    networks.push(network);
    docker(["network", "create", network]);
    const certs = certificates();
    const forge = `${prefix}-forge-server`;
    containers.push(forge);
    docker([
      "run", "-d", "--name", forge, "--network", network,
      "--network-alias", "github.test", "--network-alias", "gitlab.test", "--network-alias", "hangar.test",
      "-v", `${join(packageRoot, "dist", "opt", "hangar")}:/opt/hangar:ro`,
      "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`,
      "-v", `${certs}:/certs:ro`,
      "--entrypoint", "/opt/hangar/bin/node", SCM, "/opt/hangar-fixtures/forge/fake-forge.ts",
    ]);
    for (let i = 0; !docker(["logs", forge]).includes("fake forge ready"); i++) {
      if (i > 100) throw new Error(`the fake forge did not start:\n${docker(["logs", forge])}`);
      await sleep(100);
    }

    const name = runContainer(`${prefix}-forge-env`, ["--network", network, "-v", `${certs}:/certs:ro`, "-e", "SSL_CERT_FILE=/certs/ca.pem", "-e", "GIT_SSL_CAINFO=/certs/ca.pem"], SCM);
    writeInputs(name, {
      envId: "env-forge",
      owner: "alice",
      runtimes: [{ name: "echo" }],
      hangar: { url: "http://hangar.test", token: "hgv_forge_test" },
      spec: { image: SCM, remoteUser: "dev", workspaceFolder: "/workspaces/demo", customizations: { hangar: { repo: { url: "https://gitlab.test/demo.git" } } } },
    });
    const report = await waitForReport(name, 60_000);
    expect(report, JSON.stringify(report)).toMatchObject({ state: "ready", forge: { hosts: ["github.test", "gitlab.test"], lastRefreshAt: expect.any(String) } });
    expect(report.forge?.error).toBeUndefined();
    expect(docker(["exec", name, "cat", "/run/hangar/logs/clone.log"])).toContain("cloning with the forge credential for gitlab.test");

    const asDev = (script: string) => spawnSync("docker", ["exec", "-u", "dev", "-e", "HOME=/home/dev", "-w", "/workspaces/demo", name, "sh", "-lc", script], { encoding: "utf8" });
    const push = asDev("git -c user.name=t -c user.email=t@t commit -q --allow-empty -m from-hangar && git push -q origin HEAD:main 2>&1 && git ls-remote https://github.test/demo.git HEAD");
    expect(push.status, `${push.stdout}${push.stderr}`).toBe(0);
    expect(docker(["exec", forge, "git", "--git-dir", "/srv/git/gitlab.test/demo.git", "log", "--format=%s", "-1"])).toBe("from-hangar");

    const gh = asDev("gh auth status --hostname github.test 2>&1");
    expect(gh.status, gh.stdout).toBe(0);
    expect(gh.stdout).toContain("Logged in to github.test account alice-gh");
    const glab = asDev("glab auth status --hostname gitlab.test 2>&1");
    expect(glab.status, glab.stdout).toBe(0);
    expect(glab.stdout).toMatch(/Logged in to gitlab\.test as alice-gl/);

    expect(asDev('printf "%s %s" "$GH_CONFIG_DIR" "$GLAB_CONFIG_DIR"; env | grep -c -E "^(GH|GITHUB|GITLAB)_TOKEN=" || true').stdout).toBe("/run/hangar/forge/gh /run/hangar/forge/glab0\n");
    expect(docker(["exec", name, "stat", "-c", "%a %U", "/run/hangar/forge", "/run/hangar/forge/git-credentials", "/run/hangar/forge/gh/hosts.yml", "/run/hangar/forge/glab/config.yml"])).toBe("700 dev\n600 dev\n600 dev\n600 dev");
    expect(spawnSync("docker", ["exec", name, "grep", "-rlE", "gho-forge-test|glo-forge-test", "/home/dev", "/workspaces", "/etc"]).stdout.toString()).toBe("");
  }, 180_000);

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
