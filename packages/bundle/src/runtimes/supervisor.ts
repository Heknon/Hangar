import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HangarError } from "@hangar/protocol";
import { substitute } from "../env.ts";
import { appendLog, tailLines } from "../step-log.ts";
import { exitCode, run, spawnLogged, stopChild, type Identity } from "../proc.ts";
import { checkHealth } from "./health.ts";
import type { RuntimeEntry } from "./manifest.ts";

export interface RuntimeContext {
  env: Record<string, string>;
  cwd: string;
  /** Who runs non-root runtimes; empty when init already runs as that user. */
  user: Identity;
  bundleHome: string;
  logDir: string;
  /** Busy runtimes touch `<activityDir>/<name>` (HANGAR_ACTIVITY_FILE) so the idle reaper keeps the environment. */
  activityDir: string;
  onChange: () => void;
}

const MAX_EARLY_EXITS = 3;
const MAX_BACKOFF_MS = 30_000;
const STABLE_MS = 60_000;

export function runtimeEnv(entry: RuntimeEntry, context: Pick<RuntimeContext, "env" | "bundleHome" | "activityDir">): Record<string, string> {
  const { manifest } = entry;
  const env: Record<string, string> = {
    ...context.env,
    HOST: "0.0.0.0",
    HANGAR_HOME: context.bundleHome,
    HANGAR_RUNTIME: manifest.name,
    HANGAR_ACTIVITY_FILE: join(context.activityDir, manifest.name),
  };
  if (manifest.port !== undefined) env.PORT = String(manifest.port);
  for (const [key, value] of Object.entries(manifest.start?.env ?? {})) env[key] = substitute(value, env);
  return env;
}

/** Keep one runtime running: restart with exponential backoff, track health. */
export function supervise(entry: RuntimeEntry, context: RuntimeContext) {
  const { manifest } = entry;
  const logPath = join(context.logDir, `runtime-${manifest.name}.log`);
  const env = runtimeEnv(entry, context);
  const identity = manifest.start?.root ? {} : context.user;
  const common = { env, cwd: context.cwd, logPath, ...identity };
  let child: ChildProcess | undefined;
  let healthy = manifest.start === undefined;
  let everHealthy = healthy;
  let stopping = false;
  let earlyExits = 0;
  let attempt = 0;

  const setHealthy = (value: boolean) => {
    if (healthy === value) return;
    healthy = value;
    if (value) everHealthy = true;
    context.onChange();
  };

  const scheduleRestart = (code: number, startedAt: number) => {
    setHealthy(false);
    if (stopping) return;
    if (!everHealthy) earlyExits++;
    if (Date.now() - startedAt > STABLE_MS) attempt = 0;
    if (earlyExits >= MAX_EARLY_EXITS) {
      appendLog(logPath, `hangar: ${manifest.name} exited with ${code} before becoming healthy; giving up`);
      return;
    }
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++);
    appendLog(logPath, `hangar: ${manifest.name} exited with ${code}; restarting in ${delay / 1000}s`);
    setTimeout(() => void launch(), delay).unref();
  };

  const launch = async () => {
    const startedAt = Date.now();
    for (const command of manifest.setup ?? []) {
      const code = await run({ ...common, argv: ["/bin/sh", "-c", substitute(command, env)] });
      if (stopping) return;
      if (code !== 0) return scheduleRestart(code, startedAt);
    }
    const argv = manifest.start!.command.map((part) => substitute(part, env));
    appendLog(logPath, `hangar: starting ${argv.join(" ")}`);
    const current = spawnLogged({ ...common, argv });
    child = current;
    void exitCode(current).then((code) => {
      if (child === current) child = undefined;
      scheduleRestart(code, startedAt);
    });
    while (child === current && !stopping && !healthy) {
      if (await checkHealth(manifest)) setHealthy(true);
      else await sleep(250);
    }
  };

  return {
    name: manifest.name,
    manifest,
    logPath,
    get healthy() {
      return healthy;
    },
    /** The last line the runtime itself logged, skipping the supervisor's own. */
    get lastError(): string | undefined {
      return tailLines(logPath, 50).filter((line) => line.trim() && !line.startsWith("hangar: ")).at(-1);
    },
    start() {
      if (manifest.start) void launch();
    },
    async waitReady(timeoutMs: number): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!healthy) {
        if (earlyExits >= MAX_EARLY_EXITS) {
          throw new HangarError("internal", `runtime ${manifest.name} exited ${earlyExits} times before becoming healthy`);
        }
        if (Date.now() > deadline) {
          throw new HangarError("internal", `runtime ${manifest.name} did not become healthy within ${Math.round(timeoutMs / 1000)}s`);
        }
        await sleep(100);
      }
    },
    async stop(graceMs: number) {
      stopping = true;
      if (child) await stopChild(child, graceMs);
    },
  };
}
export type Supervised = ReturnType<typeof supervise>;
