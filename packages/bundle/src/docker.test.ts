import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import WebSocket from "ws";
import { CONTROL_PORT, type BootstrapReport, type MaterializedReport } from "@hangar/protocol";
import { inProcessClient, waitForState } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { checkPolicy, parsePolicyText, resolveSpec } from "@hangar/core";
import { otlpCollector } from "@hangar/telemetry/testing";
import { buildBundle, CODE_SERVER } from "./build.ts";
import { debRelease } from "../test-fixtures/artifactory/fake-artifactory.ts";
import { silentLogger } from "@hangar/telemetry";

const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping bundle Docker integration tests: `docker info` failed");

const packageRoot = join(import.meta.dirname, "..");
/** HANGAR_TEST_CODE_SERVER=1 builds the test bundle with code-server and runs its test. */
const withCodeServer = process.env.HANGAR_TEST_CODE_SERVER === "1";
// Built apart from packages/bundle/dist, which a developer's own environments may be using.
const bundleOut = mkdtempSync(join(tmpdir(), "hangar-test-bundle-"));
const bundleRoot = join(bundleOut, "opt", "hangar");
/** The fake servers (TypeScript) run in containers on the Bun running these tests: the bundle carries no runtime for them. */
const FIXTURE_RUNTIME = ["-v", `${realpathSync(process.execPath)}:/opt/fixture-bun:ro`, "--entrypoint", "/opt/fixture-bun"];
const prefix = `hangar-test-bundle-${process.pid}`;
const containers: string[] = [];
const networks: string[] = [];

const docker = (args: string[], input?: string) =>
  execFileSync("docker", args, { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).toString().trim();

function runContainer(name: string, extra: string[] = [], image = IMAGE): string {
  containers.push(name);
  docker([
    "run", "-d", "--name", name, "-p", "127.0.0.1::8080",
    "-v", `${bundleRoot}:/opt/hangar:ro`,
    "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`,
    "--tmpfs", "/run/hangar",
    ...extra,
    "--entrypoint", "/opt/hangar/bin/hangar",
    image,
    "environment",
    "boot",
  ]);
  return name;
}

/** A CA and a server certificate for the fake forge's hosts. */
function certificates(hosts = ["github.test", "gitlab.test"]): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-test-certs-"));
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=hangar test CA", "-keyout", "ca.key", "-out", "ca.pem");
  ssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=forge", "-keyout", "server.key", "-out", "server.csr");
  execFileSync("sh", ["-c", `printf 'subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}\\nbasicConstraints=CA:FALSE\\n' > ext.cnf`], { cwd: dir });
  ssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext.cnf", "-out", "server.pem");
  execFileSync("chmod", ["-R", "a+rX", dir]);
  return dir;
}

/** A throwaway signing key that signs the fake's Debian Release files into `dir`/<repo>.InRelease; apt refuses unsigned repositories. */
function signDebianRepos(dir: string, repos: string[]): string | undefined {
  if (spawnSync("gpg", ["--version"], { stdio: "ignore" }).status !== 0) return undefined;
  const home = mkdtempSync(join(tmpdir(), "hangar-test-gpg-"));
  const gpg = (args: string[], input?: string) => execFileSync("gpg", ["--batch", "--homedir", home, "--pinentry-mode", "loopback", "--passphrase", "", ...args], { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] }).toString();
  try {
    gpg(["--quick-gen-key", "Hangar test repository <repo@hangar.invalid>", "ed25519", "sign", "never"]);
    for (const repo of repos) writeFileSync(join(dir, `${repo}.InRelease`), gpg(["--clearsign"], debRelease(repo)));
    return gpg(["--armor", "--export"]);
  } catch (error) {
    console.warn(`not signing the fake's Debian repositories, so apt installs from them are not tried: ${String(error)}`);
    return undefined;
  } finally {
    spawnSync("gpgconf", ["--homedir", home, "--kill", "gpg-agent"], { stdio: "ignore" });
  }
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

/** The uids of the processes whose command line holds `match` (passed in two halves, so this script's own never does). */
function uidsOf(name: string, match: string): string {
  const script = `for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case "$c" in *"$1$2"*) awk '/^Uid:/ {print $2}' $p/status;; esac; done | sort -u`;
  return docker(["exec", name, "sh", "-c", script, "sh", match.slice(0, 2), match.slice(2)]);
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

/** Debian bookworm with pip, uv, npm and sudo, for the Artifactory test; built once from images already pulled. */
const PKG_IMAGE = "hangar-test-pkg:dev";
function pkgImage(): boolean {
  if (spawnSync("docker", ["image", "inspect", PKG_IMAGE], { stdio: "ignore" }).status === 0) return true;
  const context = mkdtempSync(join(tmpdir(), "hangar-test-pkg-image-"));
  const uv = ["/root/.local/bin/uv", "/usr/local/bin/uv", "/usr/bin/uv"].find((path) => existsSync(path));
  if (uv) copyFileSync(uv, join(context, "uv"));
  writeFileSync(
    join(context, "Dockerfile"),
    `FROM mirror.gcr.io/library/node:22-bookworm AS node
FROM mirror.gcr.io/library/python:3.12-bookworm
RUN apt-get update -q && apt-get install -y -q --no-install-recommends sudo && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
${uv ? "COPY uv /usr/local/bin/uv\n" : "RUN pip install -q uv\n"}`,
  );
  const built = spawnSync("docker", ["build", "-q", "-t", PKG_IMAGE, context], { encoding: "utf8" });
  if (built.status !== 0) console.warn(`skipping the Artifactory Docker test: building ${PKG_IMAGE} failed:\n${built.stderr}`);
  return built.status === 0;
}
/** Built while the tests are collected: the Artifactory test runs only with it. */
const pkgImageOk = dockerOk && pkgImage();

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
    await buildBundle({ forgeClis: true, agents: [], t3: false, codeServer: withCodeServer, outDir: bundleOut });
  }, 300_000);
  afterAll(() => {
    for (const name of containers) spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
    for (const name of networks) spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
    for (const id of docker(["ps", "-aq", "--filter", `name=${prefix}-p-`]).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-fv", id], { stdio: "ignore" });
    for (const v of docker(["volume", "ls", "-q", "--filter", `name=${prefix}-p-`]).split("\n").filter(Boolean)) spawnSync("docker", ["volume", "rm", "-f", v], { stdio: "ignore" });
    rmSync(bundleOut, { recursive: true, force: true });
  });

  it("boots whatever the image sets for its own Bun and Node, hands those back to hooks, and refuses an image without glibc", async () => {
    // A preload that would stop boot, and BUN_BE_BUN, which would turn init into Bun itself.
    const image = ["-e", "BUN_OPTIONS=--preload /nonexistent/preload.ts", "-e", "BUN_BE_BUN=1", "-e", "NODE_OPTIONS=--max-old-space-size=300"];
    const name = runContainer(`${prefix}-image-env`, image);
    writeInputs(name, { ...inputs, spec: { ...inputs.spec, postStartCommand: 'printf "%s|%s|%s|%s" "$BUN_OPTIONS" "$BUN_BE_BUN" "$NODE_OPTIONS" "${HANGAR_IMAGE_BUN_OPTIONS-none}" > ~/image-env' } });
    const report = await waitForReport(name);
    expect(report.state, JSON.stringify(report)).toBe("ready");
    expect(docker(["exec", name, "cat", "/home/dev/image-env"])).toBe("--preload /nonexistent/preload.ts|1|--max-old-space-size=300|none");

    const alpine = spawnSync("docker", ["run", "--rm", "-v", `${bundleRoot}:/opt/hangar:ro`, "mirror.gcr.io/library/alpine:3.20", "/opt/hangar/bin/hangar", "zone", "--help"], { encoding: "utf8" });
    expect([alpine.status, alpine.stderr]).toEqual([126, expect.stringMatching(/this image has no glibc \(\/lib(64)?\/ld-linux/)]);
  }, 120_000);

  it("bootstraps, serves the echo runtime, stops fast and skips postCreate on restart", async () => {
    const name = runContainer(`${prefix}-echo`);
    writeInputs(name, inputs);
    const report = await waitForReport(name);
    expect(report, JSON.stringify(report)).toMatchObject({ state: "ready", runtimes: [{ name: "control", kind: "ws", port: 7022, healthy: true }, { name: "echo", kind: "ws", port: 8080, healthy: true }] });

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
    // The agent's zone client starts though the image has no Node or Bun: the bundle's program is compiled.
    const zone = spawnSync("docker", ["exec", name, "/opt/hangar/bin/hangar", "zone", "--help"], { encoding: "utf8" });
    expect([zone.status, zone.stdout]).toEqual([0, expect.stringContaining("usage: hangar zone <verb>")]);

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

  it("continues the inputs' trace: every step is a span under it, sent to the inputs' endpoint", async () => {
    // Containers reach the host on Docker's bridge gateway.
    const bridge = docker(["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]);
    const collector = await otlpCollector("0.0.0.0");
    try {
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const parent = "00f067aa0ba902b7";
      // The image's own OTel settings are the user's: Hangar's exporters ignore them, and hooks still get them.
      const userOtel = ["-e", "OTEL_EXPORTER_OTLP_ENDPOINT=http://192.0.2.1:9", "-e", "OTEL_EXPORTER_OTLP_HEADERS=x-vendor-key=vendor-key-0123456789", "-e", "OTEL_TRACES_SAMPLER=always_off"];
      const name = runContainer(`${prefix}-traced`, userOtel);
      const spec = { ...inputs.spec, postStartCommand: "env | grep '^OTEL_' | sort > ~/otel.txt" };
      writeInputs(name, { ...inputs, spec, telemetry: { traceparent: `00-${traceId}-${parent}-01`, otlpEndpoint: `http://${bridge}:${collector.port}` } });
      expect(await waitForReport(name)).toMatchObject({ state: "ready" });
      expect(docker(["exec", name, "cat", "/home/dev/otel.txt"])).toContain("OTEL_TRACES_SAMPLER=always_off");
      const deadline = Date.now() + 15_000;
      while (!collector.spans.some((span) => span.name === "bootstrap") && Date.now() < deadline) await sleep(200);
      const root = collector.spans.find((span) => span.name === "bootstrap");
      expect(root, JSON.stringify(collector.spans)).toMatchObject({ service: "hangar-bundle", traceId, parentSpanId: parent, attributes: { "hangar.env_id": "env-e2e" } });
      const steps = collector.spans.filter((span) => span.parentSpanId === root!.spanId).map((span) => span.name);
      expect(steps).toEqual(expect.arrayContaining(["bootstrap inputs", "bootstrap secrets", "bootstrap clone", "bootstrap materialize", "bootstrap runtimes"]));
      expect(collector.spans.every((span) => span.traceId === traceId)).toBe(true);
      // The step metric goes to the same endpoint; no span or metric carries the secret.
      while (!collector.bodies.some((entry) => entry.path === "/v1/metrics") && Date.now() < deadline) await sleep(200);
      expect(collector.bodies.find((entry) => entry.path === "/v1/metrics")?.body).toContain("hangar_bootstrap_step_duration_seconds");
      expect(collector.bodies.map((entry) => entry.body).join("\n")).not.toContain("sk-e2e-secret");
      expect(collector.headers.some((headers) => "x-vendor-key" in headers)).toBe(false);
      // The process log stays readable for the person whose environment it is.
      expect(docker(["logs", name])).toContain("hangar: Environment is ready");
    } finally {
      await collector.close();
    }
  }, 90_000);

  it("stops within the grace period when its collector does not answer", async () => {
    const name = runContainer(`${prefix}-blackholed`);
    writeInputs(name, { ...inputs, telemetry: { traceparent: "00-6bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", otlpEndpoint: "http://10.255.255.1:4318" } });
    const started = Date.now();
    expect(await waitForReport(name)).toMatchObject({ state: "ready" });
    // Flushing to a blackholed collector costs at most a second, at ready and at stop.
    expect(Date.now() - started).toBeLessThan(30_000);
    const stopping = Date.now();
    docker(["stop", "-t", "10", name]);
    expect(Date.now() - stopping).toBeLessThan(6000);
  }, 90_000);

  it("keeps a failing runtime's output, and the secret in it, out of its log lines and spans", async () => {
    const bridge = docker(["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]);
    const collector = await otlpCollector("0.0.0.0");
    try {
      const secret = "Zq8-db-Pa55word";
      const name = runContainer(`${prefix}-failing`);
      writeInputs(name, {
        ...inputs,
        secrets: { ...inputs.secrets, "db-password": secret },
        spec: { ...inputs.spec, remoteEnv: { ...inputs.spec.remoteEnv, HANGAR_ECHO_FAIL: "password authentication failed (pw ${secret:db-password})" }, customizations: { hangar: { ...inputs.spec.customizations.hangar, secrets: ["llm-key", "db-password"] } } },
        telemetry: { traceparent: "00-5bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", otlpEndpoint: `http://${bridge}:${collector.port}` },
      });
      const report = await waitForReport(name, 60_000);
      expect(report).toMatchObject({ state: "failed", step: "runtimes" });
      // The person reads what the runtime printed, in the report, with the secret removed.
      expect(report.message).toContain("password authentication failed (pw [redacted])");
      const deadline = Date.now() + 15_000;
      while (!collector.spans.some((span) => span.name === "bootstrap runtimes") && Date.now() < deadline) await sleep(200);
      const runtimes = collector.spans.find((span) => span.name === "bootstrap runtimes");
      expect(runtimes?.status?.code).toBe(2);
      const exported = collector.bodies.map((entry) => entry.body).join("\n");
      expect(exported).not.toContain("password authentication failed");
      expect(exported).not.toContain(secret);
      const logs = docker(["logs", name]);
      expect(logs).toContain("Bootstrap step failed");
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain("password authentication failed");
    } finally {
      await collector.close();
    }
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
      "-v", `${bundleRoot}:/opt/hangar:ro`,
      "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`,
      "-v", `${certs}:/certs:ro`,
      ...FIXTURE_RUNTIME, SCM, "/opt/hangar-fixtures/forge/fake-forge.ts",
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

  it.skipIf(!pkgImageOk)("configures pip, uv, npm and apt for the fake Artifactory, finds packages elsewhere, and limits sudo by policy", async () => {
    const network = `${prefix}-artifactory`;
    networks.push(network);
    docker(["network", "create", network]);
    const certs = certificates(["artifactory.test", "hangar.test"]);
    const signingKey = signDebianRepos(certs, ["debian-bookworm", "debian-team"]);
    execFileSync("chmod", ["-R", "a+rX", certs]);
    const server = `${prefix}-artifactory-server`;
    containers.push(server);
    docker([
      "run", "-d", "--name", server, "--network", network, "--network-alias", "artifactory.test", "--network-alias", "hangar.test",
      "-v", `${bundleRoot}:/opt/hangar:ro`, "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`, "-v", `${certs}:/certs:ro`,
      ...FIXTURE_RUNTIME, IMAGE, "/opt/hangar-fixtures/artifactory/fake-artifactory.ts",
    ]);
    for (let i = 0; !docker(["logs", server]).includes("fake artifactory ready"); i++) {
      if (i > 100) throw new Error(`the fake Artifactory did not start:\n${docker(["logs", server])}`);
      await sleep(100);
    }

    const specFor = (osPackages: "allow" | "deny") => {
      const policy = parsePolicyText(`apiVersion: hangar/1
kind: Policy
images: { allow: ["**"] }
networkProfiles: { restricted: { default: true } }
osPackages: ${osPackages}
artifactory:
  url: https://artifactory.test/artifactory
  ecosystems:
    pypi: { default: pypi-official }
    npm: { default: npm-official }
    docker: { default: docker-official }
    apt: { default: { debian-12: debian-bookworm } }
`);
      policy.ca = readFileSync(join(certs, "ca.pem"), "utf8");
      if (signingKey) policy.artifactory!.ecosystems.apt!.signingKey = signingKey;
      const template = { image: PKG_IMAGE, remoteUser: "dev", workspaceFolder: "/workspaces/demo", customizations: { hangar: { agents: ["claude-code", "codex", "opencode"], instructions: "Run `make test` before you commit." } } };
      return checkPolicy(resolveSpec({ defaults: { image: PKG_IMAGE }, template: { name: "t", spec: template } }).spec, policy, { user: "alice", runtimes: [] });
    };
    const start = (name: string, osPackages: "allow" | "deny") => {
      runContainer(name, ["--network", network], PKG_IMAGE);
      writeInputs(name, { envId: name, owner: "alice", runtimes: [{ name: "echo" }], hangar: { url: "http://hangar.test", token: "hgv_pkg_test" }, spec: specFor(osPackages) });
      return name;
    };
    const allow = start(`${prefix}-pkg-allow`, "allow");
    const deny = start(`${prefix}-pkg-deny`, "deny");
    const [allowed, denied] = await Promise.all([waitForReport(allow, 90_000), waitForReport(deny, 90_000)]);
    expect(allowed, JSON.stringify(allowed)).toMatchObject({ state: "ready" });
    expect(denied, JSON.stringify(denied)).toMatchObject({ state: "ready" });
    const asDev = (name: string, script: string) => spawnSync("docker", ["exec", "-u", "dev", "-e", "HOME=/home/dev", "-w", "/workspaces/demo", name, "bash", "-lc", script], { encoding: "utf8" });
    const ok = (name: string, script: string) => {
      const result = asDev(name, script);
      expect(result.status, `${script}\n${result.stdout}${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const toolLog = docker(["exec", allow, "cat", "/run/hangar/logs/tool-configs.log"]);
    expect(toolLog).toContain("pypi: pip and uv use pypi-official");
    expect(toolLog).toContain("apt: apt uses debian-bookworm (configured for debian-12)");

    // pip and uv through the written config, the netrc credential and the operator's CA.
    ok(allow, "pip download -q --no-deps -d /tmp/dl hangar-demo==1.0.0 && ls /tmp/dl | grep -q hangar_demo-1.0.0");
    ok(allow, "uv venv -q /tmp/venv && VIRTUAL_ENV=/tmp/venv uv pip install -q hangar-demo==1.0.0");
    expect(ok(allow, "/tmp/venv/bin/python -c 'import hangar_demo; print(hangar_demo.VERSION)'")).toBe("1.0.0");

    // Not in the default repository: find reports where it is, and its command works.
    const found = JSON.parse(ok(allow, "hangar package find pypi hangar-ml 0.4.0 --json")) as { found: { repo: string; commands: string[] }[]; summary: string };
    expect(found.summary).toBe("hangar-ml 0.4.0 is not in the default repository pypi-official; found in pypi-ml");
    expect(found.found[0]!.commands[0]).toBe("uv pip install --index-url https://artifactory.test/artifactory/api/pypi/pypi-ml/simple hangar-ml==0.4.0");
    ok(allow, `VIRTUAL_ENV=/tmp/venv ${found.found[0]!.commands[0]} -q`);
    expect(ok(allow, "/tmp/venv/bin/python -c 'import hangar_ml; print(hangar_ml.VERSION)'")).toBe("0.4.0");

    expect(ok(allow, "npm view left-pad version")).toBe("1.3.0");
    expect(ok(allow, "hangar package doctor")).toMatch(/npm\s+npm-official\s+ok/);

    // apt through the limited sudo rule: the hangar source, with auth, and nothing else.
    expect(docker(["exec", allow, "cat", "/etc/apt/sources.list.d/hangar.sources"])).toContain("URIs: https://artifactory.test/artifactory/debian-bookworm\nSuites: bookworm");
    expect(docker(["exec", allow, "cat", "/etc/apt/auth.conf.d/hangar.conf"])).toBe("machine artifactory.test login alice password alice-token");
    asDev(allow, "sudo -n apt-get update");
    expect(docker(["logs", server])).toContain("request GET /artifactory/debian-bookworm/dists/bookworm/InRelease alice");
    expect(asDev(allow, "sudo -n apt-get install -o Dpkg::Pre-Invoke::=id jq").stderr).toContain("option -o is not allowed");
    expect(asDev(allow, "sudo -n id").status).not.toBe(0);
    expect(ok(allow, "sudo -n hangar package setup apt")).toContain("apt uses debian-bookworm");

    // In another Debian repository: find's command adds it for this install only, with auth, and takes it away again.
    const ripgrep = JSON.parse(ok(allow, "hangar package find apt ripgrep --json")) as { found: { repo: string; commands: string[] }[] };
    expect(ripgrep.found).toMatchObject([{ repo: "debian-team", commands: ["sudo hangar package install apt ripgrep --repo debian-team"] }]);
    expect(asDev(allow, "sudo -n hangar package install apt -o Dpkg::Pre-Invoke::=id ripgrep --repo debian-team").stderr).toContain("option -o is not allowed");
    const installed = asDev(allow, `sudo -n ${ripgrep.found[0]!.commands[0]!.replace(/^sudo /, "")}`);
    expect(docker(["logs", server])).toContain("request GET /artifactory/debian-team/dists/bookworm/InRelease alice");
    if (signingKey) {
      expect(installed.status, `${installed.stdout}${installed.stderr}`).toBe(0);
      expect(docker(["exec", allow, "dpkg-query", "-W", "-f", "${Version}", "ripgrep"])).toBe("13.0.0-4");
      expect(docker(["logs", server])).toContain("request GET /artifactory/debian-team/pool/main/r/ripgrep/ripgrep_13.0.0-4_all.deb alice");
    }
    expect(docker(["exec", allow, "sh", "-c", "ls /etc/apt/sources.list.d /etc/apt/preferences.d /etc/apt/auth.conf.d /etc/apt/apt.conf.d"])).not.toContain("hangar-extra");

    expect(spawnSync("docker", ["exec", deny, "test", "-e", "/etc/sudoers.d/hangar"]).status).not.toBe(0);
    expect(asDev(deny, "sudo -n apt-get update").status).not.toBe(0);

    // Every agent reads the operator's block, with real values, then the template's.
    for (const file of ["/home/dev/.claude/CLAUDE.md", "/home/dev/.codex/AGENTS.md", "/home/dev/.config/opencode/AGENTS.md"]) {
      const text = docker(["exec", allow, "cat", file]);
      expect(text).toContain("Packages come only from Artifactory (https://artifactory.test/artifactory).");
      expect(text).toContain("Python packages come from `pypi-official`");
      expect(text).toContain("OS packages: allowed: install with `sudo apt-get install <package>` (and `sudo apt-get update`) from debian-bookworm");
      expect(text).toContain("## From the template\n\nRun `make test` before you commit.");
    }
    expect(docker(["exec", deny, "cat", "/home/dev/.claude/CLAUDE.md"])).toContain("OS packages: not allowed by policy here");
    expect(JSON.parse(docker(["exec", allow, "cat", "/home/dev/.claude.json"])).mcpServers.artifactory).toMatchObject({ command: "/opt/hangar/bin/hangar", args: ["package", "mcp"] });
    expect(spawnSync("docker", ["exec", allow, "grep", "-rl", "alice-token", "/home/dev", "/workspaces"]).stdout.toString()).toBe("");
  }, 300_000);

  it("installs from another rpm repository through a temporary .repo with the credential, then removes it", async () => {
    const network = `${prefix}-rpm`;
    networks.push(network);
    docker(["network", "create", network]);
    const server = `${prefix}-rpm-artifactory`;
    containers.push(server);
    docker([
      "run", "-d", "--name", server, "--network", network, "--network-alias", "artifactory.test",
      "-v", `${bundleRoot}:/opt/hangar:ro`, "-v", `${join(packageRoot, "test-fixtures")}:/opt/hangar-fixtures:ro`, "-v", `${certificates(["artifactory.test"])}:/certs:ro`,
      ...FIXTURE_RUNTIME, IMAGE, "/opt/hangar-fixtures/artifactory/fake-artifactory.ts",
    ]);
    for (let i = 0; !docker(["logs", server]).includes("fake artifactory ready"); i++) {
      if (i > 100) throw new Error(`the fake Artifactory did not start:\n${docker(["logs", server])}`);
      await sleep(100);
    }
    const rocky = `${prefix}-rpm-rocky`;
    containers.push(rocky);
    docker(["run", "-d", "--name", rocky, "--network", network, "-v", `${bundleRoot}:/opt/hangar:ro`, "--tmpfs", "/run/hangar", "--entrypoint", "sleep", "mirror.gcr.io/library/rockylinux:9", "infinity"]);
    const url = "http://artifactory.test/artifactory";
    const config = { url, ecosystems: { rpm: { default: { "rocky-9": "rhel9-baseos" } } }, ca: false, osPackages: { state: "allowed", reason: "allowed: you are root", sudo: "" }, user: { name: "root", uid: 0, gid: 0, home: "/root" } };
    docker(["exec", "-i", rocky, "sh", "-c", "mkdir -p /run/hangar/pkg && cat > /run/hangar/pkg/config.json"], JSON.stringify(config));
    docker(["exec", "-i", rocky, "sh", "-c", "umask 077; cat > /run/hangar/pkg/credentials.json"], JSON.stringify({ url, username: "alice", token: "alice-token" }));
    const sh = (script: string) => spawnSync("docker", ["exec", rocky, "sh", "-c", `PATH=/opt/hangar/bin:$PATH; ${script}`], { encoding: "utf8" });

    expect(sh("hangar package setup rpm").stdout).toContain("dnf/yum use rhel9-baseos (configured for rocky-9)");
    const found = JSON.parse(sh("hangar package find rpm ripgrep --json").stdout) as { found: { repo: string; commands: string[] }[] };
    expect(found.found).toMatchObject([{ repo: "rocky9-extra", commands: ["hangar package install rpm ripgrep --repo rocky9-extra"] }]);
    // The fake serves empty repository metadata, so dnf reads both repositories with the credential and then finds no package.
    const installed = sh(`${found.found[0]!.commands[0]} -y`);
    expect(installed.status).not.toBe(0);
    expect(installed.stdout + installed.stderr).toMatch(/No match for argument: ripgrep/);
    const log = docker(["logs", server]);
    expect(log).toContain("request GET /artifactory/rocky9-extra/repodata/repomd.xml alice");
    expect(log).toContain("request GET /artifactory/rhel9-baseos/repodata/repomd.xml alice");
    expect(sh("ls /etc/yum.repos.d").stdout.split("\n").filter(Boolean).filter((file) => !file.endsWith(".hangar-disabled"))).toEqual(["hangar.repo"]);
    expect(sh("hangar package install rpm 'ripgrep;id' --repo rocky9-extra").stderr).toContain("is not a package name");
  }, 300_000);

  it("starts with control alone as a non-root user, and skips sshd with the reason when the entrypoint is not root", async () => {
    // As on restricted Kubernetes: the image's user, which owns only what is mounted for it.
    const { remoteUser: _, ...spec } = inputs.spec;
    const bare = { ...inputs, runtimes: [], spec: { ...spec, workspaceFolder: "/tmp/work", customizations: { hangar: {} } } };
    const name = runContainer(`${prefix}-control-only`, ["--user", "1000:1000", "-e", "HOME=/tmp/home"]);
    const sshd = runContainer(`${prefix}-sshd-nonroot`, ["--user", "1000:1000", "-e", "HOME=/tmp/home"]);
    writeInputs(name, bare);
    writeInputs(sshd, { ...bare, runtimes: [{ name: "sshd" }] });
    const [report, skipped] = await Promise.all([waitForReport(name), waitForReport(sshd)]);
    expect(report, JSON.stringify(report)).toMatchObject({ state: "ready", runtimes: [{ name: "control", kind: "ws", port: CONTROL_PORT, healthy: true }] });
    expect(report.runtimes).toHaveLength(1);
    expect(report.skipped).toBeUndefined();
    // Nothing but python and uv: no Node, no agents without the agents runtime.
    expect(report.components?.map((c) => c.name)).toEqual(["python", "uv"]);
    expect(uidsOf(name, "environment control")).toBe("1000");

    expect(skipped, JSON.stringify(skipped)).toMatchObject({
      state: "ready",
      runtimes: [{ name: "control", healthy: true }],
      skipped: [{ name: "sshd", reason: "it needs root, and this environment's entrypoint runs as uid 1000" }],
      message: "runtime sshd skipped: it needs root, and this environment's entrypoint runs as uid 1000",
    });
    expect(docker(["exec", sshd, "cat", "/run/hangar/logs/runtimes.log"])).toContain("runtime sshd skipped: it needs root");
  }, 60_000);

  it("runs control as the environment's user, and sshd as root, when the entrypoint is root", async () => {
    const image = "hangar-test-bundle-sshd:dev";
    const built = spawnSync("docker", ["build", "-q", "-t", image, "-"], {
      input: `FROM ${IMAGE}\nRUN apt-get update && apt-get install -y --no-install-recommends openssh-server && rm -rf /var/lib/apt/lists/*\n`,
      encoding: "utf8",
    });
    if (built.status !== 0) throw new Error(`building ${image} failed: ${built.stderr}`);
    const name = runContainer(`${prefix}-sshd-root`, ["--cap-add", "SYS_CHROOT", "--cap-add", "AUDIT_WRITE"], image);
    writeInputs(name, { ...inputs, runtimes: [{ name: "sshd" }], spec: { ...inputs.spec, customizations: { hangar: {} } } });
    const report = await waitForReport(name, 60_000);
    expect(report, JSON.stringify(report)).toMatchObject({
      state: "ready",
      runtimes: [
        { name: "control", healthy: true },
        { name: "sshd", kind: "ssh", port: 2222, healthy: true },
      ],
    });
    expect(report.skipped).toBeUndefined();
    expect(uidsOf(name, "environment control")).toBe(docker(["exec", name, "id", "-u", "dev"]));
    expect(uidsOf(name, "sshd -D")).toBe("0");
  }, 300_000);

  // Opt-in: the bundle then carries code-server's release (about 740 MB, fetched from GitHub once and cached).
  it.skipIf(!withCodeServer)("serves VS Code from the code-server runtime, as the environment's user, on the workspace", async () => {
    const name = runContainer(`${prefix}-code-server`, ["-p", "127.0.0.1::13337"]);
    writeInputs(name, { ...inputs, runtimes: [{ name: "code-server" }], spec: { ...inputs.spec, customizations: { hangar: {} } } });
    const report = await waitForReport(name, 120_000);
    expect(report, JSON.stringify(report)).toMatchObject({ state: "ready", runtimes: [{ name: "control", healthy: true }, { name: "code-server", kind: "ws", port: 13337, healthy: true }] });
    expect(report.components?.find((c) => c.name === "code-server")).toMatchObject({ source: "bundle", version: CODE_SERVER.version });
    // Node is not shipped for it: code-server carries its own.
    expect(report.components?.map((c) => c.name)).toEqual(["python", "uv", "code-server"]);
    const address = docker(["port", name, "13337/tcp"]).split("\n")[0]!;
    expect((await fetch(`http://${address}/healthz`)).status).toBe(200);
    const page = await fetch(`http://${address}/?folder=/workspaces/demo`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("vscode");
    expect(uidsOf(name, "code-server/lib/node")).toBe(docker(["exec", name, "id", "-u", "dev"]));
  }, 300_000);

  it("leaves agents out of a bundle built without agent CLIs, and fails clearly when no agent CLI is anywhere", async () => {
    // Built with agents: [], so the bundle carries neither the CLIs nor the runtime's manifest.
    expect(existsSync(join(bundleRoot, "runtimes", "agents"))).toBe(false);
    const refused = runContainer(`${prefix}-no-agents`);
    writeInputs(refused, { ...inputs, runtimes: [{ name: "agents" }] });
    expect(await waitForReport(refused)).toMatchObject({ state: "failed", step: "inputs", message: expect.stringContaining("runtime agents is not in this bundle") });

    // A bundle that has the manifest but no CLI (an image expected to bring them, and it does not): agents fails, not "healthy".
    const withManifest = mkdtempSync(join(tmpdir(), "hangar-test-agents-"));
    execFileSync("cp", ["-a", `${bundleRoot}/.`, withManifest]);
    execFileSync("cp", ["-a", join(packageRoot, "runtimes", "agents"), join(withManifest, "runtimes", "agents")]);
    try {
      containers.push(`${prefix}-agents-missing`);
      docker(["run", "-d", "--name", `${prefix}-agents-missing`, "-v", `${withManifest}:/opt/hangar:ro`, "--tmpfs", "/run/hangar", "--entrypoint", "/opt/hangar/bin/hangar", IMAGE, "environment", "boot"]);
      writeInputs(`${prefix}-agents-missing`, { ...inputs, runtimes: [{ name: "agents" }] });
      expect(await waitForReport(`${prefix}-agents-missing`)).toMatchObject({
        state: "failed",
        step: "components",
        message: expect.stringContaining("the agents runtime needs an agent CLI, and neither the image nor the bundle has any of claude, codex, opencode"),
      });
    } finally {
      spawnSync("docker", ["rm", "-fv", `${prefix}-agents-missing`], { stdio: "ignore" });
      rmSync(withManifest, { recursive: true, force: true });
    }
  }, 60_000);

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
    const client = inProcessClient(dockerProvider({ bundleDir: bundleRoot, namePrefix: `${prefix}-p` }, { logger: silentLogger }));
    const spec = { image: IMAGE, containerEnv: { HANGAR_ACTIVITY_POLL_MS: "300" }, customizations: { hangar: {} } };
    const { envId } = await client.call("create", { requestId: "activity", owner: "alice", spec, specHash: "h", runtimes: [{ name: "echo" }] });
    const name = `${prefix}-p-${envId}`;
    const ready = await waitForState(client, envId, ["ready"], { timeoutMs: 60_000 });
    expect(ready.phase).toBeUndefined();
    expect(docker(["exec", name, "stat", "-c", "%U", "/run/hangar/activity"])).toBe("root");
    const endpoint = (await client.call("connect", { envId })).endpoints.find((e) => e.runtime === "echo")!;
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
