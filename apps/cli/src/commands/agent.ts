import { z } from "zod";
import { AgentEnrollment, AgentView, IsletError } from "@islet/protocol";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { age, fields, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { VERSION } from "./index.ts";

/**
 * `islet agent`: enroll an agent and manage your agents (talking to the control plane as you), and run one
 * (`islet agent start`), which holds your provider credentials and connects out to the control plane.
 */

const Agents = z.object({ items: z.array(AgentView.loose()) });

const enrollUsage = `usage: islet agent enroll [--minutes <n>] [--json]

Make a one-time enrollment token and print the command that starts an agent
with it. Run that command on the machine that holds your provider
credentials: a laptop, a server, or a pod in your cluster. The token works
once, for 15 minutes unless --minutes says otherwise (at most 60).
`;

async function enrollCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { minutes: { type: "string" }, json: { type: "boolean" } }, enrollUsage);
  positionals(rest, [], enrollUsage);
  const minutes = values.minutes === undefined ? undefined : Number(values.minutes);
  if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 60)) throw new UsageError("--minutes takes a whole number from 1 to 60", enrollUsage);
  const enrollment = await clientFor(ctx).json(AgentEnrollment, "POST", "/v1/agents/enrollments", { body: minutes ? { minutes } : {} });
  if (values.json) ctx.out(json(enrollment));
  else ctx.out(`Run this where your provider credentials are (it works once, until ${enrollment.expiresAt}):\n\n  ${enrollment.command}\n\nAdd --config agent.yaml for its providers; see /docs/agent.\n`);
  return 0;
}

const startUsage = `usage: islet agent start [--control-plane <url>] [--enroll <token>]
                         [--config <agent.yaml>] [--name <name>]
                         [--state-dir <dir>]

Run the agent: it registers the providers in agent.yaml (their credentials
stay here) and its gateway with the control plane, then waits for work.
Every connection is one it opens; nothing connects to it but your own
shells, through its gateway. It runs until stopped (Ctrl-C, SIGTERM).

  --control-plane <url>  the control plane (ISLET_AGENT_CONTROL_PLANE); once
                         enrolled, the one it enrolled with
  --enroll <token>       enroll first with a token from islet agent enroll
                         (ISLET_AGENT_ENROLL); its credential is kept in the
                         state directory
  --config <file>        agent.yaml (ISLET_AGENT_CONFIG): providers, gateway,
                         policy
  --name <name>          its name in agent lists (default: this host's name)
  --state-dir <dir>      credential, gateway token, audit log and status
                         (ISLET_AGENT_STATE_DIR; default
                         $XDG_STATE_HOME/islet/agent)
`;

async function start(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { "control-plane": { type: "string" }, enroll: { type: "string" }, config: { type: "string" }, name: { type: "string" }, "state-dir": { type: "string" } },
    startUsage,
  );
  positionals(rest, [], startUsage);
  const { AgentState, defaultStateDir, enroll, guardProcess, loadAgentConfig, providerClients, startAgent } = await import("@islet/broker");
  const { createLogger, initTracing } = await import("@islet/telemetry");
  const { resolve } = await import("node:path");
  const logger = createLogger({ service: "islet-agent" });
  guardProcess(logger);
  const configPath = values.config ?? ctx.env.ISLET_AGENT_CONFIG;
  const config = loadAgentConfig(configPath ? resolve(ctx.cwd, configPath) : undefined);
  const state = new AgentState(resolve(ctx.cwd, values["state-dir"] ?? ctx.env.ISLET_AGENT_STATE_DIR ?? config.stateDir ?? defaultStateDir(ctx.env)));
  const token = values.enroll ?? ctx.env.ISLET_AGENT_ENROLL;
  let credential = state.credential();
  const controlPlane = values["control-plane"] ?? ctx.env.ISLET_AGENT_CONTROL_PLANE ?? config.controlPlane ?? credential?.controlPlane;
  // ISLET_CONTROL_PLANE_HEADERS (a protected dev or preview control plane's bypass header): sent to it alone, never logged.
  if (controlPlane) {
    const { installControlPlaneHeaders } = await import("@islet/core");
    const { registerSecret } = await import("@islet/telemetry");
    if (installControlPlaneHeaders(controlPlane, ctx.env, registerSecret)) logger.info("Sending the headers ISLET_CONTROL_PLANE_HEADERS names to the control plane", {});
  }
  const enrollWith = async (url: string, enrollment: string) => {
    const enrolled = await enroll({ controlPlane: url, token: enrollment, name: values.name ?? ctx.env.ISLET_AGENT_NAME ?? config.name, version: VERSION });
    state.saveCredential(enrolled);
    ctx.err(`enrolled as agent ${enrolled.agentId} (${enrolled.name}) of ${enrolled.owner}; its credential is in ${state.dir}\n`);
    return enrolled;
  };
  let enrolledNow = false;
  if (token) {
    if (!controlPlane) throw new UsageError("enrolling needs --control-plane <url>", startUsage);
    // Enrolled already: start with the credential kept (a service restarting with --enroll in its unit). If the
    // control plane refuses it (the agent was revoked), the token enrolls it again below.
    if (!credential || credential.controlPlane !== controlPlane.replace(/\/$/, "")) {
      credential = await enrollWith(controlPlane, token);
      enrolledNow = true;
    }
  }
  if (!credential) throw new UsageError(`no agent credential in ${state.dir}: enroll first with a token from islet agent enroll (--enroll <token>)`, startUsage);
  if (controlPlane && controlPlane.replace(/\/$/, "") !== credential.controlPlane) throw new UsageError(`this agent is enrolled with ${credential.controlPlane}, not ${controlPlane}; use another --state-dir to enroll it with another control plane`, startUsage);
  if (!Object.keys(config.providers).length) logger.warn("agent.yaml declares no providers: the agent registers none, so no environment runs on it", {});
  const tracing = await initTracing({ service: "islet-agent" });
  const providers = providerClients(config.providers);
  const run = (with_: NonNullable<typeof credential>) =>
    startAgent({
      controlPlane: with_.controlPlane,
      state,
      credential: with_,
      providers,
      gateway: config.gateway,
      snapshots: config.snapshots,
      policy: config.policy,
      auditPath: config.audit ?? resolve(state.dir, "audit.jsonl"),
      version: VERSION,
      pollWaitSeconds: config.pollWaitSeconds,
      concurrency: config.concurrency,
      logger,
    });
  let agent: Awaited<ReturnType<typeof run>>;
  try {
    agent = await run(credential);
  } catch (error) {
    // The kept credential was refused (the agent was revoked): a new --enroll token enrolls it again.
    if (!(error instanceof IsletError && error.code === "unauthorized") || !token || enrolledNow) throw error;
    ctx.err(`the credential kept in ${state.dir} was refused (${error.message}); enrolling again with the token given\n`);
    credential = await enrollWith(credential.controlPlane, token).catch((cause: unknown) => {
      throw new IsletError("unauthorized", `${IsletError.wrap(cause).message}. This agent's credential was refused too: make a new token with islet agent enroll and start it with --enroll <token>`);
    });
    agent = await run(credential);
  }
  logger.info("Agent running", { agent_id: agent.agentId, ...(agent.gatewayUrl ? { gateway: agent.gatewayUrl } : {}), ...(agent.snapshotUrl ? { snapshots: agent.snapshotUrl } : {}) });
  const stopped = new Promise<number>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void agent.close().then(() => done(0)));
  });
  const result = await Promise.race([
    stopped,
    agent.done.then(
      () => 0,
      (error: unknown) => {
        ctx.err(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      },
    ),
  ]);
  await tracing.shutdown();
  return result;
}

/**
 * The agent's state directory as `islet agent start` finds it: --state-dir, ISLET_AGENT_STATE_DIR, agent.yaml's
 * `stateDir` (--config, ISLET_AGENT_CONFIG), then the default.
 */
async function stateFor(values: { "state-dir"?: string | undefined; config?: string | undefined }, ctx: Ctx) {
  const { AgentState, defaultStateDir, loadAgentConfig } = await import("@islet/broker");
  const { resolve } = await import("node:path");
  const configPath = values.config ?? ctx.env.ISLET_AGENT_CONFIG;
  const configured = values["state-dir"] ?? ctx.env.ISLET_AGENT_STATE_DIR ? undefined : configPath ? loadAgentConfig(resolve(ctx.cwd, configPath)).stateDir : undefined;
  return new AgentState(resolve(ctx.cwd, values["state-dir"] ?? ctx.env.ISLET_AGENT_STATE_DIR ?? configured ?? defaultStateDir(ctx.env)));
}

const statusUsage = `usage: islet agent status [--config <agent.yaml>] [--state-dir <dir>] [--json]

What the agent on this machine last said about itself: whether it runs,
when it last heard from the control plane, its providers and gateway, and
the calls it ran, refused and failed. Read from its state directory (found
as islet agent start finds it: --state-dir, ISLET_AGENT_STATE_DIR, then
agent.yaml's stateDir); it asks nothing of the control plane.
`;

async function status(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "state-dir": { type: "string" }, config: { type: "string" }, json: { type: "boolean" } }, statusUsage);
  positionals(rest, [], statusUsage);
  const state = await stateFor(values, ctx);
  const credential = state.credential();
  if (!credential) {
    ctx.err(`no agent is enrolled here (${state.dir})\n${next("islet agent enroll, then the command it prints")}`);
    return 1;
  }
  const last = state.status();
  const alive = last && !last.stoppedAt && isRunning(last.pid);
  const view = {
    agentId: credential.agentId,
    name: credential.name,
    owner: credential.owner,
    controlPlane: credential.controlPlane,
    running: !!alive,
    ...(last ? { status: last } : {}),
  };
  if (values.json) ctx.out(json(view));
  else {
    ctx.out(
      fields([
        ["agent", `${credential.agentId} (${credential.name})`],
        ["owner", credential.owner],
        ["control plane", credential.controlPlane],
        ["state", alive ? `running (pid ${last.pid})` : last?.stoppedAt ? `stopped ${age(last.stoppedAt)} ago` : "not running"],
        ["last poll", last?.lastPollAt ? `${age(last.lastPollAt)} ago` : undefined],
        ["last error", last?.lastError],
        ["providers", last?.providers.join(", ") || undefined],
        ["gateway", last?.gatewayUrl],
        ["calls", last ? `${last.running} running, ${last.done} done, ${last.failed} failed, ${last.refused} refused` : undefined],
        ["state dir", state.dir],
      ]) + (alive ? "" : next("islet agent start")),
    );
  }
  return alive ? 0 : 1;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const listUsage = `usage: islet agent list [--json]

Your agents: when each last polled, its version, providers and gateway,
and calls waiting for it.
`;

async function list(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, listUsage);
  positionals(rest, [], listUsage);
  const { items } = await clientFor(ctx).json(Agents, "GET", "/v1/agents");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`you have no agents\n${next("islet agent enroll")}`);
  else {
    ctx.out(
      table(
        ["id", "name", "state", "last seen", "version", "providers", "gateway", "queued"],
        items.map((agent) => [
          agent.id,
          agent.name,
          agent.online ? "online" : "offline",
          agent.lastSeenAt ? `${age(agent.lastSeenAt)} ago` : "never",
          agent.version ?? "-",
          agent.providers.map((p) => `${p.name} (${p.kind})`).join(", ") || "-",
          agent.gatewayUrl ?? "-",
          String(agent.queued),
        ]),
      ),
    );
  }
  return 0;
}

const revokeUsage = `usage: islet agent revoke <id> [-y]

Revoke an agent: its credential stops working at once, calls waiting for
it fail, and its gateway is unregistered. Its environments stay listed;
calls to them fail until an agent registers their provider again.

  -y, --yes   do not ask (needed without a terminal)
`;

async function revoke(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" } }, revokeUsage);
  const [id] = positionals(rest, ["id"], revokeUsage);
  const client = clientFor(ctx);
  const path = `/v1/agents/${encodeURIComponent(id!)}`;
  if (!values.yes) {
    if (!interactive(ctx)) throw new UsageError("revoking needs -y without a terminal", revokeUsage);
    const agent = await client.json(AgentView.loose(), "GET", path);
    const answer = await ctx.prompt(`Revoke agent ${agent.name} (${agent.providers.map((p) => p.name).join(", ") || "no providers"})? Type its name to confirm: `);
    if (answer.trim() !== agent.name) {
      ctx.err("not revoked\n");
      return 1;
    }
  }
  await client.json(z.object({}).loose(), "DELETE", path);
  ctx.out(`revoked ${id}\n`);
  return 0;
}

const rotateUsage = `usage: islet agent rotate [--config <agent.yaml>] [--state-dir <dir>]

Give the agent on this machine a new credential and keep it in its state
directory (found as islet agent start finds it); the old one stops working.
A running agent takes the new one from there the next time the old one is
refused.
`;

async function rotateCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "state-dir": { type: "string" }, config: { type: "string" } }, rotateUsage);
  positionals(rest, [], rotateUsage);
  const { rotate } = await import("@islet/broker");
  const state = await stateFor(values, ctx);
  const rotated = await rotate(state);
  ctx.out(`agent ${rotated.agentId} has a new credential in ${state.dir}\n`);
  return 0;
}

export const agentGroups = { agent: "the agent that runs your providers (docs/agent.md)" };

export const agentCommands: Command[] = [
  { path: ["agent", "enroll"], section: "Administration", summary: "a one-time token and the command that starts an agent", usage: enrollUsage, run: enrollCommand },
  { path: ["agent", "start"], section: "Administration", summary: "run the agent here: your providers, your gateway", usage: startUsage, run: start },
  { path: ["agent", "status"], section: "Administration", summary: "the agent on this machine, from its state", usage: statusUsage, run: status },
  { path: ["agent", "list"], section: "Administration", summary: "your agents, last seen, providers, gateway", usage: listUsage, run: list },
  { path: ["agent", "revoke"], args: "<id>", section: "Administration", summary: "stop an agent's credential working", usage: revokeUsage, run: revoke },
  { path: ["agent", "rotate"], section: "Administration", summary: "a new credential for the agent here", usage: rotateUsage, run: rotateCommand },
];
