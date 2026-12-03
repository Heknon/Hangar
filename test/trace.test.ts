import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { otlpCollector, type CollectedSpan } from "../packages/telemetry/src/testing.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";

/**
 * One trace from a broker API request through to the environment's bootstrap steps, with the real
 * processes: `hangar server start` and the docker provider (its CLI, and `--serve` over HTTP) export to a
 * fake OTLP collector through OTEL_EXPORTER_OTLP_ENDPOINT, and the environment's bootstrap through
 * `telemetry.environmentEndpoint`, which it reaches on Docker's bridge.
 */

const ROOT = resolve(import.meta.dirname, "..");
const PREFIX = `hangar-test-trace-${process.pid}`;
const POSTGRES = `hangar-test-trace-pg-${process.pid}`;
const TOKEN = "trace-token-0123456789abcdef";
const PROVIDER_TOKEN = "trace-provider-token-0123456789";

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const bridge = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";

let dir = "";
let brokerUrl = "";
const processes: ChildProcess[] = [];
/** Started while the tests are collected, since whether a container reaches it decides which of them run. */
const collector = dockerOk && bridge ? await otlpCollector("0.0.0.0") : undefined;
/**
 * Whether a container can reach the collector on the host; without that there is no bootstrap trace to follow.
 * Asynchronously: the collector answering the probe runs in this process.
 */
const reachable =
  !!collector &&
  (await new Promise<boolean>((done) => {
    const probe = spawn("docker", ["run", "--rm", "mirror.gcr.io/library/busybox:1.36", "wget", "-q", "-Y", "off", "-T", "5", "-O", "/dev/null", `http://${bridge}:${collector.port}/healthz`], { stdio: "ignore" });
    probe.on("error", () => done(false));
    probe.on("close", (code) => done(code === 0));
  }));

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const start = (args: string[], env: NodeJS.ProcessEnv) => {
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "ignore", "inherit"] });
  processes.push(child);
};

describe.skipIf(!dockerOk || !bridge)("one trace from the API to a bootstrap step", () => {
  beforeAll(async () => {
    if (!reachable || !collector) return;
    dir = mkdtempSync(join(tmpdir(), "hangar-trace-"));
    const [databaseUrl] = await Promise.all([startPostgresContainer(POSTGRES), buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })]);
    const [port, providerPort] = [await freePort(), await freePort()];
    brokerUrl = `http://127.0.0.1:${port}`;
    const dockerEnv = { HANGAR_DOCKER_BUNDLE_DIR: join(dir, "bundle", "opt", "hangar"), HANGAR_DOCKER_NAME_PREFIX: PREFIX, HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }), PATH: process.env.PATH ?? "" };
    writeFileSync(
      join(dir, "broker.yaml"),
      JSON.stringify({
        instanceName: "trace",
        publicUrl: brokerUrl,
        gatewayUrl: "ws://127.0.0.1:1",
        allowSharedHost: true,
        listen: { host: "127.0.0.1", port },
        dataDir: join(dir, "data"),
        database: { url: databaseUrl },
        auth: { tokens: { [TOKEN]: { user: "alice" } } },
        defaultTemplate: "plain",
        providers: {
          docker: { cli: [process.execPath, join(ROOT, "apps/cli/src/bin.ts"), "provider", "serve", "docker"], env: dockerEnv },
          "docker-http": { http: `http://127.0.0.1:${providerPort}`, token: PROVIDER_TOKEN },
        },
        defaultProvider: "docker",
        templates: join(dir, "templates"),
        gatewaySecret: "trace-gateway-secret-0123456789",
        telemetry: { environmentEndpoint: `http://${bridge}:${collector.port}` },
      }),
    );
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates/plain.jsonc"), JSON.stringify({ image: "mirror.gcr.io/library/debian:bookworm-slim" }));
    const otel = { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url };
    // The CLI provider inherits the broker's environment, endpoint included; the HTTP provider is a server of its own.
    start([join(ROOT, "apps/cli/src/bin.ts"), "server", "start", "--config", join(dir, "broker.yaml")], { ...process.env, ...otel });
    start([join(ROOT, "apps/cli/src/bin.ts"), "provider", "serve", "docker", "--serve", String(providerPort), "--token", PROVIDER_TOKEN], { ...process.env, ...dockerEnv, HANGAR_DOCKER_NAME_PREFIX: `${PREFIX}-http`, ...otel });
    await until("the broker", async () => ((await fetch(`${brokerUrl}/readyz`).then((r) => r.ok, () => false)) ? true : undefined), 60_000);
  }, 300_000);

  afterAll(async () => {
    for (const child of processes) child.kill("SIGTERM");
    const list = (...args: string[]) => spawnSync("docker", [...args, "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    const containers = list("ps", "-aq");
    if (containers.length) spawnSync("docker", ["rm", "-fv", ...containers]);
    const volumes = list("volume", "ls", "-q");
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes]);
    spawnSync("docker", ["rm", "-fv", POSTGRES]);
    await collector?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** Creates an environment on `provider` with a caller's traceparent and returns that trace's spans once the bootstrap's are in. */
  async function traced(provider: string, trace: string, caller: string) {
    const created = await fetch(`${brokerUrl}/v1/environments`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", traceparent: `00-${trace}-${caller}-01` },
      body: JSON.stringify({ runtimes: ["echo"], provider }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const { envId } = (await created.json()) as { envId: string };
    await until("the environment to be ready", async () => {
      const env = (await (await fetch(`${brokerUrl}/v1/environments/${envId}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { state: string; message?: string };
      if (env.state === "failed") throw new Error(`environment failed: ${env.message}`);
      return env.state === "ready" ? env : undefined;
    }, 180_000);
    // Each process exports in its own batches, and a span can come in a later batch than its children: wait for
    // every span the checks below look up. A provider serving HTTP stays up, so its batch can come after the
    // bootstrap's.
    const spans = await until(
      "the broker's, the provider's and the bootstrap's spans",
      () => {
        const inTrace = collector!.spans.filter((span) => span.traceId === trace);
        const has = (service: string, name: string) => inTrace.some((span) => span.service === service && span.name === name);
        const all = [["hangar-broker", "POST /v1/environments"], ["hangar-broker", "provider create"], ["hangar-provider-docker", "serve create"], ["hangar-bundle", "bootstrap"]] as const;
        return all.every(([service, name]) => has(service, name)) ? inTrace : undefined;
      },
      60_000,
    );
    const one = (service: string, name: string): CollectedSpan => {
      const found = spans.find((span) => span.service === service && span.name === name);
      expect(found, `${service} ${name} in ${JSON.stringify(spans.map((s) => `${s.service}:${s.name}`))}`).toBeDefined();
      return found!;
    };
    /** Whether `span` descends from `ancestor` through its parents. */
    const descends = (span: CollectedSpan, ancestor: CollectedSpan): boolean => {
      for (let current: CollectedSpan | undefined = span; current; current = spans.find((each) => each.spanId === current!.parentSpanId)) if (current.parentSpanId === ancestor.spanId) return true;
      return false;
    };
    return { envId, spans, one, descends };
  }

  // Both skipped when a container cannot reach the collector on Docker's bridge: there is no bootstrap trace to follow.
  it.skipIf(!reachable)("links the API request, the CLI provider process and every bootstrap step in the caller's trace", async () => {
    const { envId, spans, one, descends } = await traced("docker", "5bf92f3577b34da6a3ce929d0e0e4736", "10f067aa0ba902b7");
    const api = one("hangar-broker", "POST /v1/environments");
    const call = one("hangar-broker", "provider create");
    const provider = one("hangar-provider-docker", "serve create");
    const bootstrap = one("hangar-bundle", "bootstrap");
    expect(api.parentSpanId).toBe("10f067aa0ba902b7");
    expect(descends(call, api)).toBe(true);
    expect(call.attributes["hangar.provider.transport"]).toBe("cli");
    expect(provider.parentSpanId).toBe(call.spanId);
    expect(bootstrap.parentSpanId).toBe(provider.spanId);
    expect(bootstrap.attributes["hangar.env_id"]).toBe(envId);
    const steps = spans.filter((span) => span.parentSpanId === bootstrap.spanId).map((span) => span.name);
    expect(steps).toEqual(expect.arrayContaining(["bootstrap inputs", "bootstrap secrets", "bootstrap user", "bootstrap components", "bootstrap clone", "bootstrap runtimes"]));
    expect(spans.some((span) => span.service === "hangar-broker" && span.name.startsWith("db ") && descends(span, api))).toBe(true);
  }, 300_000);

  it.skipIf(!reachable)("does the same through an HTTP provider", async () => {
    const { one, descends } = await traced("docker-http", "6cf92f3577b34da6a3ce929d0e0e4736", "20f067aa0ba902b7");
    const api = one("hangar-broker", "POST /v1/environments");
    const call = one("hangar-broker", "provider create");
    const provider = one("hangar-provider-docker", "serve create");
    const bootstrap = one("hangar-bundle", "bootstrap");
    expect(descends(call, api)).toBe(true);
    expect(call.attributes["hangar.provider.transport"]).toBe("http");
    expect(provider.parentSpanId).toBe(call.spanId);
    expect(bootstrap.parentSpanId).toBe(provider.spanId);
  }, 300_000);
});
