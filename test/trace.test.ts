import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { otlpCollector, type CollectedSpan } from "../packages/telemetry/src/testing.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";

/**
 * One trace from a broker API request through to the environment's bootstrap steps, with the real
 * processes: `hangar-broker serve` and the docker provider's CLI export to a fake OTLP collector through
 * OTEL_EXPORTER_OTLP_ENDPOINT, and the environment's bootstrap through `telemetry.environmentEndpoint`,
 * which it reaches on Docker's bridge.
 */

const ROOT = resolve(import.meta.dirname, "..");
const PREFIX = `hangar-test-trace-${process.pid}`;
const POSTGRES = `hangar-test-trace-pg-${process.pid}`;
const TOKEN = "trace-token-0123456789abcdef";
const TRACE = "5bf92f3577b34da6a3ce929d0e0e4736";
const CALLER = "10f067aa0ba902b7";

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const bridge = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";

let dir = "";
let brokerUrl = "";
let broker: ChildProcess | undefined;
let collector: Awaited<ReturnType<typeof otlpCollector>>;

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

describe.skipIf(!dockerOk || !bridge)("one trace from the API to a bootstrap step", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hangar-trace-"));
    collector = await otlpCollector("0.0.0.0");
    const [databaseUrl] = await Promise.all([startPostgresContainer(POSTGRES), buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })]);
    const port = await freePort();
    brokerUrl = `http://127.0.0.1:${port}`;
    writeFileSync(
      join(dir, "broker.yaml"),
      JSON.stringify({
        instanceName: "trace",
        publicUrl: brokerUrl,
        gatewayUrl: "ws://127.0.0.1:1",
        listen: { host: "127.0.0.1", port },
        dataDir: join(dir, "data"),
        database: { url: databaseUrl },
        auth: { tokens: { [TOKEN]: { user: "alice" } } },
        defaultTemplate: "plain",
        providers: {
          docker: {
            cli: [process.execPath, join(ROOT, "providers/docker/src/bin.ts")],
            env: { HANGAR_DOCKER_BUNDLE_DIR: join(dir, "bundle", "opt", "hangar"), HANGAR_DOCKER_NAME_PREFIX: PREFIX, HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }), PATH: process.env.PATH ?? "" },
          },
        },
        templates: join(dir, "templates"),
        gatewaySecret: "trace-gateway-secret-0123456789",
        telemetry: { environmentEndpoint: `http://${bridge}:${collector.port}` },
      }),
    );
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates/plain.jsonc"), JSON.stringify({ image: "mirror.gcr.io/library/debian:bookworm-slim" }));
    // The provider's CLI inherits the broker's environment, endpoint included.
    broker = spawn(process.execPath, [join(ROOT, "apps/broker/src/bin.ts"), "serve", "--config", join(dir, "broker.yaml")], {
      cwd: ROOT,
      env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
      stdio: ["ignore", "ignore", "inherit"],
    });
    await until("the broker", async () => ((await fetch(`${brokerUrl}/readyz`).then((r) => r.ok, () => false)) ? true : undefined), 60_000);
  }, 300_000);

  afterAll(async () => {
    broker?.kill("SIGTERM");
    const list = (...args: string[]) => spawnSync("docker", [...args, "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    const containers = list("ps", "-aq");
    if (containers.length) spawnSync("docker", ["rm", "-f", ...containers]);
    const volumes = list("volume", "ls", "-q");
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes]);
    spawnSync("docker", ["rm", "-f", POSTGRES]);
    await collector?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("links the API request, the provider process and every bootstrap step in the caller's trace", { timeout: 300_000 }, async () => {
    const created = await fetch(`${brokerUrl}/v1/environments`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", traceparent: `00-${TRACE}-${CALLER}-01` },
      body: JSON.stringify({ runtimes: ["echo"] }),
    });
    expect(created.status).toBe(202);
    const { envId } = (await created.json()) as { envId: string };
    await until("the environment to be ready", async () => {
      const env = (await (await fetch(`${brokerUrl}/v1/environments/${envId}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { state: string; message?: string };
      if (env.state === "failed") throw new Error(`environment failed: ${env.message}`);
      return env.state === "ready" ? env : undefined;
    }, 180_000);

    const spans = await until(
      "the bootstrap's spans",
      () => {
        const inTrace = collector.spans.filter((span) => span.traceId === TRACE);
        return inTrace.some((span) => span.name === "bootstrap") && inTrace.some((span) => span.name === "POST /v1/environments") ? inTrace : undefined;
      },
      60_000,
    );
    const one = (service: string, name: string): CollectedSpan => {
      const found = spans.find((span) => span.service === service && span.name === name);
      expect(found, `${service} ${name} in ${JSON.stringify(spans.map((s) => `${s.service}:${s.name}`))}`).toBeDefined();
      return found!;
    };
    const api = one("hangar-broker", "POST /v1/environments");
    const call = one("hangar-broker", "provider create");
    const provider = one("hangar-provider-docker", "docker create");
    const bootstrap = one("hangar-bundle", "bootstrap");
    expect(api.parentSpanId).toBe(CALLER);
    expect(provider.parentSpanId).toBe(call.spanId);
    expect(bootstrap.parentSpanId).toBe(provider.spanId);
    expect(bootstrap.attributes["hangar.env_id"]).toBe(envId);
    const steps = spans.filter((span) => span.parentSpanId === bootstrap.spanId).map((span) => span.name);
    expect(steps).toEqual(expect.arrayContaining(["bootstrap inputs", "bootstrap secrets", "bootstrap user", "bootstrap components", "bootstrap clone", "bootstrap runtimes"]));
    expect(spans.some((span) => span.service === "hangar-broker" && span.name.startsWith("db "))).toBe(true);
  });
});
