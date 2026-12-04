import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { ARCH_RETRY_MS, configFromArgs, createArgs, dockerProvider, inspectEvents, LABEL, mapState, parseConfig, type Inspect, type Runner } from "./index.ts";
import { silentLogger } from "@hangar/telemetry";
import { memoryTracing } from "@hangar/telemetry/testing";

interface FakeContainer {
  id: string;
  name: string;
  labels: Record<string, string>;
  status: string;
  exitCode: number;
  ports: number[];
  bootstrap?: string;
  argv: string[];
}

/** A tiny in-memory docker CLI: enough of create/start/inspect/ps/exec to drive the provider. */
function fakeDocker() {
  const containers = new Map<string, FakeContainer>();
  const calls: { argv: string[]; stdin?: string }[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  let ids = 0;
  /** A container by name or id, as docker takes either. */
  const byRef = (ref: string) => containers.get(ref) ?? [...containers.values()].find((c) => c.id === ref);
  const runner: Runner = async (argv, opts = {}) => {
    calls.push({ argv, ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }) });
    const [cmd, ...rest] = argv;
    const value = (flag: string) => rest.flatMap((a, i) => (a === flag ? [rest[i + 1]!] : []));
    switch (cmd) {
      case "image":
      case "pull":
      case "network":
        return ok("sha256:abcdef0123456789\n");
      case "run":
        return ok("");
      case "create": {
        const name = value("--name")[0]!;
        if (containers.has(name)) return { code: 1, stdout: "", stderr: "Conflict. The container name is already in use" };
        const labels = Object.fromEntries(value("--label").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
        const ports = value("-p").map((p) => Number(p.split(":").at(-1)));
        const id = `c0ffee${++ids}`;
        containers.set(name, { id, name, labels, status: "created", exitCode: 0, ports, argv });
        return ok(`${id}\n`);
      }
      case "start": {
        const c = byRef(rest[0]!);
        if (!c) return { code: 1, stdout: "", stderr: `Error: No such container: ${rest[0]}` };
        c.status = "running";
        return ok();
      }
      case "stop":
        Object.assign(byRef(rest.at(-1)!)!, { status: "exited", exitCode: 0 });
        return ok();
      case "rm": {
        const c = byRef(rest.at(-1)!);
        if (c) containers.delete(c.name);
        return ok();
      }
      case "volume":
      case "logs":
        return ok("last line\n");
      case "exec": {
        const c = byRef(rest[0] === "-i" ? rest[1]! : rest[0]!);
        if (rest.includes("cat") && rest.at(-1) === "/run/hangar/bootstrap.json") {
          return c?.bootstrap ? ok(c.bootstrap) : { code: 1, stdout: "", stderr: "No such file" };
        }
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
        const found = rest.filter((n) => containers.has(n)).map((n): Inspect => {
          const c = containers.get(n)!;
          return {
            Id: c.id,
            Name: `/${c.name}`,
            Created: "2026-01-01T00:00:00Z",
            State: { Status: c.status, ExitCode: c.exitCode, StartedAt: "2026-01-02T00:00:00.123456789Z", FinishedAt: "0001-01-01T00:00:00Z" },
            Config: { Labels: c.labels },
            NetworkSettings: { Ports: Object.fromEntries(c.ports.map((p) => [`${p}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(40000 + p) }]])), Networks: { bridge: { IPAddress: "172.17.0.9" } } },
          };
        });
        return found.length ? ok(JSON.stringify(found)) : { code: 1, stdout: "[]", stderr: "Error: No such container" };
      }
      default:
        return { code: 1, stdout: "", stderr: `fake docker: unhandled ${argv.join(" ")}` };
    }
  };
  return { runner, containers, calls };
}

const spec = { image: "mirror.gcr.io/library/busybox", workspaceFolder: "/workspaces/app", remoteUser: "dev", customizations: { hangar: {} } };
const createRequest = { requestId: "req-1", owner: "alice", spec, specHash: "sha256:abc", labels: { team: "a" }, runtimes: [{ name: "echo" }] };
const silent = { logger: silentLogger };

function setup(config: Parameters<typeof dockerProvider>[0] = {}) {
  const docker = fakeDocker();
  const client = inProcessClient(dockerProvider({ bundleDir: "/srv/bundle", ...config }, { runner: docker.runner, ...silent }));
  return { ...docker, client };
}

describe("createArgs", () => {
  const base = {
    envId: "env-abc",
    owner: "alice",
    requestId: "r",
    specHash: "sha256:abc",
    labels: {},
    runtimes: [{ name: "echo" }],
    createdAt: "2026-01-01T00:00:00.000Z",
    image: "img",
    bundle: ["--mount", "type=bind,src=/b,dst=/opt/hangar,readonly"],
    bundleComponents: [] as string[],
    network: undefined,
    published: [{ runtime: "echo", kind: "ws" as const, port: 8080 }],
    config: parseConfig({}),
  };

  it("hides the bundle's components no requested runtime needs", () => {
    const all = ["node", "t3", "claude-code", "codex", "opencode", "python", "uv"];
    const hidden = (runtimes: { name: string }[]) =>
      createArgs({ ...base, spec, runtimes, bundleComponents: all })
        .filter((arg) => arg.startsWith("type=tmpfs,dst=/opt/hangar/components/"))
        .map((arg) => arg.split("/").at(-1)!.split(",")[0]);
    expect(hidden([{ name: "echo" }])).toEqual(["node", "t3", "claude-code", "codex", "opencode"]);
    expect(hidden([{ name: "t3-server" }])).toEqual([]);
    expect(createArgs({ ...base, spec }).join(" ")).not.toContain("components/");
  });

  it("runs init as root with dropped capabilities, the bundle, tmpfs and both volumes", () => {
    const argv = createArgs({ ...base, spec });
    const joined = argv.join(" ");
    expect(argv.slice(0, 3)).toEqual(["create", "--name", "hangar-env-abc"]);
    expect(joined).toContain("--entrypoint /opt/hangar/bin/hangar --user 0:0");
    expect(joined).toContain("--security-opt no-new-privileges --cap-drop ALL");
    expect(argv.filter((_, i) => argv[i - 1] === "--cap-add")).toEqual(["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"]);
    expect(joined).toContain("--tmpfs /run/hangar:");
    expect(joined).toContain("--mount type=bind,src=/b,dst=/opt/hangar,readonly");
    expect(joined).toContain("-v hangar-env-abc-workspace:/workspaces/app");
    expect(joined).toContain("-v hangar-env-abc-home:/home/dev");
    expect(joined).toContain("-p 127.0.0.1::8080");
    expect(argv.slice(-3)).toEqual(["img", "environment", "boot"]);
  });

  it("maps resources, network and env, never publishes forwardPorts (previews are Hangar's), and never passes secret references", () => {
    const argv = createArgs({
      ...base,
      network: "none",
      spec: {
        image: "img",
        hostRequirements: { cpus: 2, memory: "4gb", storage: "100gb" },
        forwardPorts: [5432, "3000"],
        containerEnv: { PLAIN: "1", TOKEN: "${secret:llm-key}", GONE: null },
      },
    });
    const joined = argv.join(" ");
    expect(joined).toContain("--cpus 2 --memory 4000000000");
    expect(joined).toContain("--network none");
    expect(joined).not.toContain("::5432");
    expect(joined).not.toContain("::3000");
    expect(joined).toContain("-e PLAIN=1");
    const env = argv.filter((_, i) => argv[i - 1] === "-e");
    expect(env).toEqual(["HANGAR_HOME=/opt/hangar", "HANGAR_ENV_ID=env-abc", "PLAIN=1"]);
    expect(joined).toContain("-v hangar-env-abc-home:/root");
  });

  it("adds sshd capabilities only when sshd is requested", () => {
    const argv = createArgs({ ...base, spec, runtimes: [{ name: "sshd" }] });
    expect(argv).toContain("SYS_CHROOT");
    expect(createArgs({ ...base, spec })).not.toContain("SYS_CHROOT");
  });
});

describe("mapState", () => {
  const info = (Status: string, ExitCode = 0, extra: Partial<Inspect["State"]> = {}): Inspect => ({
    Name: "/hangar-env-x",
    Created: "",
    State: { Status, ExitCode, StartedAt: "", FinishedAt: "", ...extra },
    Config: { Labels: {} },
    NetworkSettings: { Ports: {} },
  });
  const report = (state: string, extra: object = {}) => ({ state, updatedAt: "2026-01-01T00:00:00Z", ...extra });

  it.each([
    ["created", info("created"), undefined, { state: "provisioning", phase: "container" }],
    ["start error", info("created", 0, { Error: "mount failed" }), undefined, { state: "failed", message: "mount failed", problem: expect.objectContaining({ code: "environment_crashed" }) }],
    ["running, no report yet", info("running"), undefined, { state: "bootstrapping", phase: "init" }],
    ["running step", info("running"), report("running", { step: "clone" }), { state: "bootstrapping", phase: "clone" }],
    ["ready", info("running"), report("ready"), { state: "ready", running: expect.any(Array) }],
    ["paused", info("exited", 0), undefined, { state: "paused" }],
    ["stop timeout", info("exited", 137), undefined, { state: "paused" }],
  ] as const)("%s", (_, inspect, bootstrap, expected) => {
    expect(mapState(inspect, bootstrap, undefined)).toEqual(expected);
  });

  it("reports bootstrap failures and unexpected exits with their logs", () => {
    const failed = mapState(info("running"), report("failed", { step: "clone", message: "auth", log: ["a", "b"] }), undefined);
    expect(failed).toMatchObject({ state: "failed", phase: "clone", message: "clone: auth\na\nb", problem: { code: "bootstrap_failed", retryable: false, phase: "bootstrap:clone" } });
    expect(mapState(info("exited", 1), undefined, "boom")).toMatchObject({
      state: "failed",
      message: "container exited with code 1\nboom",
      problem: { code: "environment_crashed", retryable: true, message: "The container exited with code 1" },
    });
    expect(mapState({ ...info("exited", 137, { OOMKilled: true }), HostConfig: { Memory: 8e9 } }, undefined, undefined).problem).toMatchObject({
      code: "out_of_memory",
      message: "Ran out of memory (limit 8000 MB)",
      retryable: false,
      detail: "OOMKilled",
    });
    expect(mapState(info("exited", 1), undefined, "write /workspace/x: no space left on device").problem?.code).toBe("out_of_disk");
    expect(mapState(info("exited", 137, { OOMKilled: true }), undefined, undefined).state).toBe("failed");
    expect(inspectEvents(info("exited", 137, { OOMKilled: true, Error: "x" })).map((e) => [e.reason, e.object])).toEqual([
      ["OOMKilled", "Container/hangar-env-x"],
      ["Error", "Container/hangar-env-x"],
    ]);
  });

  it("reports ready with an unhealthy runtime as degraded, naming it and its last error", () => {
    const runtimes = [
      { name: "t3-server", version: "1", kind: "ws", port: 3773, healthy: false, error: "Error: EADDRINUSE" },
      { name: "sshd", version: "1", kind: "ssh", port: 2222, healthy: true },
    ];
    expect(mapState(info("running"), report("ready", { runtimes }), undefined)).toEqual({
      state: "ready",
      phase: "degraded",
      message: "unhealthy runtime: t3-server (Error: EADDRINUSE)",
      problem: { code: "runtime_crashed", message: "t3-server keeps exiting: Error: EADDRINUSE", retryable: true, phase: "runtime:t3-server", since: "2026-01-01T00:00:00Z", detail: "Error: EADDRINUSE" },
      running: [
        { name: "t3-server", kind: "ws", healthy: false, error: "Error: EADDRINUSE" },
        { name: "sshd", kind: "ssh", healthy: true },
      ],
    });
  });

  it("carries the runtimes that started and those skipped, with why", () => {
    const skipped = [{ name: "sshd", reason: "it needs root, and this environment's entrypoint runs as uid 1000" }];
    expect(mapState(info("running"), report("ready", { runtimes: [{ name: "control", version: "0.1.0", kind: "ws", port: 7681, healthy: true }], skipped }), undefined)).toEqual({
      state: "ready",
      running: [{ name: "control", kind: "ws", healthy: true }],
      skipped,
    });
  });
});

describe("docker provider with a fake runner", () => {
  it("creates, writes inputs with secrets only on stdin, and round-trips status from labels", async () => {
    const { client, calls, containers } = setup();
    const secretSpec = { ...spec, customizations: { hangar: { secrets: ["llm-key"] } } };
    const { envId, state } = await client.call("create", { ...createRequest, spec: secretSpec, secrets: { "llm-key": "sk-very-secret" } });
    expect(envId).toMatch(/^env-[0-9a-f]{12}$/);
    expect(state).toBe("bootstrapping");

    const write = calls.find((c) => c.argv[0] === "exec" && c.argv[1] === "-i")!;
    expect(write.argv.join(" ")).toContain("umask 077");
    expect(JSON.parse(write.stdin!)).toMatchObject({ envId, owner: "alice", runtimes: [{ name: "echo" }], secrets: { "llm-key": "sk-very-secret" } });
    for (const call of calls) expect(call.argv.join(" ")).not.toContain("sk-very-secret");

    const container = containers.get(`hangar-${envId}`)!;
    expect(container.labels[LABEL.requestId]).toBe("req-1");
    container.bootstrap = JSON.stringify({ state: "ready", updatedAt: "2026-01-01T00:00:00Z" });
    const status = await client.call("status", { envId });
    expect(status).toMatchObject({ envId, owner: "alice", state: "ready", specHash: "sha256:abc", labels: { team: "a" }, runtimes: [{ name: "echo" }] });
    expect(status.lastActiveAt).toBe("2026-01-02T00:00:00.123Z");

    expect((await client.call("connect", { envId })).endpoints).toEqual([
      { runtime: "control", kind: "ws", url: "http://127.0.0.1:47022" },
      { runtime: "echo", kind: "ws", url: "http://127.0.0.1:48080" },
    ]);
    expect((await client.call("list", { owner: "alice", labels: { team: "a" } })).items.map((i) => i.envId)).toEqual([envId]);
    expect((await client.call("list", { labels: { team: "b" } })).items).toEqual([]);
  });

  it("says which private network its containers share, and gives the control runtime's address on it (next.md section 19)", async () => {
    expect((await setup().client.call("capabilities", {})).network).toBeUndefined();
    const { client, containers } = setup({ directNetwork: "host-1" });
    expect((await client.call("capabilities", {})).network).toEqual({ direct: ["host-1"] });
    const { envId } = await client.call("create", createRequest);
    containers.get(`hangar-${envId}`)!.bootstrap = JSON.stringify({ state: "ready", updatedAt: "2026-01-01T00:00:00Z" });
    expect((await client.call("connect", { envId })).endpoints).toEqual([
      { runtime: "control", kind: "ws", url: "http://127.0.0.1:47022", direct: ["ws://172.17.0.9:7022/"] },
      { runtime: "echo", kind: "ws", url: "http://127.0.0.1:48080" },
    ]);
  });

  it("reports a busy runtime's activeAt as lastActiveAt, and diagnostics only when unhealthy", async () => {
    const { client, containers } = setup();
    const { envId } = await client.call("create", createRequest);
    const container = containers.get(`hangar-${envId}`)!;
    container.bootstrap = JSON.stringify({ state: "ready", activeAt: "2026-01-05T00:00:00.000Z", runtimes: [{ name: "echo", version: "1", kind: "ws", healthy: true }], updatedAt: "x" });
    const healthy = await client.call("status", { envId });
    expect(healthy.lastActiveAt).toBe("2026-01-05T00:00:00.000Z");
    expect(healthy.diagnostics).toBeUndefined();

    container.bootstrap = JSON.stringify({ state: "ready", activeAt: "2026-01-01T00:00:00.000Z", runtimes: [{ name: "echo", version: "1", kind: "ws", healthy: false, error: "boom" }], updatedAt: "x" });
    const degraded = await client.call("status", { envId });
    expect(degraded).toMatchObject({ state: "ready", phase: "degraded", message: "unhealthy runtime: echo (boom)" });
    expect(degraded.lastActiveAt).toBe("2026-01-02T00:00:00.123Z");
    expect(degraded.diagnostics).toEqual({ events: [], logs: [{ source: `hangar-${envId}/boot`, lines: ["last line"] }] });

    Object.assign(container, { status: "exited", exitCode: 1 });
    const failed = await client.call("status", { envId });
    expect(failed).toMatchObject({ state: "failed", message: "container exited with code 1\nlast line" });
    expect(failed.diagnostics?.logs[0]!.lines).toEqual(["last line"]);
  });

  it("refuses Docker's host network, which publishes no ports for control or any ws runtime, before touching Docker", async () => {
    const { client, calls } = setup({ networks: { open: "host", lan: "bridge" } });
    const onHost = { ...createRequest, spec: { ...spec, customizations: { hangar: { network: "open" } } }, runtimes: [{ name: "t3-server" }] };
    await expect(client.call("create", onHost)).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringMatching(/network profile open is Docker's host network.*t3-server.*bridge/) });
    expect(calls.filter((call) => ["create", "run"].includes(call.argv[0]!))).toEqual([]);
    // Every environment runs control, a ws runtime, so even one asking for sshd alone is refused there; on a bridge profile it is fine.
    await expect(client.call("create", { ...onHost, requestId: "req-2", runtimes: [{ name: "sshd" }] })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringMatching(/so control would have no endpoint/) });
    await expect(client.call("create", { ...onHost, requestId: "req-3", spec: { ...spec, customizations: { hangar: { network: "lan" } } } })).resolves.toMatchObject({ envId: expect.any(String) });
  });

  it("reports an unreachable daemon as backend_unavailable", async () => {
    const down = dockerProvider({ bundleDir: "/b" }, { ...silent, runner: async () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }) });
    await expect(inProcessClient(down).call("status", { envId: "env-abc" })).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
  });

  it("keeps an untrusted host's output out of its errors, classifying them all the same (quietOutput)", async () => {
    const said = "permission denied for alice@example.org with s3cr3t-value";
    const failing = (quietOutput: boolean, stderr: string) => inProcessClient(dockerProvider({ bundleDir: "/b" }, { ...silent, quietOutput, runner: async () => ({ code: 1, stdout: "", stderr }) }));
    await expect(failing(false, said).call("status", { envId: "env-abc" })).rejects.toMatchObject({ message: expect.stringContaining("s3cr3t-value") });
    const quiet = await failing(true, said).call("status", { envId: "env-abc" }).catch((e: Error) => e);
    expect(quiet).toMatchObject({ code: "internal", message: "docker inspect failed (exit 1)" });
    const down = await failing(true, `Cannot connect to the Docker daemon (${said})`).call("status", { envId: "env-abc" }).catch((e: Error) => e);
    expect(down).toMatchObject({ code: "backend_unavailable", message: "docker inspect: the docker daemon cannot be reached" });
  });

  it("is idempotent by requestId and does not create twice", async () => {
    const { client, calls } = setup();
    const first = await client.call("create", createRequest);
    const second = await client.call("create", createRequest);
    expect(second.envId).toBe(first.envId);
    expect(calls.filter((c) => c.argv[0] === "create")).toHaveLength(1);
    const other = await client.call("create", { ...createRequest, owner: "bob" });
    expect(other.envId).not.toBe(first.envId);
  });

  it("takes an envId another provider gave, the ssh provider's env-<host>-<id> too, as its capabilities say (review round 2)", async () => {
    const { client, containers } = setup();
    expect((await client.call("capabilities", {})).envIds).toEqual({ hosted: true, maxLength: 57 });
    for (const envId of ["env-0123456789ab", "env-h0-abc1", "env-hhhhhhhhhhhhhhhhhhhh-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
      expect((await client.call("create", { ...createRequest, requestId: `moved-${envId}`, envId })).envId).toBe(envId);
      expect(containers.has(`hangar-${envId}`)).toBe(true);
      expect((await client.call("status", { envId })).envId).toBe(envId);
    }
    for (const envId of ["env-hhhhhhhhhhhhhhhhhhhh-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaax", "env-a-b-c", "env-Upper"]) {
      await expect(client.call("create", { ...createRequest, requestId: `bad-${envId}`, envId })).rejects.toMatchObject({ code: "invalid_spec" });
    }
  });

  it("start after stop needs secrets when the spec declares them", async () => {
    const { client, calls } = setup();
    const secretSpec = { ...spec, customizations: { hangar: { secrets: ["llm-key"] } } };
    const { envId } = await client.call("create", { ...createRequest, spec: secretSpec, secrets: { "llm-key": "v1" } });
    await client.call("pause", { envId });
    expect((await client.call("status", { envId })).state).toBe("paused");
    await expect(client.call("resume", { envId })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("start needs secrets") });
    await client.call("resume", { envId, secrets: { "llm-key": "v2" } });
    expect(JSON.parse(calls.filter((c) => c.stdin).at(-1)!.stdin!).secrets).toEqual({ "llm-key": "v2" });
  });

  it("copies the assertion config into inputs.json on create and start, never into labels", async () => {
    const { client, calls, containers } = setup();
    const assertion = { issuer: "https://hangar.internal", jwksUrl: "https://hangar.internal/.well-known/jwks.json" };
    const { envId } = await client.call("create", { ...createRequest, assertion });
    const inputs = () => JSON.parse(calls.filter((c) => c.stdin).at(-1)!.stdin!);
    expect(inputs().assertion).toEqual(assertion);
    expect(JSON.stringify(containers.get(`hangar-${envId}`)!.labels)).not.toContain("jwks");
    await client.call("pause", { envId });
    await client.call("resume", { envId });
    expect(inputs()).not.toHaveProperty("assertion");
    await client.call("pause", { envId });
    await client.call("resume", { envId, assertion });
    expect(inputs().assertion).toEqual(assertion);
  });

  it("puts the trace context into inputs.json under the provider's own span, and drops it on a start without one", async () => {
    const { client, calls } = setup();
    const telemetry = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", otlpEndpoint: "http://otel.internal:4318" };
    const inputs = () => JSON.parse(calls.filter((c) => c.stdin).at(-1)!.stdin!);
    const tracing = memoryTracing();
    try {
      const { envId } = await client.call("create", { ...createRequest, telemetry });
      const written = inputs().telemetry;
      expect(written.otlpEndpoint).toBe(telemetry.otlpEndpoint);
      const create = (await tracing.spans()).find((span) => span.name === "serve create")!;
      expect(written.traceparent).toBe(`00-${create.spanContext().traceId}-${create.spanContext().spanId}-01`);
      await client.call("pause", { envId });
      await tracing.shutdown();
      await client.call("resume", { envId });
      expect(inputs()).not.toHaveProperty("telemetry");
    } finally {
      await tracing.shutdown();
    }
  });

  it("copies the environment's broker credential into inputs.json, never into labels", async () => {
    const { client, calls, containers } = setup();
    const { envId } = await client.call("create", { ...createRequest, hangar: { url: "https://hangar.internal", token: "hgv_one" } });
    const inputs = () => JSON.parse(calls.filter((c) => c.stdin).at(-1)!.stdin!);
    expect(inputs().hangar).toEqual({ url: "https://hangar.internal", token: "hgv_one" });
    expect(JSON.stringify(containers.get(`hangar-${envId}`)!.labels)).not.toContain("hgv_");
    await client.call("pause", { envId });
    await client.call("resume", { envId, hangar: { url: "https://hangar.internal", token: "hgv_two" } });
    expect(inputs().hangar.token).toBe("hgv_two");
  });

  it("keeps the create's context on a start that gives none, and each field a start does not give", async () => {
    const { client, calls } = setup();
    const inputs = () => JSON.parse(calls.filter((c) => c.stdin).at(-1)!.stdin!);
    const { envId } = await client.call("create", { ...createRequest, context: { name: "my-app", url: "https://hangar.internal" } });
    expect(inputs().context).toMatchObject({ name: "my-app", url: "https://hangar.internal" });
    await client.call("pause", { envId });
    await client.call("resume", { envId });
    expect(inputs().context).toMatchObject({ name: "my-app", url: "https://hangar.internal" });
    await client.call("pause", { envId });
    await client.call("resume", { envId, context: { name: "renamed" } });
    expect(inputs().context).toMatchObject({ name: "renamed", url: "https://hangar.internal" });
  });

  it("start without secrets works when none are declared", async () => {
    const { client } = setup();
    const { envId } = await client.call("create", createRequest);
    await client.call("pause", { envId });
    expect((await client.call("resume", { envId })).state).toBe("bootstrapping");
  });

  it("deletes the container and volumes unless keepDisk, and is idempotent", async () => {
    const { client, calls } = setup();
    const { envId } = await client.call("create", createRequest);
    await client.call("delete", { envId, keepDisk: true });
    expect(calls.some((c) => c.argv[0] === "volume")).toBe(false);
    await client.call("delete", { envId });
    expect(calls.at(-1)!.argv).toEqual(["volume", "rm", "-f", `hangar-${envId}-workspace`, `hangar-${envId}-home`]);
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    await expect(client.call("status", { envId: "../etc" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("bind-mounts a disk under volumeRoot, and never removes it", async () => {
    const { client, calls } = setup({ volumeRoot: "/var/lib/hangar/envs" });
    const { envId } = await client.call("create", createRequest);
    const argv = calls.find((c) => c.argv[0] === "create")!.argv;
    expect(argv).toContain(`/var/lib/hangar/envs/${envId}/workspace:/workspaces/app`);
    expect(argv).toContain(`/var/lib/hangar/envs/${envId}/home:/home/dev`);
    await client.call("delete", { envId });
    expect(calls.some((c) => c.argv[0] === "volume")).toBe(false);
  });

  it.each([
    ["mounts", { mounts: [] }, "mounts"],
    ["dockerComposeFile", { dockerComposeFile: "compose.yml" }, "dockerComposeFile"],
    ["runArgs by default", { runArgs: ["--shm-size=1g"] }, "runArgs"],
    ["features", { features: { "ghcr.io/devcontainers/features/node:1": {} } }, "features"],
    ["build without a build root", { image: undefined, build: { dockerfile: "Dockerfile" } }, "build"],
    ["unknown fields", { privileged: true }, "privileged"],
    ["GPUs", { hostRequirements: { gpu: true } }, "hostRequirements.gpu"],
  ])("refuses %s", async (_, patch, path) => {
    const { client, calls } = setup();
    await expect(client.call("create", { ...createRequest, spec: { ...spec, ...patch } })).rejects.toMatchObject({ code: "unsupported_field", path });
    expect(calls.some((c) => c.argv[0] === "create")).toBe(false);
  });

  it("refuses profiles missing from a configured network map, and ignores profiles when none are configured", async () => {
    const network = { customizations: { hangar: { network: "corp" } } };
    const configured = setup({ networks: { open: "bridge" } });
    await expect(configured.client.call("create", { ...createRequest, spec: { ...spec, ...network } })).rejects.toMatchObject({
      code: "unsupported_field",
      path: "customizations.hangar.network",
    });
    const unconfigured = setup();
    await unconfigured.client.call("create", { ...createRequest, spec: { ...spec, ...network } });
    expect(unconfigured.calls.find((c) => c.argv[0] === "create")?.argv.some((a) => a.startsWith("--network"))).toBe(false);
  });

  it("allows runArgs only from the allowlist and only as --flag=value", async () => {
    const { client, containers } = setup({ allowRunArgs: ["--shm-size"] });
    expect((await client.call("capabilities", {})).supportedFields).toContain("runArgs");
    await expect(client.call("create", { ...createRequest, spec: { ...spec, runArgs: ["--shm-size", "evil-image"] } })).rejects.toMatchObject({ path: "runArgs.1" });
    await expect(client.call("create", { ...createRequest, spec: { ...spec, runArgs: ["--privileged"] } })).rejects.toMatchObject({ path: "runArgs.0" });
    const { envId } = await client.call("create", { ...createRequest, spec: { ...spec, runArgs: ["--shm-size=1g"] } });
    const argv = containers.get(`hangar-${envId}`)!.argv;
    expect(argv.slice(-4)).toEqual(["--shm-size=1g", spec.image, "environment", "boot"]);
  });

  it("builds only inside the build root", async () => {
    const { client, calls } = setup({ buildRoot: "/srv/builds" });
    const build = { dockerfile: "app/Dockerfile", context: "app", args: { V: "1" } };
    await expect(client.call("create", { ...createRequest, spec: { ...spec, image: undefined, build: { dockerfile: "../x" } } })).rejects.toMatchObject({ code: "invalid_spec", path: "build.dockerfile" });
    calls.length = 0;
    await client.call("create", { ...createRequest, spec: { ...spec, image: undefined, build } });
    expect(calls.find((c) => c.argv[0] === "image")!.argv.at(-1)).toMatch(/^hangar-build:/);
  });

  it("uses a configured network profile and a bundle image volume", async () => {
    const { client, calls, containers } = setup({ bundleDir: undefined, bundleImage: "ghcr.io/x/bundle:1", networks: { locked: "hangar-locked" } });
    const { envId } = await client.call("create", { ...createRequest, spec: { ...spec, customizations: { hangar: { network: "locked" } } } });
    const argv = containers.get(`hangar-${envId}`)!.argv.join(" ");
    expect(argv).toContain("--network hangar-locked");
    expect(argv).toContain("-v hangar-bundle-abcdef012345:/opt/hangar:ro");
    const populate = calls.find((c) => c.argv[0] === "run" && c.argv.includes("hangar-bundle-abcdef012345:/dst"))!;
    expect(populate.argv.at(-1)).toContain("cp -a /opt/hangar/. /dst/");
  });

  it("says the provider is unavailable when its bundle image cannot be pulled, and the spec is wrong when its own image cannot", async () => {
    for (const [image, code] of [["ghcr.io/x/no-bundle:1", "backend_unavailable"], ["registry.internal/app:9", "invalid_spec"]] as const) {
      const docker = fakeDocker();
      const runner: Runner = async (argv, opts) => {
        if (argv[0] === "image" && argv.at(-1) === image) return { code: 1, stdout: "", stderr: "No such image" };
        if (argv[0] === "pull" && argv.at(-1) === image) return { code: 1, stdout: "", stderr: `Error response from daemon: manifest unknown: ${image}` };
        return docker.runner(argv, opts);
      };
      const bundle = image.includes("bundle") ? { bundleImage: image } : { bundleDir: "/b" };
      const client = inProcessClient(dockerProvider(bundle, { runner, ...silent }));
      const create = client.call("create", { ...createRequest, spec: { ...spec, ...(image.includes("bundle") ? {} : { image }) } });
      const error = (await create.catch((e: unknown) => e)) as { code: string; message: string };
      expect(error.code).toBe(code);
      // The operator's bundle image is named; a spec's own image is not, and the daemon's reason keeps its words.
      if (image.includes("bundle")) expect(error.message).toContain(image);
      else expect([error.message.includes("registry.internal/app"), error.message]).toEqual([false, "cannot pull the image: Error response from daemon: manifest unknown: the image"]);
    }
  });

  it("refuses to provision without a bundle", async () => {
    const { client } = setup({ bundleDir: undefined });
    await expect(client.call("create", createRequest)).rejects.toMatchObject({ code: "internal", message: expect.stringContaining("bundle") });
  });

  it("provisions in the background when long-lived", async () => {
    const docker = fakeDocker();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runner: Runner = async (argv, opts) => {
      if (argv[0] === "pull") await gate;
      return docker.runner(argv, opts);
    };
    const client = inProcessClient(dockerProvider({ bundleDir: "/b", background: true, pullPolicy: "always" }, { runner, ...silent }));
    const { envId, state } = await client.call("create", createRequest);
    expect(state).toBe("provisioning");
    expect(await client.call("status", { envId })).toMatchObject({ state: "provisioning", phase: "image", owner: "alice" });
    expect((await client.call("create", createRequest)).envId).toBe(envId);
    expect((await client.call("list", { owner: "alice" })).items).toHaveLength(1);
    await expect(client.call("pause", { envId })).rejects.toMatchObject({ code: "conflict" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await client.call("status", { envId })).state).toBe("bootstrapping");
  });

  it("cleans up a cancelled background create by its container's id, leaving a create that reused the envId alone", async () => {
    const docker = fakeDocker();
    let release = () => {};
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => (release = resolve));
    const runner: Runner = async (argv, opts) => {
      // The first create stalls between docker create and start.
      if (argv[0] === "start" && gate) {
        const held = gate;
        gate = undefined;
        await held;
      }
      return docker.runner(argv, opts);
    };
    const client = inProcessClient(dockerProvider({ bundleDir: "/b", background: true }, { runner, ...silent }));
    const { envId } = await client.call("create", { ...createRequest, requestId: "first" });
    for (let i = 0; i < 50 && !docker.containers.size; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    const first = docker.containers.get(`hangar-${envId}`)!.id;
    await client.call("delete", { envId });
    expect(docker.containers.size).toBe(0);

    await client.call("create", { ...createRequest, requestId: "second", envId });
    for (let i = 0; i < 50 && docker.containers.get(`hangar-${envId}`)?.status !== "running"; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    const second = docker.containers.get(`hangar-${envId}`)!;
    expect(second.id).not.toBe(first);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second create's container, volumes and status are untouched by the first's cleanup.
    expect(docker.containers.get(`hangar-${envId}`)).toMatchObject({ id: second.id, status: "running" });
    expect(docker.calls.filter((c) => c.argv[0] === "volume" && c.argv[1] === "rm")).toHaveLength(1);
    expect((await client.call("status", { envId })).state).not.toBe("deleted");
  });
});

describe("config", () => {
  it("reads flags over env and leaves the verb", () => {
    const { config, positionals, serve } = configFromArgs(["--bin", "podman", "status"], {
      HANGAR_DOCKER_BIN: "docker",
      HANGAR_DOCKER_BUNDLE_DIR: "/b",
      HANGAR_DOCKER_NETWORKS: '{"none":"none"}',
      HANGAR_DOCKER_ALLOW_RUN_ARGS: "--shm-size,--init",
    });
    expect(config).toMatchObject({ bin: "podman", bundleDir: "/b", networks: { none: "none" }, allowRunArgs: ["--shm-size", "--init"], background: false });
    expect(positionals).toEqual(["status"]);
    expect(serve).toBeUndefined();
    expect(configFromArgs(["--serve", "7000", "--token", "t"], {}).config.background).toBe(true);
    expect(() => parseConfig({ bundleDir: "/a", bundleImage: "b" })).toThrow(/not both/);
  });
});

describe("the host's architecture", () => {
  /** A CLI named `name` that logs its argv and answers `info --format <its field>` with what `answer` holds. */
  const fakeBin = (name: string, field: string) => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-test-bin-"));
    const bin = join(dir, name);
    writeFileSync(join(dir, "answer"), "");
    writeFileSync(
      bin,
      `#!/bin/sh\necho "$*" >> '${dir}/calls'\n[ "$1 $2 $3" = "info --format ${field}" ] || exit 2\nread -r answer < '${dir}/answer' || true\n[ -n "$answer" ] || { echo "cannot connect" >&2; exit 1; }\necho "$answer"\n`,
    );
    chmodSync(bin, 0o755);
    return { bin, answer: (text: string) => writeFileSync(join(dir, "answer"), `${text}\n`), calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
  };
  const arch = async (provider: ReturnType<typeof dockerProvider>) => (await inProcessClient(provider).call("capabilities", {})).placement.arch;

  it("asks podman for Host.Arch and docker for Architecture, as the contract's names", async () => {
    const podman = fakeBin("podman", "{{.Host.Arch}}");
    podman.answer("arm64");
    expect(await arch(dockerProvider({ bin: podman.bin }, { logger: silentLogger }))).toEqual(["arm64"]);
    const docker = fakeBin("docker", "{{.Architecture}}");
    docker.answer("x86_64");
    expect(await arch(dockerProvider({ bin: docker.bin }, { logger: silentLogger }))).toEqual(["amd64"]);
    docker.answer("aarch64");
    expect(await arch(dockerProvider({ bin: docker.bin }, { logger: silentLogger }))).toEqual(["arm64"]);
  });

  it("asks once, and again only a while after the daemon could not say", async () => {
    const podman = fakeBin("podman", "{{.Host.Arch}}");
    let now = 1_000_000;
    const provider = dockerProvider({ bin: podman.bin }, { logger: silentLogger, now: () => now });
    expect(await arch(provider)).toEqual([]);
    podman.answer("amd64");
    expect(await arch(provider)).toEqual([]);
    expect(podman.calls()).toHaveLength(1);
    now += ARCH_RETRY_MS + 1;
    expect(await arch(provider)).toEqual(["amd64"]);
    now += 10 * ARCH_RETRY_MS;
    expect(await arch(provider)).toEqual(["amd64"]);
    expect(podman.calls()).toHaveLength(2);
  });
});
