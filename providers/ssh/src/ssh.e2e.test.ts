import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { cliClient, inProcessClient, runConformance, runContractConformance, runCrossProviderConformance, waitForState } from "@hangar/provider-kit";
import { memoryProvider } from "../../memory/src/index.ts";
import { buildBundle } from "../../../packages/bundle/src/build.ts";
import type { VerbResponse } from "@hangar/protocol";
import { parseEnvId, sshProvider, type SshConfigInput } from "./index.ts";
import { silentLogger } from "@hangar/telemetry";

const dockerAvailable = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" }).status === 0;
if (!dockerAvailable) console.warn("skipping ssh provider e2e tests: `docker info` failed (no docker daemon)");

const HOST_IMAGE = "hangar-test-ssh-host:dev";
const HOST_DOCKERFILE = `FROM mirror.gcr.io/library/debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server docker.io && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd
COPY --chmod=755 <<'EOF' /start.sh
#!/bin/sh
set -e
mkdir -p /root/.ssh
echo "$AUTHORIZED_KEY" > /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
ssh-keygen -A
exec /usr/sbin/sshd -D -e -o PermitRootLogin=prohibit-password
EOF
CMD ["/start.sh"]
`;
const tag = randomBytes(3).toString("hex");
const prefix = `hangar-test-ssh-${tag}`;
const echoBundle = join(import.meta.dirname, "..", "..", "docker", "test", "fixture-bundle");
const sshdBundle = join(import.meta.dirname, "..", "test", "sshd-bundle");
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const dir = mkdtempSync(join(tmpdir(), "hangar-test-ssh-"));
const logger = silentLogger;

const hosts: { name: string; container: string; port: number }[] = [];
let base: SshConfigInput;

async function until(what: string, fn: () => boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function checkConnect({ endpoints }: VerbResponse<"connect">) {
  const echo = endpoints.find((e) => e.runtime === "echo");
  if (!echo || echo.kind !== "ws") throw new Error("no echo endpoint");
  const response = await fetch(echo.url);
  if (response.status !== 200 || (await response.text()).trim() !== "ok") throw new Error(`GET ${echo.url} → ${response.status}`);
}

// Every test here drives real ssh hosts and containers.
setDefaultTimeout(300_000);

describe.skipIf(!dockerAvailable)("ssh provider against real ssh hosts", () => {
  beforeAll(async () => {
    if (spawnSync("docker", ["image", "inspect", HOST_IMAGE]).status !== 0) {
      execFileSync("docker", ["build", "-q", "-t", HOST_IMAGE, "-"], { input: HOST_DOCKERFILE, stdio: ["pipe", "ignore", "inherit"], timeout: 600_000 });
    }
    const identityFile = join(dir, "id");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", identityFile]);
    const authorized = readFileSync(`${identityFile}.pub`, "utf8").trim();
    const knownHosts: string[] = [];
    for (const name of ["a", "b"]) {
      const container = `${prefix}-host-${name}`;
      docker("run", "-d", "--name", container, "-e", `AUTHORIZED_KEY=${authorized}`, "-v", "/var/run/docker.sock:/var/run/docker.sock", "-p", "127.0.0.1::22", HOST_IMAGE);
      const port = Number(docker("port", container, "22/tcp").split("\n")[0]!.split(":").at(-1));
      await until(`${container} host key`, () => spawnSync("docker", ["exec", container, "test", "-s", "/etc/ssh/ssh_host_ed25519_key.pub"]).status === 0);
      const key = docker("exec", container, "cat", "/etc/ssh/ssh_host_ed25519_key.pub").split(" ").slice(0, 2).join(" ");
      knownHosts.push(`[127.0.0.1]:${port} ${key}`);
      hosts.push({ name, container, port });
    }
    writeFileSync(join(dir, "known_hosts"), `${knownHosts.join("\n")}\n`);
    base = {
      hosts: hosts.map(({ name, port }) => ({ name, address: "127.0.0.1", port, user: "root", identityFile, bin: "docker" as const, publishHost: "127.0.0.1" })),
      bundleDir: echoBundle,
      knownHostsFile: join(dir, "known_hosts"),
      controlDir: join(dir, "cm"),
      controlPersistSec: 60,
      namePrefix: prefix,
    };
    const ssh = (port: number) => spawnSync("ssh", ["-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-i", identityFile, "-p", String(port), "root@127.0.0.1", "docker", "version"]);
    for (const { port } of hosts) await until(`sshd on ${port}`, () => ssh(port).status === 0);
  }, 900_000);

  afterAll(() => {
    for (const { port } of hosts) spawnSync("ssh", ["-o", `ControlPath=${join(dir, "cm", "%C")}`, "-O", "exit", "-p", String(port), "root@127.0.0.1"], { stdio: "ignore" });
    for (const id of docker("ps", "-aq", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) docker("rm", "-fv", id);
    for (const v of docker("volume", "ls", "-q", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) docker("volume", "rm", "-f", v);
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes conformance over the CLI transport", async () => {
    const configFile = join(dir, "config.json");
    writeFileSync(configFile, JSON.stringify(base));
    const client = cliClient([process.execPath, join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts"), "provider", "serve", "ssh"], { env: { ...process.env, HANGAR_SSH_CONFIG: configFile }, timeoutMs: 120_000 });
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/busybox" } });
    const results = await runConformance(client, { spec, runtimes: [{ name: "echo" }], checkConnect, timeoutMs: 60_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("passes cross-provider conformance against the memory provider: a move away and back under its own id", async () => {
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/busybox" } });
    const results = await runCrossProviderConformance(inProcessClient(sshProvider(base, { logger })), inProcessClient(memoryProvider({ readyAfterMs: 0 })), {
      spec,
      runtimes: [{ name: "echo" }],
      timeoutMs: 60_000,
      checkPair: async ({ shared }) => expect(shared).toEqual([]),
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("meets the environment contract with the real bundle, checked from inside", async () => {
    // The hosts share this machine's Docker daemon, so a bundle built here is at the same path for them.
    const out = mkdtempSync(join(tmpdir(), "hangar-test-ssh-bundle-"));
    await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: out });
    const client = inProcessClient(sshProvider({ ...base, bundleDir: join(out, "opt", "hangar"), region: "eu-de" }, { logger }));
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev" } });
    const exec = async (envId: string, argv: string[]) => {
      const r = spawnSync("docker", ["exec", `${prefix}-${parseEnvId(envId)!.inner}`, ...argv], { encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout };
    };
    const results = await runContractConformance(client, { spec, exec, timeoutMs: 120_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);

    // No runtime but control: it starts, healthy, as the environment's user, and is the only endpoint.
    const { envId } = await client.call("create", { requestId: `${prefix}-control-only`, owner: "alice", spec, specHash: "sha256:e2e", runtimes: [] });
    let status = await client.call("status", { envId });
    for (let i = 0; i < 90 && !["ready", "failed"].includes(status.state); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      status = await client.call("status", { envId });
    }
    expect(status).toMatchObject({ state: "ready", running: [{ name: "control", kind: "ws", healthy: true }] });
    expect((await client.call("connect", { envId })).endpoints.map((e) => e.runtime)).toEqual(["control"]);
    const uid = await exec(envId, ["sh", "-c", 'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in *"$1$2"*) awk "/^Uid:/ {print \\$2}" $p/status;; esac; done | sort -u', "sh", "linux-x64/ha", "ngar environment control"]);
    expect(uid.stdout.trim()).toBe((await exec(envId, ["id", "-u", "dev"])).stdout.trim());
    await client.call("delete", { envId });
    rmSync(out, { recursive: true, force: true });
  }, 300_000);

  it("lists partially and refuses verbs on an unreachable host", async () => {
    const config = { ...base, hosts: [...base.hosts!, { name: "down", address: "127.0.0.1", port: 1, user: "root", bin: "docker" as const, publishHost: "127.0.0.1" }] };
    const client = inProcessClient(sshProvider(config, { logger }));
    expect(Array.isArray((await client.call("list", {})).items)).toBe(true);
    await expect(client.call("status", { envId: "env-down-0123456789ab" })).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
  });

  it("returns an ssh endpoint whose certificate the environment's sshd accepts", async () => {
    const caKey = join(dir, "ca");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", caKey]);
    const client = inProcessClient(sshProvider({ ...base, bundleDir: sshdBundle, caKey }, { logger }));
    const spec = { image: HOST_IMAGE, remoteUser: "dev", customizations: { hangar: { schemaVersion: 1 as const } } };
    const { envId } = await client.call("create", { requestId: `${prefix}-sshd`, owner: "alice", spec, specHash: "sha256:e2e", runtimes: [{ name: "sshd" }] });
    await waitForState(client, envId, ["ready"], { timeoutMs: 60_000 });
    const { endpoints } = await client.call("connect", { envId });
    const ep = endpoints.find((e) => e.kind === "ssh");
    if (ep?.kind !== "ssh") throw new Error(`no ssh endpoint in ${JSON.stringify(endpoints)}`);
    expect(ep).toMatchObject({ runtime: "sshd", host: "127.0.0.1", user: "dev" });

    const key = join(dir, "env-key");
    writeFileSync(key, ep.credential.privateKey!);
    chmodSync(key, 0o600);
    writeFileSync(`${key}-cert.pub`, `${ep.credential.value}\n`);
    writeFileSync(join(dir, "env-known-hosts"), `[${ep.host}]:${ep.port} ${ep.hostKey}\n`);
    const login = (extra: string[]) =>
      spawnSync("ssh", [
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${join(dir, "env-known-hosts")}`,
        "-o", "IdentitiesOnly=yes", "-i", key, ...extra, "-p", String(ep.port), `${ep.user}@${ep.host}`, "whoami",
      ], { encoding: "utf8", timeout: 30_000 });
    const withCert = login(["-o", `CertificateFile=${key}-cert.pub`]);
    expect(withCert.stderr).toBe("");
    expect(withCert.stdout.trim()).toBe("dev");
    rmSync(`${key}-cert.pub`);
    expect(login(["-o", "CertificateFile=/dev/null"]).status).not.toBe(0);
    await client.call("delete", { envId });
  });
});
