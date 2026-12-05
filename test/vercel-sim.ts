/**
 * A stand-in for Vercel, for the hosted control plane's simulation (test/vercel.e2e.test.ts): one deployment,
 * served as the platform serves it, from the same vercel.json and the same function bundle.
 *
 *   bun test/vercel-sim.ts <config.json>
 *
 * What it keeps to, as Vercel does:
 * - routing: a file of the static output first (cleanUrls), then vercel.json's rewrites in order (a `has` cookie
 *   condition, named parameters added to the destination's query, the original query kept);
 * - the function runs in instances of its own: each a container with a read-only root and a tmpfs /tmp (no
 *   disk), host networking, Bun and the repository mounted read-only, serving api/islet.js. An instance serves a
 *   batch of requests (`batch`) and is then retired; up to `instances` run at once, taking requests in turn;
 * - an instance has 2 GB and no swap, Vercel's Standard size (the smallest under Fluid compute, set in the
 *   project's settings: vercel.json cannot set it): past it, the kernel kills the instance. The peak resident
 *   memory of every instance is in the counters (`peakRssBytes`), read from each instance as it runs and before
 *   it goes;
 * - a request still running at maxDuration (vercel.json) is ended with 504 FUNCTION_INVOCATION_TIMEOUT, and its
 *   instance is killed with everything else it was doing;
 * - x-forwarded-for is the client's address, whatever the client sent; x-vercel-oidc-token comes with each call;
 * - with `crons` (production), vercel.json's crons call their paths with `Authorization: Bearer $CRON_SECRET`
 *   over HTTP, through the same routing: a minute is `cronMinuteMs` here;
 * - with `protect` (dev and previews), Deployment Protection: 401 without `x-vercel-protection-bypass`.
 *
 * Control (never routed): GET /__sim (counters), POST /__sim/kill (kills the instance running the oldest request
 * whose path starts with ?path=), POST /__sim/recycle (retires every instance), POST /__sim/crons?on=0|1.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as netServer } from "node:net";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";

interface SimConfig {
  name: string;
  listen: { host: string; port: number };
  repo: string;
  bun: string;
  image: string;
  /** The function's environment, as the kit and Vercel set it. */
  env: Record<string, string>;
  instances: number;
  batch: number;
  crons?: { minuteMs: number };
  protect?: string;
  staticDir?: string;
}

const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as SimConfig;
const vercel = JSON.parse(readFileSync(join(config.repo, "vercel.json"), "utf8")) as {
  functions: Record<string, { maxDuration: number }>;
  rewrites: { source: string; destination: string; has?: { type: string; key: string }[] }[];
  crons: { path: string; schedule: string }[];
};
const maxDurationMs = Object.values(vercel.functions)[0]!.maxDuration * 1000;
/** Vercel's Standard size, 2 GB with 1 vCPU: the default, and the smallest Fluid compute offers. */
const memoryMb = 2048;

const counters = { requests: 0, functionRequests: 0, instancesStarted: 0, instancesKilled: 0, timeouts: 0, cronCalls: 0, cronFailures: [] as string[], statuses: {} as Record<string, number>, paths: {} as Record<string, number>, pathMs: {} as Record<string, number>, answeredBySignal: 0, memoryMb, peakRssBytes: 0 };

interface Instance {
  id: number;
  name: string;
  port: number;
  served: number;
  inFlight: Map<number, { path: string; started: number }>;
  ready: Promise<void>;
  dead: boolean;
}

let nextInstance = 0;
/** POST /__sim/crons?on=0 pauses Vercel Cron (a measurement of everything else); ?on=1 resumes it. */
let cronsPaused = false;
let nextRequest = 0;
let turn = 0;
const live: Instance[] = [];
/** Every instance not yet gone: the live ones and those retiring with requests still in flight. */
const running = new Set<Instance>();

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = netServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/** Every instance's container this run started: shutdown removes all of them, retiring ones too. */
const started = new Set<string>();

async function startInstance(): Promise<Instance> {
  const id = ++nextInstance;
  const port = await freePort();
  const name = `islet-sim-${config.name}-${process.pid}-${id}`;
  const env = { ...config.env, ISLET_SIM_PORT: String(port), HOME: "/tmp", TMPDIR: "/tmp" };
  const args = ["run", "-d", "--rm", "--name", name, "--network", "host", "--read-only", "--tmpfs", "/tmp:rw,size=256m", "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--user", `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, "-v", `${config.repo}:${config.repo}:ro`, "-v", `${config.bun}:/usr/local/bin/bun:ro`, "-w", "/tmp"];
  for (const [key, value] of Object.entries(env)) args.push("-e", `${key}=${value}`);
  args.push(config.image, "bun", join(config.repo, "test", "vercel-instance.ts"));
  const run = spawnSync("docker", args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`the instance did not start: ${run.stderr}`);
  counters.instancesStarted++;
  started.add(name);
  const instance: Instance = { id, name, port, served: 0, inFlight: new Map(), dead: false, ready: Promise.resolve() };
  running.add(instance);
  instance.ready = (async () => {
    for (let i = 0; i < 300; i++) {
      if (await fetch(`http://127.0.0.1:${port}/__instance`).then((r) => r.ok, () => false)) return;
      await Bun.sleep(50);
    }
    throw new Error(`instance ${name} never answered`);
  })();
  return instance;
}

/** Raises the counters' peak to the instance's peak resident memory so far. */
async function samplePeak(instance: Instance): Promise<void> {
  const answer = await fetch(`http://127.0.0.1:${instance.port}/__instance`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json() as Promise<{ peakRss: number }>, () => undefined);
  if (answer) counters.peakRssBytes = Math.max(counters.peakRssBytes, answer.peakRss);
}

setInterval(() => void Promise.all([...running].map(samplePeak)), 1000).unref();

/** An instance's own output, into this process's log, before it goes. */
function dumpLogs(instance: Instance): void {
  const logs = spawnSync("docker", ["logs", instance.name], { encoding: "utf8" });
  process.stdout.write(`--- instance ${instance.id}\n${logs.stdout}${logs.stderr}`);
}

function kill(instance: Instance, why: string): void {
  if (instance.dead) return;
  instance.dead = true;
  running.delete(instance);
  counters.instancesKilled++;
  dumpLogs(instance);
  spawnSync("docker", ["kill", instance.name], { stdio: "ignore" });
  const at = live.indexOf(instance);
  if (at >= 0) live.splice(at, 1);
  process.stdout.write(`killed instance ${instance.id} (${why})\n`);
}

/** Retires an instance once its requests are done: it takes no new ones. */
function retire(instance: Instance): void {
  const at = live.indexOf(instance);
  if (at >= 0) live.splice(at, 1);
  const stop = (): unknown =>
    instance.inFlight.size
      ? setTimeout(stop, 200)
      : void samplePeak(instance).then(() => {
          instance.dead = true;
          running.delete(instance);
          dumpLogs(instance);
          spawnSync("docker", ["rm", "-f", instance.name], { stdio: "ignore" });
        });
  stop();
}

/** The instance for the next request, with the request already counted as in flight there (so retiring waits for it). */
async function pick(path: string): Promise<{ instance: Instance; id: number }> {
  while (live.length < config.instances) live.push(await startInstance());
  const instance = live[turn++ % live.length]!;
  const id = ++nextRequest;
  instance.inFlight.set(id, { path, started: Date.now() });
  instance.served++;
  if (instance.served >= config.batch) retire(instance);
  try {
    await instance.ready;
  } catch (error) {
    instance.inFlight.delete(id);
    throw error;
  }
  return { instance, id };
}

// ---- Routing ----

/** vercel.json's source patterns: literals, `:name*` and `:name`, and parenthesized regular expressions. */
function compile(source: string): { regex: RegExp; names: string[] } {
  const names: string[] = [];
  let out = "";
  for (let i = 0; i < source.length; ) {
    const c = source[i]!;
    if (c === "(") {
      let depth = 0;
      let j = i;
      for (; j < source.length; j++) {
        if (source[j] === "\\") j++;
        else if (source[j] === "(") depth++;
        else if (source[j] === ")" && --depth === 0) break;
      }
      names.push(String(names.length));
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && source[i + 1] === ":") {
      const m = /^:([A-Za-z_][A-Za-z0-9_]*)(\*)?/.exec(source.slice(i + 1))!;
      names.push(m[1]!);
      out += m[2] ? "(?:/(.*))?" : "/([^/]+)";
      i += 1 + m[0].length;
    } else {
      out += c.replace(/[.+?^${}|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return { regex: new RegExp(`^${out}$`), names };
}

const rewrites = vercel.rewrites.map((r) => ({ ...r, ...compile(r.source) }));

function cookieOf(req: IncomingMessage, key: string): boolean {
  return (req.headers.cookie ?? "").split(/;\s*/).some((pair) => pair.split("=")[0] === key);
}

function rewrite(req: IncomingMessage, url: URL): URL | undefined {
  for (const r of rewrites) {
    const m = r.regex.exec(url.pathname);
    if (!m) continue;
    if (r.has?.some((h) => h.type === "cookie" && !cookieOf(req, h.key))) continue;
    const values = Object.fromEntries(r.names.map((name, i) => [name, m[i + 1] ?? ""]));
    const dest = new URL(r.destination.replace(/:([A-Za-z_][A-Za-z0-9_]*)\*?/g, (_, name: string) => values[name] ?? ""), url.origin);
    // Vercel adds each named parameter to the destination's query, and keeps the original query.
    for (const [name, value] of Object.entries(values)) if (!/^\d+$/.test(name)) dest.searchParams.set(name, value);
    for (const [key, value] of url.searchParams) dest.searchParams.append(key, value);
    return dest;
  }
  return undefined;
}

function staticFile(pathname: string): string | undefined {
  if (!config.staticDir) return undefined;
  const base = resolve(config.staticDir);
  for (const candidate of [pathname, `${pathname}.html`, join(pathname, "index.html")]) {
    const file = resolve(join(base, decodeURIComponent(candidate)));
    if (file.startsWith(base) && existsSync(file) && statSync(file).isFile()) return file;
  }
  return undefined;
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };

async function serveFunction(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  counters.functionRequests++;
  const path = url.searchParams.get("_islet_path") ?? url.pathname;
  counters.paths[path] = (counters.paths[path] ?? 0) + 1;
  let instance: Instance;
  let id: number;
  try {
    ({ instance, id } = await pick(url.pathname + url.search));
  } catch (error) {
    res.writeHead(500, { "x-vercel-error": "FUNCTION_INVOCATION_FAILED" }).end(String(error));
    return;
  }
  const abort = new AbortController();
  const timer = setTimeout(() => {
    counters.timeouts++;
    kill(instance, `request ${url.pathname} ran past maxDuration`);
    abort.abort();
    if (!res.headersSent) res.writeHead(504, { "x-vercel-error": "FUNCTION_INVOCATION_TIMEOUT" });
    res.end();
  }, maxDurationMs);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value !== undefined && !["host", "connection", "x-forwarded-for", "content-length"].includes(key)) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  headers.set("x-forwarded-for", req.socket.remoteAddress ?? "127.0.0.1");
  headers.set("x-forwarded-host", req.headers.host ?? "");
  headers.set("x-vercel-oidc-token", `sim-oidc-token-${"x".repeat(32)}`);
  const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
  try {
    const answer = await fetch(`http://127.0.0.1:${instance.port}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      redirect: "manual",
      signal: abort.signal,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
    } as RequestInit);
    const out: Record<string, string | string[]> = {};
    answer.headers.forEach((value, key) => {
      if (key === "set-cookie") return;
      if (!["content-length", "transfer-encoding", "connection"].includes(key)) out[key] = value;
    });
    const cookies = answer.headers.getSetCookie();
    if (cookies.length) out["set-cookie"] = cookies;
    res.writeHead(answer.status, out);
    counters.statuses[answer.status] = (counters.statuses[answer.status] ?? 0) + 1;
    // An idle agent's poll answered from its signal in S3, not the database (hosted/presence.ts).
    if (answer.headers.get("x-islet-answered") === "signal") counters.answeredBySignal++;
    if (answer.body) for await (const chunk of answer.body) res.write(chunk);
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(instance.dead ? 502 : 500, { "x-vercel-error": "FUNCTION_INVOCATION_FAILED" });
    res.end();
  } finally {
    clearTimeout(timer);
    // The instance's time on the request (what provisioned memory is billed by), per path.
    const started = instance.inFlight.get(id)?.started;
    if (started !== undefined) counters.pathMs[path] = (counters.pathMs[path] ?? 0) + (Date.now() - started);
    instance.inFlight.delete(id);
  }
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname === "/__sim") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...counters, live: [...running].map((i) => ({ id: i.id, served: i.served, inFlight: [...i.inFlight.values()] })) }));
    if (url.pathname === "/__sim/kill" && req.method === "POST") {
      const prefix = url.searchParams.get("path") ?? "/";
      let victim: Instance | undefined;
      let oldest = Infinity;
      // A retiring instance still runs its requests: Vercel may stop it as well.
      for (const instance of running) for (const each of instance.inFlight.values()) if (each.path.startsWith(prefix) && each.started < oldest) (victim = instance), (oldest = each.started);
      if (victim) kill(victim, "asked to");
      return void res.writeHead(victim ? 200 : 404).end(victim ? `killed ${victim.id}` : "no such request");
    }
    if (url.pathname === "/__sim/crons" && req.method === "POST") {
      cronsPaused = url.searchParams.get("on") === "0";
      return void res.writeHead(200).end(cronsPaused ? "paused" : "running");
    }
    if (url.pathname === "/__sim/recycle" && req.method === "POST") {
      for (const instance of [...live]) retire(instance);
      return void res.writeHead(200).end("recycled");
    }
    counters.requests++;
    if (config.protect && req.headers["x-vercel-protection-bypass"] !== config.protect) {
      return void res.writeHead(401, { "content-type": "text/html" }).end("<!doctype html><title>Authentication Required</title>");
    }
    const file = staticFile(url.pathname);
    if (file) return void res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
    const target = url.pathname.startsWith("/api/islet") ? url : rewrite(req, url);
    if (target?.pathname === "/api/islet") return serveFunction(req, res, target);
    if (target) {
      const rewritten = staticFile(target.pathname);
      res.setHeader("x-sim-static", target.pathname);
      if (rewritten) return void res.writeHead(200, { "content-type": TYPES[extname(rewritten)] ?? "application/octet-stream" }).end(readFileSync(rewritten));
      return void res.writeHead(200, { "content-type": "text/plain" }).end(`static ${target.pathname}`);
    }
    res.writeHead(404).end("NOT_FOUND");
  })().catch((error: unknown) => {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  });
});
server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(config.listen.port, config.listen.host, () => process.stdout.write(`${config.name} listening on ${config.listen.host}:${config.listen.port}\n`));

// ---- Vercel Cron: production only, over HTTP, with the secret ----
if (config.crons) {
  const self = `http://127.0.0.1:${config.listen.port}`;
  const every = (schedule: string) => (schedule === "* * * * *" ? 1 : /^\*\/(\d+) /.exec(schedule) ? Number(/^\*\/(\d+) /.exec(schedule)![1]) : 60);
  let minute = 0;
  const tick = async () => {
    if (cronsPaused) return void setTimeout(() => void tick(), config.crons!.minuteMs);
    minute++;
    for (const cron of vercel.crons) {
      if (minute % every(cron.schedule) !== 0 && minute !== 1) continue;
      counters.cronCalls++;
      const answer = await fetch(`${self}${cron.path}`, { headers: { authorization: `Bearer ${config.env.CRON_SECRET}`, "user-agent": "vercel-cron/1.0" } }).catch(() => undefined);
      if (!answer?.ok) counters.cronFailures.push(`${cron.path} ${answer?.status ?? "no answer"}`);
      await answer?.body?.cancel();
    }
    setTimeout(() => void tick(), config.crons!.minuteMs);
  };
  setTimeout(() => void tick(), config.crons.minuteMs);
}

const shutdown = () => {
  for (const instance of [...live]) dumpLogs(instance);
  if (started.size) spawnSync("docker", ["rm", "-f", ...started], { stdio: "ignore" });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
