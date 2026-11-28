import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BootstrapReport, ComponentStatus } from "../packages/protocol/src/index.ts";
import { resolveSpec } from "../packages/core/src/index.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { parseConfig } from "../providers/kubernetes/src/config.ts";
import { sandbox } from "../providers/kubernetes/src/manifests.ts";

/**
 * Image first, bundle as fallback: which tools an environment takes from its image and which from the
 * bundle, with no network at all. Opt in, as the bundle is large to build:
 *
 *   HANGAR_E2E_COMPONENTS=1 [HANGAR_E2E_T3_ARCHIVE=/path/t3-<v>-linux-x64.tar.gz] npx vitest run test/components.test.ts
 *
 * or with a bundle already built (`HANGAR_E2E_COMPONENTS_BUNDLE=<out>/opt/hangar`).
 */

const PREBUILT = process.env.HANGAR_E2E_COMPONENTS_BUNDLE && resolve(process.env.HANGAR_E2E_COMPONENTS_BUNDLE);
const ARCHIVE = process.env.HANGAR_E2E_T3_ARCHIVE;
const DEBIAN = "mirror.gcr.io/library/debian:bookworm-slim";
const PYTHON_IMAGE = "mirror.gcr.io/library/python:3.12-slim";
const DERIVED = "hangar-test-components-py:dev";
const PREFIX = `hangar-test-components-${process.pid}`;
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const enabled = dockerOk && (!!PREBUILT || process.env.HANGAR_E2E_COMPONENTS === "1");

const containers: string[] = [];
const volumes: string[] = [];
let dir = "";
let bundle = "";

const docker = (args: string[], input?: string) => execFileSync("docker", args, { input, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();
const exec = (name: string, script: string) => {
  const result = spawnSync("docker", ["exec", "-u", "dev", "-w", "/tmp", name, "sh", "-lc", script], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${script} exited ${result.status}:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
};

async function waitReady(name: string): Promise<BootstrapReport> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const result = spawnSync("docker", ["exec", name, "cat", "/run/hangar/bootstrap.json"], { encoding: "utf8" });
    const report = result.status === 0 ? (JSON.parse(result.stdout) as BootstrapReport) : undefined;
    if (report?.state === "failed") throw new Error(`${name} failed at ${report.step}: ${report.message}\n${docker(["logs", name])}`);
    if (report?.state === "ready") return report;
    if (Date.now() > deadline) throw new Error(`${name} did not get ready:\n${docker(["logs", name])}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const hasT3 = () => existsSync(join(bundle, "components", "t3", "t3"));

/** An environment with no network, its bundle mounted at /opt/hangar from a directory or a volume. */
async function start(suffix: string, image: string, mount: string, hangar: Record<string, unknown> = {}) {
  const name = `${PREFIX}-${suffix}`;
  containers.push(name);
  docker(["run", "-d", "--name", name, "--network", "none", "-v", `${mount}:/opt/hangar:ro`, "--tmpfs", "/run/hangar", "--entrypoint", "/opt/hangar/bin/hangar-init", image]);
  const inputs = {
    envId: `env-${suffix}`,
    owner: "alice",
    runtimes: [{ name: hasT3() ? "t3-server" : "echo" }],
    assertion: { issuer: "https://hangar.test", jwksUrl: "https://hangar.test/.well-known/jwks.json" },
    spec: { image, remoteUser: "dev", workspaceFolder: "/workspaces/demo", customizations: { hangar } },
  };
  docker(["exec", "-i", name, "sh", "-c", "umask 077; cat > /run/hangar/inputs.json"], JSON.stringify(inputs));
  const report = await waitReady(name);
  return { name, report, components: new Map((report.components ?? []).map((c): [string, ComponentStatus] => [c.name, c])) };
}

describe.skipIf(!enabled)("tools from the image first, the bundle as fallback", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hangar-components-e2e-"));
    bundle = PREBUILT ?? (await buildBundle({ ...(ARCHIVE ? { t3: { archive: resolve(ARCHIVE) } } : { t3: false }), outDir: join(dir, "bundle") })).root;
    // python:3.12-slim plus a Node >= 22.18 (the bundle's binary), so the image has both.
    if (spawnSync("docker", ["image", "inspect", PYTHON_IMAGE], { stdio: "ignore" }).status !== 0) docker(["pull", PYTHON_IMAGE]);
    const context = mkdtempSync(join(tmpdir(), "hangar-components-image-"));
    copyFileSync(join(bundle, "components", "node", "bin", "node"), join(context, "node"));
    writeFileSync(join(context, "Dockerfile"), `FROM ${PYTHON_IMAGE}\nCOPY node /usr/local/bin/node\n`);
    docker(["build", "-q", "-t", DERIVED, context]);
    rmSync(context, { recursive: true, force: true });
  }, 30 * 60_000);

  afterAll(() => {
    for (const name of containers) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    for (const name of volumes) spawnSync("docker", ["volume", "rm", "-f", name], { stdio: "ignore" });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("a bare debian image gets python, uv, node and the agents from the bundle, and they work offline", { timeout: 5 * 60_000 }, async () => {
    expect(spawnSync("docker", ["run", "--rm", DEBIAN, "sh", "-c", "command -v node python3 uv claude"], { encoding: "utf8" }).stdout.trim()).toBe("");
    const { name, components } = await start("bare", DEBIAN, bundle);
    for (const tool of ["node", "python", "uv", "claude-code", "codex", "opencode", ...(hasT3() ? ["t3"] : [])]) {
      expect(components.get(tool), tool).toMatchObject({ source: "bundle", path: expect.stringMatching(/^\/opt\/hangar\/components\//) });
    }
    expect(exec(name, "for c in python3 python pip uv uvx node claude hangar-pkg; do command -v $c; done").split("\n")).toEqual([
      "/opt/hangar/components/python/bin/python3",
      "/opt/hangar/components/python/bin/python",
      "/opt/hangar/components/python/bin/pip",
      "/opt/hangar/components/uv/bin/uv",
      "/opt/hangar/components/uv/bin/uvx",
      "/opt/hangar/components/node/bin/node",
      "/opt/hangar/components/claude-code/bin/claude",
      "/opt/hangar/bin/hangar-pkg",
    ]);
    expect(exec(name, "claude --version")).toMatch(/Claude Code/);
    expect(exec(name, "codex --version")).toMatch(/codex-cli/);
    // uv finds the bundle's interpreter on PATH: nothing to download.
    expect(exec(name, "uv run --no-project --python 3 python -c 'print(1)'")).toBe("1");
    expect(exec(name, "python3 -m venv /tmp/venv && /tmp/venv/bin/python -c 'import sys; print(sys.version_info[:2] >= (3, 10))' && /tmp/venv/bin/pip --version")).toMatch(/^True\npip \d+/);
    expect(exec(name, "uv venv -q /tmp/uv-venv && /tmp/uv-venv/bin/python -c 'import ssl, sqlite3; print(ssl.OPENSSL_VERSION.split()[0])'")).toBe("OpenSSL");
    // What hangar-pkg setup pypi writes reaches the bundled tools through the same env vars as an image's.
    expect(exec(name, "printf '[global]\\nindex-url = http://127.0.0.1:9/simple\\n' > /tmp/pip.conf && PIP_CONFIG_FILE=/tmp/pip.conf pip config list")).toContain("global.index-url='http://127.0.0.1:9/simple'");
    const uv = spawnSync("docker", ["exec", "-u", "dev", "-w", "/tmp", name, "sh", "-lc", "printf '[[index]]\\nurl = \"http://127.0.0.1:9/simple\"\\ndefault = true\\n' > /tmp/uv.toml && UV_CONFIG_FILE=/tmp/uv.toml uv pip install --python /tmp/uv-venv/bin/python --dry-run six"], { encoding: "utf8" });
    expect(uv.status).not.toBe(0);
    expect(uv.stderr).toContain("127.0.0.1:9");
  });

  it("an image with node and python keeps its own, first on PATH, and still gets uv from the bundle", { timeout: 5 * 60_000 }, async () => {
    const { name, components } = await start("image", DERIVED, bundle);
    expect(components.get("python")).toMatchObject({ source: "image", version: expect.stringMatching(/^3\.12\./), path: "/usr/local/bin/python3" });
    expect(components.get("node")).toMatchObject({ source: "image", path: "/usr/local/bin/node" });
    expect(components.get("uv")).toMatchObject({ source: "bundle", path: "/opt/hangar/components/uv/bin/uv" });
    const path = exec(name, 'echo "$PATH"').split(":");
    expect(path).not.toContain("/opt/hangar/components/python/bin");
    expect(path).not.toContain("/opt/hangar/components/node/bin");
    expect(path.indexOf("/usr/local/bin")).toBeLessThan(path.indexOf("/opt/hangar/components/uv/bin"));
    expect(exec(name, "command -v python3")).toBe("/usr/local/bin/python3");
    expect(exec(name, "uv run --no-project --python 3 python -c 'import sys; print(sys.executable)'")).toMatch(/^\/usr\/local\/bin\/python3/);
  });

  it("the Kubernetes init containers, run on Docker, copy only what the image lacks, and init runs on the image's node", { timeout: 10 * 60_000 }, async () => {
    const spec = resolveSpec({ defaults: { image: DERIVED, remoteUser: "dev", customizations: { hangar: { agents: ["codex"], runtimes: ["t3-server"] } } } }).spec;
    const config = parseConfig({ namespace: "hangar", bundleImage: "busybox-with-the-bundle" });
    const { initContainers } = (sandbox({ envId: "env-k8s", owner: "alice", requestId: "r", specHash: "x", labels: {}, runtimes: [] }, spec, config).spec as {
      podTemplate: { spec: { initContainers: { command: string[] }[] } };
    }).podTemplate.spec;
    const volume = `${PREFIX}-k8s-bundle`;
    volumes.push(volume);
    docker(["volume", "create", volume]);
    // hangar-probe in the environment image, then hangar-bundle in busybox with the bundle at /opt/hangar.
    docker(["run", "--rm", "--network", "none", "-v", `${volume}:/mnt/hangar`, "--entrypoint", initContainers[0]!.command[0]!, DERIVED, ...initContainers[0]!.command.slice(1)]);
    const copied = docker(["run", "--rm", "--network", "none", "-v", `${volume}:/mnt/hangar`, "-v", `${bundle}:/opt/hangar:ro`, "--entrypoint", initContainers[1]!.command[0]!, "mirror.gcr.io/library/busybox:1.36", ...initContainers[1]!.command.slice(1)]);
    expect(copied).toBe(`hangar: copied the bundle's core and: ${hasT3() ? "t3 " : ""}codex uv`);
    const listing = docker(["run", "--rm", "-v", `${volume}:/mnt/hangar:ro`, "mirror.gcr.io/library/busybox:1.36", "ls", "/mnt/hangar/components"]);
    expect(listing.split("\n").sort()).toEqual([...(hasT3() ? ["t3"] : []), "codex", "uv"].sort());

    const { name, components, report } = await start("k8s", DERIVED, volume, { agents: ["codex"] });
    expect(report.state).toBe("ready");
    expect(components.get("node")).toMatchObject({ source: "image", path: "/usr/local/bin/node" });
    expect(components.get("python")).toMatchObject({ source: "image" });
    expect(components.get("codex")).toMatchObject({ source: "bundle" });
    expect([...components.keys()]).not.toContain("claude-code");
    // PID 1's sh started init with the image's node, as the bundle carries none here.
    expect(docker(["exec", name, "sh", "-c", "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '"])).toContain("/usr/local/bin/node /opt/hangar/lib/init.mjs");
    expect(exec(name, "codex --version")).toMatch(/codex-cli/);
    expect(readFileSync(join(bundle, "components.txt"), "utf8")).toContain("node >=22.18");
  });
});
