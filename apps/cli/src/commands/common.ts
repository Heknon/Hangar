import { IsletError, HelloResponse, PROTOCOL, type Environment, type EnvironmentCost, type PricingSource, type State } from "@islet/protocol";
import type { BrokerClient } from "../broker.ts";
import type { ApiEnvironment, Environments } from "../api.ts";
import { isAvailable } from "../available.ts";
import { age, fields, interactive, UsageError, type Ctx } from "../io.ts";

/** Shared by the environment commands: finding the environment, waiting on it, and showing it. */

/**
 * The `<env>` a command acts on: the one given; inside an environment, that environment; at a terminal, one
 * picked from a list of yours; otherwise a usage error (CI, scripts).
 */
export async function envArg(ctx: Ctx, given: string | undefined, usage: string, api: Environments, what = "environment"): Promise<string> {
  if (given) return given;
  if (ctx.env.ISLET_ENV_ID) return ctx.env.ISLET_ENV_ID;
  if (!interactive(ctx)) throw new UsageError(`missing <env>: name the ${what}`, usage);
  const { items } = await api.list({});
  if (!items.length) throw new IsletError("not_found", "you have no environments; create one with islet new <name>");
  return pick(ctx, `Which ${what}?`, items.map((env) => ({ value: env.name, label: `${env.name}  ${env.state}` })));
}

/** A numbered pick list on the terminal. */
export async function pick(ctx: Ctx, question: string, choices: readonly { value: string; label: string }[]): Promise<string> {
  ctx.err(`${question}\n${choices.map((choice, i) => `  ${String(i + 1).padStart(2)}  ${choice.label}`).join("\n")}\n`);
  const answer = (await ctx.prompt(`Number or name (1-${choices.length}): `)).trim();
  const byNumber = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
  const chosen = byNumber ?? choices.find((choice) => choice.value === answer);
  if (!chosen) throw new UsageError(answer ? `${answer} is not one of the choices` : "nothing chosen");
  return chosen.value;
}

/**
 * A destructive command asks for the name of what it removes. `--yes` skips the question; without a terminal
 * and without `--yes` it is a usage error, so a script never deletes by accident.
 */
export async function confirmByName(ctx: Ctx, name: string, yes: boolean | undefined, usage: string, what: string): Promise<void> {
  if (yes) return;
  if (!interactive(ctx)) throw new UsageError(`${what} asks you to confirm; pass --yes when there is no terminal`, usage);
  const answer = (await ctx.prompt(`Type ${name} to confirm: `)).trim();
  if (answer !== name) throw new UsageError(answer ? `${answer} is not ${name}; nothing was deleted` : "not confirmed; nothing was deleted");
}

/** The state, with its phase and message: `provisioning (image)`, `ready (degraded): unhealthy runtime`. */
export function stateText(env: Environment): string {
  const recovery = env.recovery && !env.recovery.gaveUp ? ` [restarting, attempt ${env.recovery.attempt} of ${env.recovery.maxAttempts}]` : "";
  return `${env.state}${env.phase ? ` (${env.phase})` : ""}${env.message ? `: ${env.message}` : ""}${recovery}`;
}

export const describe = (env: Environment) => `${env.name}  ${stateText(env)}`;

/**
 * One progress line on stderr: on a terminal it rewrites in place and shows the elapsed time after 3 s; elsewhere
 * it prints one line per change. Every wait says what it waits for.
 */
export function progress(ctx: Ctx, doing: string) {
  const started = Date.now();
  let text = "";
  let printed = "";
  const draw = () => {
    const seconds = Math.round((Date.now() - started) / 1000);
    const line = `${doing}: ${text}${seconds >= 3 ? ` · ${seconds}s` : ""}`;
    if (line !== printed) ctx.err(`\r\x1b[2K${line}`);
    printed = line;
  };
  const timer = ctx.isTTY ? setInterval(draw, 1000) : undefined;
  timer?.unref?.();
  return {
    update(next: string) {
      if (next === text) return;
      text = next;
      if (ctx.isTTY) draw();
      else ctx.err(`${doing}: ${text}\n`);
    },
    finish() {
      clearInterval(timer);
      if (ctx.isTTY && printed) ctx.err("\r\x1b[2K");
    },
  };
}

/** Follow an environment until it reaches one of `targets`; `failed` (unless targeted) and `deleted` are errors. */
export async function waitFor(ctx: Ctx, api: Environments, ref: string, targets: readonly State[], doing: string, timeoutMs: number): Promise<ApiEnvironment> {
  const line = progress(ctx, doing);
  try {
    return await api.follow(
      ref,
      (env) => {
        line.update(stateText(env));
        if (targets.includes(env.state)) return true;
        if (env.state === "failed") {
          const why = env.problem?.message ?? env.message ?? "no reason given";
          throw new IsletError("internal", `${env.name} failed${env.phase ? ` during ${env.phase}` : ""}: ${why}; islet status ${env.name} shows what happened`);
        }
        if (env.state === "deleted") throw new IsletError("not_found", `${env.name} was deleted while waiting`);
        return false;
      },
      timeoutMs,
    );
  } finally {
    line.finish();
  }
}

/**
 * What to run next to work in a ready environment: a shell when this build has one; else the browser when one of
 * its runtimes is a web runtime (the broker's runtime list says which are); else its status.
 */
export async function workNext(env: Environment, client: BrokerClient): Promise<string> {
  if (isAvailable("shell")) return `islet shell ${env.name}`;
  const known = await client
    .json(HelloResponse, "POST", "/v1/hello", { body: { client: { name: "islet-cli", version: "0.1.0" }, protocols: [PROTOCOL], runtimes: [] } })
    .then((hello) => hello.runtimes, () => []);
  const web = env.runtimes.some((runtime) => known.find((k) => k.name === runtime.name)?.kind === "ws");
  return web ? `islet open ${env.name}` : `islet status ${env.name}`;
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const durationMs = (d: string | undefined) => (d && /^\d+[smhd]$/.test(d) ? Number(d.slice(0, -1)) * UNIT_MS[d.slice(-1)]! : undefined);
const inFuture = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};
const ACTIVE: readonly State[] = ["pending", "provisioning", "bootstrapping", "ready"];

/** "pauses in 1h if idle; deleted in 13d if unused", from the last activity and the resolved lifecycle. */
export function lifecycleLine(env: ApiEnvironment, now = Date.now()): string | undefined {
  const lifecycle = env.spec?.customizations?.islet?.lifecycle;
  const quiet = now - Date.parse(env.lastActiveAt);
  const idle = durationMs(lifecycle?.idleTimeout);
  const ttl = durationMs(lifecycle?.ttl);
  const parts = [
    idle !== undefined && ACTIVE.includes(env.state) ? `pauses in ${inFuture(idle - quiet)} if idle` : undefined,
    ttl !== undefined ? `deleted in ${inFuture(ttl - quiet)} if unused` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : undefined;
}

/** `2 CPUs, 4gb memory, 20gb disk`: the size it asked for. */
export function sizeLine(env: ApiEnvironment): string | undefined {
  const host = env.spec?.hostRequirements;
  const parts = [host?.cpus ? `${host.cpus} CPU${host.cpus === 1 ? "" : "s"}` : undefined, host?.memory ? `${host.memory} memory` : undefined, host?.storage ? `${host.storage} disk` : undefined].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/** `eu-de, amd64, spot`: where the provider placed it. */
export function placementLine(env: Environment): string | undefined {
  const parts = [env.placement?.region, env.placement?.arch, env.placement?.capacity && env.placement.capacity !== "on-demand" ? env.placement.capacity : undefined].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/** What `new` says it made: the size, and where it runs. */
export const madeLine = (env: ApiEnvironment) => [sizeLine(env), placementLine(env)].filter(Boolean).join("; ") || undefined;

const SURVIVES = { memory: "memory and disk kept", disk: "disk kept", snapshot: "files kept in a snapshot" } as const;
const BILLING = { none: "not billed", storage: "billed for storage", compute: "billed as if running" } as const;

/** The currency this run shows amounts in (`islet cost`), with the rates (units per US dollar) to convert with. */
let shownIn: { code: string; perUsd: Record<string, number> } | undefined;

/**
 * Show amounts in `code` from here on, converted with `perUsd` (GET /v1/currency's rates). Amounts are kept in US
 * dollars; a converted one is marked `≈`. Undefined: as they are.
 */
export function showAmountsIn(display: { code: string; perUsd: Record<string, number> } | undefined): void {
  shownIn = display;
}

/** `$1.23`, `€1.23`: as the console writes amounts. Hourly rates take 4 decimals: a small machine is a few cents an hour. */
export function money(amount: number, currency: string, digits = 2): string {
  const from = shownIn?.perUsd[currency];
  const to = shownIn?.perUsd[shownIn.code];
  if (shownIn && shownIn.code !== currency && from && to) return `≈${plainMoney((amount / from) * to, shownIn.code, digits)}`;
  return plainMoney(amount, currency, digits);
}

function plainMoney(amount: number, currency: string, digits: number): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(digits)}`;
  }
}

/** Why an environment has no prices when the broker does not say. */
const NO_PRICES = "its provider does not price environments";

/** For an environment nothing prices: said, with the broker's reason, rather than a made-up $0.00. */
export const notPriced = (reason?: string) => `not priced (${reason ?? NO_PRICES})`;

export const SOURCE: Record<PricingSource, string> = { live: "live prices", bundled: "bundled prices", ratecard: "rate card" };

/** `$0.0416/hr (estimate, sample prices as of 2026-11-01)`: the rate, always labelled an estimate, with its source (its label, where it has one). */
export function hourlyLine(cost: Pick<EnvironmentCost, "hourly" | "currency" | "pricingSource" | "label">): string {
  return `${money(cost.hourly, cost.currency, 4)}/hr (estimate, ${cost.label ?? SOURCE[cost.pricingSource]})`;
}

/** `$0.12 so far, $0.10 this month (estimate)`, for `islet status`. */
export const soFarLine = (cost: EnvironmentCost) => `${money(cost.soFar, cost.currency)} so far, ${money(cost.month, cost.currency)} this month (estimate)`;

/** `paused (Park) · disk kept · billed for storage · $0.0080/hr`. */
export function pauseLine(env: Environment): string {
  const pause = env.pause;
  if (!pause) return `${env.name} ${stateText(env)}`;
  return `${env.name} paused (${pause.label}) · ${SURVIVES[pause.survives]} · ${BILLING[pause.billing]}${pause.costHourly !== undefined ? ` · ${money(pause.costHourly, env.cost?.currency ?? "USD", 4)}/hr` : ""}`;
}

/** Problem, recovery and diagnostics, for `islet status`. */
export function renderDiagnostics(env: Environment, now = Date.now()): string {
  const out: string[] = [];
  const { diagnostics, problem, recovery } = env;
  if (problem) out.push(`\nproblem  ${problem.code}${problem.retryable ? " (retryable)" : ""}: ${problem.message}${problem.detail ? `\n         ${problem.detail}` : ""}`);
  if (recovery) {
    out.push(
      recovery.gaveUp
        ? `recovery gave up after ${recovery.attempt} attempt${recovery.attempt === 1 ? "" : "s"}`
        : `recovery attempt ${recovery.attempt} of ${recovery.maxAttempts}${recovery.nextAttemptAt ? `, next ${recovery.nextAttemptAt}` : ""}`,
    );
  }
  const pod = diagnostics?.pod;
  if (pod) {
    out.push(`\npod ${pod.name}: ${pod.phase}${pod.reason ? ` (${pod.reason})` : ""}${pod.node ? ` on ${pod.node}` : ""}${pod.qosClass ? `, ${pod.qosClass}` : ""}${pod.message ? `\n  ${pod.message}` : ""}`);
    for (const c of pod.conditions) out.push(`  ${c.type}=${c.status}${c.reason ? ` ${c.reason}` : ""}${c.message ? `: ${c.message}` : ""}`);
    for (const c of pod.containers) {
      const state = [c.state, c.reason, c.exitCode === undefined ? undefined : `exit ${c.exitCode}`].filter(Boolean).join(" ");
      const last = c.lastState ? `; last ${[c.lastState.state, c.lastState.reason, c.lastState.exitCode === undefined ? undefined : `exit ${c.lastState.exitCode}`].filter(Boolean).join(" ")}` : "";
      out.push(`  ${c.init ? "init " : ""}${c.name}: ${state}, ${c.ready ? "ready" : "not ready"}, ${c.restartCount} restarts${last}`);
    }
  }
  if (diagnostics?.events.length) {
    out.push("\nevents:");
    for (const e of diagnostics.events) out.push(`  ${e.lastSeen ? age(e.lastSeen, now).padStart(4) : "   -"}  ${e.type.padEnd(7)}  ${e.reason}  ${e.object}: ${e.message}${e.count && e.count > 1 ? ` (x${e.count})` : ""}`);
  }
  for (const log of diagnostics?.logs ?? []) out.push(`\nlogs ${log.source}:`, ...log.lines.map((line) => `  ${line}`));
  return out.length ? `${out.join("\n")}\n` : "";
}

/** `laptop, online` or `laptop, offline (last seen 3m ago): calls to it fail until it polls again`. */
export function agentLine(agent: NonNullable<Environment["agent"]>, now = Date.now(), provider?: string): string {
  if (agent.revoked) return `${agent.name} (${agent.id}), revoked: calls to it fail; enroll an agent again (islet agent enroll) and start it with ${provider ? `provider ${provider}` : "this provider"} in its agent.yaml`;
  if (agent.online) return `${agent.name}, online`;
  return `${agent.name}, offline (${agent.lastSeenAt ? `last seen ${age(agent.lastSeenAt, now)} ago` : "never seen"}): calls to it fail until it polls again; start it with islet agent start`;
}

const runtimeRef = (r: { name: string; version?: string | undefined }) => (r.version ? `${r.name}@${r.version}` : r.name);

export function renderEnvironment(env: ApiEnvironment, now = Date.now()): string {
  return (
    fields([
      ["name", env.name],
      ["envId", env.envId],
      ["state", stateText(env)],
      ["paused", env.pause ? `${env.pause.label} since ${env.pause.since} (${SURVIVES[env.pause.survives]}, ${BILLING[env.pause.billing]})` : undefined],
      ["owner", env.owner],
      ["provider", env.provider],
      ["agent", env.agent ? agentLine(env.agent, now, env.provider) : undefined],
      ["size", sizeLine(env)],
      ["cost", env.cost ? hourlyLine(env.cost) : env.state === "deleted" ? undefined : notPriced(env.unpriced)],
      ["spent", env.cost ? soFarLine(env.cost) : undefined],
      ["runs on", placementLine(env)],
      ["template", env.template],
      ["repo", env.repo ? `${env.repo.url}${env.repo.ref ? ` (${env.repo.ref})` : ""}` : undefined],
      ["runtimes", env.runtimes.map(runtimeRef).join(", ")],
      ["labels", Object.entries(env.labels).map(([k, v]) => `${k}=${v}`).join(", ")],
      ["created", `${env.createdAt} (${age(env.createdAt, now)} ago)`],
      ["active", `${env.lastActiveAt} (${age(env.lastActiveAt, now)} ago)`],
      ["lifecycle", lifecycleLine(env, now)],
    ]) + renderDiagnostics(env, now)
  );
}

/** The step that follows from an environment's state, for `islet status`. */
export async function nextForState(env: Environment, client: BrokerClient): Promise<string | undefined> {
  switch (env.state) {
    case "ready":
      return (await workNext(env, client)).replace(/^islet status .*/, "") || undefined;
    case "paused":
      return `islet resume ${env.name}`;
    case "failed":
      return env.problem?.retryable === false ? `islet delete ${env.name}, then islet new` : `islet resume ${env.name}`;
    case "pending":
    case "provisioning":
    case "bootstrapping":
    case "pausing":
      return `islet status ${env.name} --watch`;
    case "deleted":
      return `islet resume ${env.name}`;
    default:
      return undefined;
  }
}
