import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { HangarError } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { containerName, LABEL, type Inspect, type Runner } from "@hangar/provider-docker";
import { certArgs, configFromArgs, issueCert, outerId, parseConfig, parseEnvId, shellQuote, sshArgv, sshProvider, sshRunner, USER_CA_ENV, type SshHost } from "./index.ts";
import { silentLogger } from "@hangar/telemetry";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

interface FakeContainer {
  name: string;
  labels: Record<string, string>;
  env: string[];
  status: string;
  ports: number[];
}

/** Enough of a docker CLI per host to drive the provider; `down` makes the host unreachable. */
function fakeHost(name: string) {
  const containers = new Map<string, FakeContainer>();
  const state = { down: false, calls: [] as string[][], arch: "x86_64", daemonDown: false, inspectsBeforeDown: Infinity };
  const runner: Runner = async (argv) => {
    if (state.down) throw new HangarError("backend_unavailable", `host ${name} is unreachable`);
    state.calls.push(argv);
    const [cmd, ...rest] = argv;
    const value = (flag: string) => rest.flatMap((a, i) => (a === flag ? [rest[i + 1]!] : []));
    switch (cmd) {
      case "image":
      case "run":
      case "volume":
        return ok("sha256:abc\n");
      case "create": {
        const n = value("--name")[0]!;
        const labels = Object.fromEntries(value("--label").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
        containers.set(n, { name: n, labels, env: value("-e"), status: "created", ports: value("-p").map((p) => Number(p.split(":").at(-1))) });
        return ok(n);
      }
      case "info":
        return ok(`${state.arch}\n`);
      case "start":
        containers.get(rest[0]!)!.status = "running";
        return ok();
      case "stop":
        containers.get(rest.at(-1)!)!.status = "exited";
        return ok();
      case "rm":
        containers.delete(rest.at(-1)!);
        return ok();
      case "exec": {
        const script = rest.at(-1) ?? "";
        if (script.includes("bootstrap.json")) return ok('{"state":"ready","log":[],"runtimes":[],"updatedAt":"2026-01-01T00:00:00Z"}');
        if (script.includes("hostkey")) return ok('{"name":"sshd","version":"1","kind":"ssh","port":2222}\n--- hostkey\nssh-ed25519 AAAAhostkey root@env\n');
        return ok();
      }
      case "ps": {
        const filters = value("--filter").map((f) => f.replace(/^label=/, ""));
        const match = [...containers.values()].filter((c) =>
          filters.every((f) => (f.includes("=") ? c.labels[f.slice(0, f.indexOf("="))] === f.slice(f.indexOf("=") + 1) : f in c.labels)),
        );
        return ok(match.map((c) => c.name).join("\n"));
      }
      case "inspect": {
        if (state.daemonDown || state.inspectsBeforeDown-- <= 0) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
        const found = rest.filter((n) => containers.has(n)).map((n): Inspect => {
          const c = containers.get(n)!;
          return {
            Name: `/${c.name}`,
            Created: "2026-01-01T00:00:00Z",
            State: { Status: c.status, ExitCode: 0, StartedAt: "2026-01-02T00:00:00Z", FinishedAt: "0001-01-01T00:00:00Z" },
            Config: { Labels: c.labels },
            NetworkSettings: { Ports: Object.fromEntries(c.ports.map((p) => [`${p}/tcp`, [{ HostIp: "0.0.0.0", HostPort: String(40000 + p) }]])) },
          };
        });
        return found.length ? ok(JSON.stringify(found)) : { code: 1, stdout: "[]", stderr: "Error: No such container" };
      }
      default:
        return { code: 1, stdout: "", stderr: `fake: unhandled ${argv.join(" ")}` };
    }
  };
  return { containers, state, runner };
}

const host = (name: string, extra: Partial<SshHost> = {}) => ({ name, address: `${name}.internal`, user: "hangar", publishHost: `${name}.lan`, ...extra });
const spec = { image: "img", customizations: { hangar: { schemaVersion: 1 as const } } };

function setup(hostsExtra: Partial<SshHost>[] = [{}, {}], extra: object = {}) {
  const fakes = new Map(hostsExtra.map((_, i) => [`h${i}`, fakeHost(`h${i}`)]));
  const provider = sshProvider(
    { hosts: hostsExtra.map((e, i) => host(`h${i}`, e)), bundleDir: "/opt/b", knownHostsFile: "/kh", ...extra },
    { runnerFor: (h) => fakes.get(h.name)!.runner, logger: silentLogger },
  );
  return { fakes, client: inProcessClient(provider) };
}

let n = 0;
const create = (patch: object = {}) => ({ requestId: `r${n++}`, owner: "alice", spec, specHash: "sha256:x", runtimes: [{ name: "echo" }], ...patch });

describe("quoting and argv", () => {
  it("quotes arguments for the remote shell", () => {
    expect(shellQuote("ps")).toBe("ps");
    expect(shellQuote("label=dev.hangar.owner=alice")).toBe("label=dev.hangar.owner=alice");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("{{.Names}}")).toBe("'{{.Names}}'");
    expect(shellQuote("it's $(rm -rf /)")).toBe(`'it'\\''s $(rm -rf /)'`);
  });

  it("round-trips through a real POSIX shell", () => {
    const args = ["a b", "it's", "$HOME", "`x`", "\\n", "*", "--label=k={\"a\":1}", "", "ünï"];
    const out = execFileSync("sh", ["-c", `printf '%s\\0' ${args.map(shellQuote).join(" ")}`], { encoding: "utf8" });
    expect(out.split("\0").slice(0, -1)).toEqual(args);
  });

  it("builds a strict, multiplexed ssh argv", () => {
    const config = parseConfig({ hosts: [host("a", { port: 2200, identityFile: "/k" })], bundleDir: "/b", knownHostsFile: "/kh", controlDir: "/cm" });
    const argv = sshArgv(config.hosts[0]!, config, ["podman", "ps", "--format", "{{.Names}}"]);
    expect(argv).toEqual(expect.arrayContaining(["BatchMode=yes", "StrictHostKeyChecking=yes", "UserKnownHostsFile=/kh", "ControlMaster=auto", "ControlPath=/cm/%C", "-i", "/k"]));
    expect(argv.slice(-7, -2)).toEqual(["-p", "2200", "-l", "hangar", "--"]);
    expect(argv.slice(-2)).toEqual(["a.internal", "podman ps --format '{{.Names}}'"]);
  });

  it("maps ssh's own failures to backend_unavailable and passes stdin through", async () => {
    const config = parseConfig({ hosts: [host("a")], bundleDir: "/b", knownHostsFile: "/kh", controlPersistSec: 0 });
    const seen: (string | undefined)[] = [];
    const exec: Runner = async (argv, opts) => {
      seen.push(opts?.stdin);
      return argv.at(-1)!.includes("exec")
        ? { code: 255, stdout: "", stderr: "inner command exited 255" }
        : { code: 255, stdout: "", stderr: "ssh: connect to host a.internal port 22: Connection refused\n" };
    };
    const run = sshRunner(config.hosts[0]!, config, exec);
    await expect(run(["ps"])).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
    expect((await run(["exec", "-i", "c", "cat"], { stdin: "{}" })).code).toBe(255);
    expect(seen).toEqual([undefined, "{}"]);
  });
});

describe("config", () => {
  it("validates hosts and bundle", () => {
    expect(() => parseConfig({ hosts: [host("a")], knownHostsFile: "/kh" })).toThrow(/bundleDir or bundleImage/);
    expect(() => parseConfig({ hosts: [host("a"), host("a")], bundleDir: "/b", knownHostsFile: "/kh" })).toThrow(/unique/);
    expect(() => parseConfig({ hosts: [host("A-1")], bundleDir: "/b", knownHostsFile: "/kh" })).toThrow(/host names/);
    expect(parseConfig({ hosts: [host("a")], bundleDir: "/b", knownHostsFile: "/kh" }).hosts[0]).toMatchObject({ port: 22, bin: "podman" });
  });

  it("reads a YAML file and lets flags and env override it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-test-ssh-cfg-"));
    try {
      const file = join(dir, "ssh.yaml");
      writeFileSync(file, "hosts:\n  - { name: a, address: 10.0.0.1, user: hangar, publishHost: 10.0.0.1, bin: docker, maxEnvs: 3 }\nbundleDir: /opt/b\nknownHostsFile: /kh\n");
      const { config, positionals, serve } = configFromArgs(["--config", file, "--ca-key", "/ca", "status", "--serve", "7400"], { HANGAR_SSH_KNOWN_HOSTS: "/env-kh" });
      expect(config).toMatchObject({ bundleDir: "/opt/b", knownHostsFile: "/env-kh", caKey: "/ca", background: true, hosts: [{ name: "a", bin: "docker", maxEnvs: 3 }] });
      expect(positionals).toEqual(["status"]);
      expect(serve).toMatchObject({ port: 7400 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("envIds", () => {
  it("encode the host and round-trip", () => {
    const id = outerId("h1", "env-0123456789ab");
    expect(id).toBe("env-h1-0123456789ab");
    expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(id).not.toContain("--");
    expect(parseEnvId(id)).toEqual({ host: "h1", inner: "env-0123456789ab" });
    expect(parseEnvId("env-does-not-exist")).toBeUndefined();
    expect(parseEnvId("env-abc")).toBeUndefined();
  });
});

describe("ssh provider over fake hosts", () => {
  it("schedules on the emptiest host and routes later verbs by envId", async () => {
    const { fakes, client } = setup();
    const a = await client.call("create", create());
    const b = await client.call("create", create());
    const c = await client.call("create", create());
    expect([a.envId, b.envId, c.envId].map((id) => parseEnvId(id)!.host)).toEqual(["h0", "h1", "h0"]);
    expect(fakes.get("h0")!.containers.size).toBe(2);

    const status = await client.call("status", { envId: b.envId });
    expect(status).toMatchObject({ envId: b.envId, state: "ready", owner: "alice" });
    const before = fakes.get("h0")!.state.calls.length;
    await client.call("pause", { envId: b.envId });
    expect(fakes.get("h0")!.state.calls.length).toBe(before);
    expect((await client.call("status", { envId: b.envId })).state).toBe("paused");

    const { endpoints } = await client.call("connect", { envId: a.envId });
    expect(endpoints).toEqual([
      { runtime: "control", kind: "ws", url: "http://h0.lan:47022" },
      { runtime: "echo", kind: "ws", url: "http://h0.lan:48080" },
    ]);

    await client.call("delete", { envId: b.envId });
    await expect(client.call("status", { envId: b.envId })).rejects.toMatchObject({ code: "not_found" });
    await expect(client.call("status", { envId: "env-nohost-0123" })).rejects.toMatchObject({ code: "not_found" });
    expect(await client.call("delete", { envId: "env-nohost-0123" })).toEqual({ state: "deleted" });
    // A move here from another provider: its id names no host, so it is refused, saying why (next.md section 19).
    await expect(client.call("create", create({ envId: "env-0123456789ab" }))).rejects.toMatchObject({ code: "unsupported", message: expect.stringContaining("cannot take env-0123456789ab from another provider") });
  });

  it("is idempotent by requestId across hosts", async () => {
    const { fakes, client } = setup();
    await client.call("create", create());
    const req = create();
    const first = await client.call("create", req);
    expect(parseEnvId(first.envId)!.host).toBe("h1");
    // h1 now has more envs than h0, so a fresh schedule would pick h0.
    await client.call("create", create());
    await client.call("create", create());
    expect(fakes.get("h0")!.containers.size).toBe(2);
    const again = await client.call("create", req);
    expect(again.envId).toBe(first.envId);
    expect(fakes.get("h1")!.containers.size).toBe(2);
  });

  it("respects maxEnvs and returns quota_exceeded when every host is full", async () => {
    const { client } = setup([{ maxEnvs: 1 }, { maxEnvs: 1 }]);
    await client.call("create", create());
    await client.call("create", create());
    await expect(client.call("create", create())).rejects.toMatchObject({ code: "quota_exceeded" });
  });

  it("offers every host's architectures, and places an environment on a host that has the one it asks for", async () => {
    const { fakes, client } = setup([{}, {}, {}]);
    fakes.get("h0")!.state.arch = "aarch64";
    expect((await client.call("capabilities", {})).placement.arch.sort()).toEqual(["amd64", "arm64"]);
    const arm = (patch: object = {}) => create({ spec: { ...spec, customizations: { hangar: { ...spec.customizations.hangar, arch: "arm64" } } }, ...patch });
    // h0 fills up while the amd64 hosts stay empty: arm64 still goes there, amd64 never does.
    for (let i = 0; i < 3; i++) expect(parseEnvId((await client.call("create", arm())).envId)!.host).toBe("h0");
    const amd = await client.call("create", create({ spec: { ...spec, customizations: { hangar: { ...spec.customizations.hangar, arch: "amd64" } } } }));
    expect(parseEnvId(amd.envId)!.host).not.toBe("h0");
    // Too full is quota_exceeded, not "no such architecture".
    const { fakes: small, client: full } = setup([{ maxEnvs: 1 }, {}]);
    small.get("h0")!.state.arch = "aarch64";
    await full.call("create", arm());
    await expect(full.call("create", arm())).rejects.toMatchObject({ code: "quota_exceeded" });
    // An architecture no host has is refused before anything is made.
    const { client: amdOnly } = setup();
    await expect(amdOnly.call("create", arm())).rejects.toMatchObject({ code: "unsupported_field", path: "customizations.hangar.arch" });
  });

  it("lists across hosts, skipping an unreachable one, whose verbs are backend_unavailable", async () => {
    const { fakes, client } = setup();
    const a = await client.call("create", create());
    const b = await client.call("create", create());
    expect((await client.call("list", { owner: "alice" })).items.map((s) => s.envId).sort()).toEqual([a.envId, b.envId].sort());
    fakes.get("h1")!.state.down = true;
    expect((await client.call("list", {})).items.map((s) => s.envId)).toEqual([a.envId]);
    await expect(client.call("status", { envId: b.envId })).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
    await expect(client.call("create", create())).rejects.toMatchObject({ code: "backend_unavailable" });
    expect((await client.call("status", { envId: a.envId })).state).toBe("ready");
  });

  it("says not_found only when Docker says no such container, never for a daemon that did not answer", async () => {
    const { fakes, client } = setup([{}]);
    const a = await client.call("create", create());
    fakes.get("h0")!.state.daemonDown = true;
    await expect(client.call("status", { envId: a.envId })).rejects.toMatchObject({ code: "backend_unavailable" });
    fakes.get("h0")!.state.daemonDown = false;
    fakes.get("h0")!.containers.clear();
    await expect(client.call("status", { envId: a.envId })).rejects.toMatchObject({ code: "not_found" });
    // The ssh layer's own inspect (connect reads the container's labels after Docker's connect did).
    const b = await client.call("create", create());
    fakes.get("h0")!.state.inspectsBeforeDown = 1;
    await expect(client.call("connect", { envId: b.envId })).rejects.toMatchObject({ code: "backend_unavailable" });
  });

  describe("with an ssh user CA", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-test-ssh-ca-"));
    const caKey = join(dir, "ca");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", caKey]);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("builds the signing command", () => {
      expect(certArgs({ caKey: "/ca", keyPath: "/t/k", identity: "env-a-1:alice", principal: "dev", validity: "+15m" })).toEqual([
        "-q", "-s", "/ca", "-I", "env-a-1:alice", "-n", "dev", "-V", "+15m",
        "-O", "no-agent-forwarding", "-O", "no-x11-forwarding", "-O", "no-user-rc", "/t/k.pub",
      ]);
    });

    it("passes the CA to the env and returns a signed ssh endpoint", async () => {
      const { fakes, client } = setup([{}], { caKey });
      expect((await client.call("capabilities", {})).connectKinds).toEqual(["ws", "ssh"]);
      const { envId } = await client.call("create", create({ spec: { ...spec, remoteUser: "dev" }, runtimes: [{ name: "sshd" }] }));
      const [container] = [...fakes.get("h0")!.containers.values()];
      const caPub = execFileSync("ssh-keygen", ["-y", "-f", caKey], { encoding: "utf8" }).trim();
      expect(container!.env).toContain(`${USER_CA_ENV}=${caPub}`);
      expect(container!.name).toBe(containerName("hangar", parseEnvId(envId)!.inner));
      expect(container!.labels[LABEL.runtimes]).toContain("sshd");

      const { endpoints } = await client.call("connect", { envId });
      const ssh = endpoints.find((e) => e.kind === "ssh");
      expect(ssh).toMatchObject({ runtime: "sshd", host: "h0.lan", port: 42222, user: "dev", hostKey: "ssh-ed25519 AAAAhostkey" });
      if (ssh?.kind !== "ssh") throw new Error("no ssh endpoint");
      expect(ssh.credential.privateKey).toContain("OPENSSH PRIVATE KEY");
      expect(Date.parse(ssh.credential.expiresAt!) - Date.now()).toBeGreaterThan(14 * 60_000);
      const certFile = join(dir, "cert.pub");
      writeFileSync(certFile, ssh.credential.value ?? "");
      const info = execFileSync("ssh-keygen", ["-L", "-f", certFile], { encoding: "utf8" });
      expect(info).toContain(`Key ID: "${envId}:alice"`);
      expect(info).toMatch(/Principals:\s+dev/);
      expect(info).not.toContain("permit-agent-forwarding");
      expect(info).toContain("permit-port-forwarding");
    });

    it("issues a fresh key per call", async () => {
      const a = await issueCert({ caKey, identity: "x", principal: "root" });
      const b = await issueCert({ caKey, identity: "x", principal: "root" });
      expect(a.privateKey).not.toBe(b.privateKey);
      expect(a.cert).toMatch(/^ssh-ed25519-cert-v01@openssh.com /);
    });
  });
});
