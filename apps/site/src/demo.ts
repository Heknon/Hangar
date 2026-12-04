import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Policy, type HangarAccess } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../packages/bundle/src/control/server.ts";
import { applySnapshot, downloadSnapshot, takeSnapshot, uploadSnapshot } from "../../../packages/bundle/src/snapshot.ts";
import { GatewayFileConfig } from "../../broker/src/config.ts";
import { startBroker, startGateway } from "../../broker/src/server.ts";
import { GATEWAY_SECRET, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../../broker/src/testkit.ts";

/**
 * The landing page's terminal demos (next.md section 15), recorded from the real `hangar` CLI: the CLI runs as its
 * own process against a real broker and gateway. The two providers are Hangar's in-memory test provider, one priced
 * from the bundled AWS sheet (eu-central-1) and one from the bundled Hetzner sheet (fsn1), so estimates and costs are
 * the arithmetic real environments there get. Each plays the part the bundle plays inside a real environment, with
 * the bundle's own code: its control server runs the environment's commands in the environment's home, a pause
 * uploads a light snapshot of the workspace (takeSnapshot, uploadSnapshot), and an environment the broker starts
 * from a snapshot restores it into a fresh home (downloadSnapshot, applySnapshot). So a move really carries the
 * files over, and a file the move did not carry would be missing.
 *
 * One thing is staged, and the page says so: before the pause, the cost ledger's open interval is moved back two
 * hours, as if the environment had run that long; the accrued lines are then the broker's own sums over it.
 *
 *   bun apps/site/src/demo.ts           print the recording
 *   bun apps/site/src/demo.ts --write   write fixtures/demo.json
 *
 * A test records it again and compares it with the committed fixture, so the demos cannot drift from what the
 * CLI prints.
 */

export const DEMO_FIXTURE = join(import.meta.dirname, "..", "fixtures", "demo.json");
const BIN = join(import.meta.dirname, "..", "..", "cli", "src", "bin.ts");

export interface DemoCommand {
  /** What is typed, after the prompt. */
  command: string;
  /** What the CLI printed, stdout and stderr as a terminal shows them. */
  output: string;
  code: number;
}
/** The demos the page shows, each one terminal. */
export const DEMO_IDS = ["hero", "carried", "status", "pause", "fork"] as const;
export type DemoId = (typeof DEMO_IDS)[number];
export interface Demo {
  /** How it was recorded, shown under the demos. */
  note: string;
  demos: Record<DemoId, DemoCommand[]>;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/**
 * What changes from one recording to the next: ports, ids, temporary paths, times. Times are folded to fixed ones:
 * timestamps to 2026-12-01T10:00:00Z, how long ago (`1s ago`, `12m ago`, the CLI's `age`) to `1m ago`, and how long
 * a step took (`(3.2s)`) to `(3s)`.
 */
export function normalize(text: string, known: Record<string, string>): string {
  let out = text;
  for (const [from, to] of Object.entries(known)) if (from) out = out.split(from).join(to);
  return out
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:8080")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, "2026-12-01T10:00:00Z")
    .replace(/\b\d+[smhd] ago\b/g, "1m ago")
    .replace(/\(\d+(?:\.\d+)?s\)/g, "(3s)");
}

/** The recording's fixed exchange rate: no rates are fetched, and the note says which was used. */
const EUR_PER_USD = 0.92;

/** The ledger's wall-clock times, earliest first, as 08:00 and 10:00 on one day: they are two hours apart. */
function clockTimes(text: string): string {
  const DATED = /\b\d{4}-\d{2}-\d{2} (\d{2}:\d{2})\b/g;
  const ENDED = /(?<=\d{2}:\d{2} {2})(\d{2}:\d{2})\b/g;
  const times = [...new Set([...text.matchAll(DATED)].map((m) => m[1]!).concat([...text.matchAll(ENDED)].map((m) => m[1]!)))].sort();
  const fake = (hhmm: string) => `${String(8 + 2 * times.indexOf(hhmm)).padStart(2, "0")}:00`;
  return text.replace(/\b\d{4}-\d{2}-\d{2} (\d{2}:\d{2})\b/g, (_, t: string) => `2026-12-01 ${fake(t)}`).replace(/(?<=\d{2}:00 {2})(\d{2}:\d{2})\b/g, (t) => fake(t));
}

/** The repository the demo's environment starts with. */
function seedWorkspace(workspace: string): void {
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "package.json"), '{ "name": "api", "scripts": { "test": "bun test" } }\n');
  writeFileSync(join(workspace, "README.md"), "# api\n");
  writeFileSync(join(workspace, "src", "server.ts"), "export {};\n");
}

export async function recordDemo(): Promise<Demo> {
  const dir = mkdtempSync(join(tmpdir(), "hangar-demo-"));
  const scratch = join(dir, "scratch");
  const controls: ControlServer[] = [];
  const gatewayPort = await freePort();
  let brokerRef: Awaited<ReturnType<typeof startBroker>> | undefined;
  /** Each environment's latest credential, as its create or resume was given it. */
  const access = new Map<string, HangarAccess>();
  /** The home a provider gives an environment: one per provider, so a moved one starts on a fresh disk. */
  const homeOf = (provider: string, envId: string) => join(dir, "disks", provider, envId);
  const PATHS = ["~/workspace"];
  /** Restores in flight, which an environment's control server waits for. */
  const restoring = new Map<string, Promise<void>>();

  const pricedProvider = (name: string, cloud: string, region: string) => {
    const memory = memoryProvider({ readyAfterMs: 0, regions: [region], disk: { methods: ["volume-clone"], snapshots: true }, pricing: { cloud, region } });
    const remember = (request: unknown) => {
      const r = request as { envId: string; hangar?: HangarAccess };
      if (r.hangar) access.set(r.envId, r.hangar);
      return r;
    };
    return {
      ...memory,
      async create(request: Parameters<typeof memory.create>[0]) {
        const created = await memory.create(request);
        const { hangar, source } = request as { hangar?: HangarAccess; source?: { envId?: string } };
        if (hangar) access.set(created.envId, hangar);
        const home = homeOf(name, created.envId);
        // As the bundle's restore step does once the environment starts: the broker has the snapshot by then.
        if (hangar?.restore)
          restoring.set(
            created.envId,
            downloadSnapshot({ ...hangar, url: brokerRef!.url }, fetch, { waitMs: 10_000, pollMs: 100 }).then(async (archive) => {
              if (archive) await applySnapshot(archive, { home, paths: PATHS, scratch, log: () => {} });
            }),
          );
        else if (source?.envId) cpSync(homeOf(name, source.envId), home, { recursive: true });
        else seedWorkspace(join(home, "workspace"));
        return created;
      },
      async resume(request: Parameters<typeof memory.resume>[0]) {
        remember(request);
        return memory.resume(request);
      },
      async pause(request: Parameters<typeof memory.pause>[0]) {
        const credential = access.get(request.envId);
        if (credential) {
          const { archive } = await takeSnapshot({ envId: request.envId, home: homeOf(name, request.envId), paths: PATHS, maxSize: "100mb", scratch });
          await uploadSnapshot({ ...credential, url: brokerRef!.url }, archive, "pause");
        }
        return memory.pause(request);
      },
      async connect(request: Parameters<typeof memory.connect>[0]) {
        const { endpoints } = await memory.connect(request);
        await restoring.get(request.envId);
        const home = homeOf(name, request.envId);
        mkdirSync(join(home, "workspace"), { recursive: true });
        const control = startControl({
          port: 0,
          hostname: "127.0.0.1",
          verify: assertionVerifier({ issuer: "https://hangar.test", audience: request.envId, keys: brokerRef!.broker.signer.jwks.keys }),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LC_ALL: "C" },
          cwd: join(home, "workspace"),
          shell: "/bin/sh",
        });
        controls.push(control);
        return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: `http://127.0.0.1:${control.port}` }] };
      },
    };
  };
  const broker = await startBroker(
    testConfig(join(dir, "data"), {
      gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
      providers: { aws: { cli: ["unused"] }, hetzner: { cli: ["unused"] } },
      // Hetzner prices in euros, which the broker converts to US dollars: at a rate fixed for the recording.
      cost: { exchangeRates: { source: "fixed", asOf: "2026-11-01", perUsd: { EUR: EUR_PER_USD } } },
    }),
    {
      db: testDb(),
      providers: { aws: inProcessClient(pricedProvider("aws", "aws", "eu-central-1")), hetzner: inProcessClient(pricedProvider("hetzner", "hetzner", "fsn1")) },
      policy: Policy.parse({ ...testPolicy({ running: 10, total: 10 }), snapshots: { enabled: true } }),
      templates: testTemplates(),
      reaper: false,
      logger: silentLogger,
    },
  );
  brokerRef = broker;
  const gateway = await startGateway(
    GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }),
    { logger: silentLogger },
  );
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HANGAR_CONFIG: join(dir, "config.json"), NO_COLOR: "1", COLUMNS: "80" };
  const known: Record<string, string> = { [`http://127.0.0.1:${gatewayPort}`]: "https://gateway.hangar.example.com", [broker.url]: "https://hangar.example.com", [dir]: "/home/you" };
  const alice = { id: "alice", admin: false, via: "token" } as never;

  const hangar = async (command: string): Promise<DemoCommand> => {
    const args = command.replace(/^hangar /, "").match(/"[^"]*"|\S+/g)!.map((a) => a.replace(/^"|"$/g, ""));
    // stdout and stderr through one pipe, in the order a terminal shows them.
    const proc = Bun.spawn(["sh", "-c", 'exec "$@" 2>&1', "sh", process.execPath, "--no-env-file", "--config=/dev/null", BIN, ...args], { env, stdout: "pipe", stdin: "ignore" });
    const output = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0) throw new Error(`the demo's "${command}" exited ${code}:\n${output}`);
    return { command, output, code };
  };

  try {
    const create = await hangar("hangar new api --provider aws --repo https://github.com/acme/api --cpus 2 --memory 4gb");
    const envId = (await broker.broker.get(alice, "api")).envId;
    known[envId] = "env-7f3k2q";
    const edit = await hangar('hangar run api -- sh -c "echo draft > NOTES.md"');
    const move = await hangar("hangar move api --provider hetzner --yes");
    const status = await hangar("hangar status api");
    const list = await hangar("hangar run api -- ls");
    const fork = await hangar("hangar fork api api-try");
    const forkId = (await broker.broker.get(alice, "api-try")).envId;
    known[forkId] = "env-9m4x8d";
    const preview = await hangar("hangar port preview api-try 3000");
    // The one staged step: two hours of running, so the accrued line has something to sum.
    await broker.broker.store.db.query("update cost_ledger set started_at = started_at - interval '2 hours' where env_id = $1 and ended_at is null", [forkId]);
    const pause = await hangar("hangar pause api-try");
    const cost = await hangar("hangar cost api-try");
    const clean = (c: DemoCommand): DemoCommand => ({ ...c, output: clockTimes(normalize(c.output, known)) });
    return {
      note: `Recorded from the hangar CLI against a broker and gateway on one machine. Both providers are Hangar's in-memory test provider, one priced from the bundled AWS price sheet (eu-central-1), one from the bundled Hetzner sheet (fsn1), each running the bundle's control server and snapshot code. Euro prices are converted at a rate fixed for the recording (${EUR_PER_USD} EUR per US dollar). Before the pause, the cost ledger was moved back two hours; the amounts are the broker's own arithmetic over it.`,
      demos: {
        hero: [create, move, status].map(clean),
        carried: [edit, move, list].map(clean),
        pause: [pause, cost].map(clean),
        fork: [fork, preview].map(clean),
        status: [status].map(clean),
      },
    };
  } finally {
    for (const control of controls) await control.stop();
    await gateway.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export const readDemo = (): Demo => JSON.parse(readFileSync(DEMO_FIXTURE, "utf8")) as Demo;

if (import.meta.main) {
  const demo = await recordDemo();
  if (process.argv.includes("--write")) {
    mkdirSync(join(import.meta.dirname, "..", "fixtures"), { recursive: true });
    writeFileSync(DEMO_FIXTURE, `${JSON.stringify(demo, null, 2)}\n`);
  } else for (const id of DEMO_IDS) for (const c of demo.demos[id]) console.log(`[${id}] $ ${c.command}\n${c.output}`);
  process.exit(0);
}
