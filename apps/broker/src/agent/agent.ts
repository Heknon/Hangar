import { createServer } from "node:net";
import { hostname } from "node:os";
import {
  AGENT_CONTROL_VERBS,
  AGENT_STORE_VERBS,
  AGENT_RUN_OUTPUT_LIMIT,
  AgentControlRequest,
  AgentEnrolled,
  AgentPollResponse,
  AgentRegistered,
  IsletError,
  Verbs,
  type AgentCall,
  type AgentControlResponse,
  type AgentRegisterRequest,
  type ErrorBody,
  type Verb,
} from "@islet/protocol";
import { openControl } from "@islet/core";
import type { ProviderClient } from "@islet/provider-kit";
import { addSecrets, createLogger, redactSecrets, registerSecret, withContext, type Logger } from "@islet/telemetry";
import { WebSocket as WsWebSocket } from "ws";
import { startRegisteredGateway, type RunningGateway } from "../server.ts";
import type { AgentGatewayConfig, AgentPolicy, AgentSnapshotsConfig } from "./config.ts";
import { agentSnapshotStore, runStoreCall, startSnapshotServer } from "./snapshots.ts";
import { AgentAuditLog, refusal } from "./policy.ts";
import { AgentState, type AgentCredentialFile, type AgentStatusFile } from "./state.ts";

export interface AgentOptions {
  /** The control plane's URL. */
  controlPlane: string;
  state: AgentState;
  credential: AgentCredentialFile;
  providers: Record<string, ProviderClient>;
  gateway?: AgentGatewayConfig | undefined;
  /** Its snapshot store and the endpoint its environments reach it on (agent.yaml `snapshots`). */
  snapshots?: AgentSnapshotsConfig | undefined;
  policy: AgentPolicy;
  auditPath: string;
  version: string;
  pollWaitSeconds?: number | undefined;
  concurrency?: number;
  logger?: Logger;
  fetch?: typeof fetch;
}

export interface RunningAgent {
  agentId: string;
  gatewayUrl: string | undefined;
  /** Where its environments put and get their light snapshots, with a store. */
  snapshotUrl: string | undefined;
  /** Resolves when the agent stops: closed, or refused by the control plane (revoked). */
  done: Promise<void>;
  /** Its gateway's revocation cursor: where the next revocations it learns of start (tests, status). */
  revocationCursor(): string | undefined;
  close(): Promise<void>;
}

/** Exchanges a one-time enrollment token for this agent's credential. */
export async function enroll(options: { controlPlane: string; token: string; name?: string | undefined; version: string; fetch?: typeof fetch }): Promise<AgentCredentialFile> {
  registerSecret(options.token);
  const controlPlane = options.controlPlane.replace(/\/$/, "");
  const name = (options.name ?? hostname().split(".")[0] ?? "agent").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 63) || "agent";
  const response = await (options.fetch ?? fetch)(`${controlPlane}/v1/agent/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: options.token, name, version: options.version }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = ((await response.json().catch(() => undefined)) ?? {}) as { error?: ErrorBody };
  if (!response.ok) throw new IsletError(body.error?.code ?? "backend_unavailable", `enrollment refused: ${body.error?.message ?? `${controlPlane} answered ${response.status}`}`);
  const enrolled = AgentEnrolled.parse(body);
  registerSecret(enrolled.credential);
  return { controlPlane, agentId: enrolled.agentId, owner: enrolled.owner, name, credential: enrolled.credential };
}

/** Rotates this agent's credential: the old one stops working once the new one is saved. */
export async function rotate(state: AgentState, options: { fetch?: typeof fetch } = {}): Promise<AgentCredentialFile> {
  const current = state.credential();
  if (!current) throw new IsletError("not_found", `no agent credential in ${state.dir}; enroll first: islet agent start --control-plane <url> --enroll <token>`);
  const response = await (options.fetch ?? fetch)(`${current.controlPlane}/v1/agent/credential:rotate`, { method: "POST", headers: { authorization: `Bearer ${current.credential}` }, signal: AbortSignal.timeout(30_000) });
  const body = ((await response.json().catch(() => undefined)) ?? {}) as { credential?: string; error?: ErrorBody };
  if (!response.ok || !body.credential) throw new IsletError(body.error?.code ?? "backend_unavailable", `rotation refused: ${body.error?.message ?? `the control plane answered ${response.status}`}`);
  const next = { ...current, credential: body.credential };
  state.saveCredential(next);
  return next;
}

/** A port nothing listens on now, for a gateway asked to take any (port 0) whose URL is registered before it listens. */
async function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

class Refused extends Error {}

/**
 * The agent: registers its providers and gateway with the control plane, then long-polls for calls, runs each one
 * its policy allows (a provider verb, or a control call through its own gateway), and posts the answer. Every
 * connection is one it opens; the control plane never dials it.
 */
export async function startAgent(options: AgentOptions): Promise<RunningAgent> {
  const logger = options.logger ?? createLogger({ service: "islet-agent" });
  const doFetch = options.fetch ?? fetch;
  const controlPlane = options.controlPlane.replace(/\/$/, "");
  const { state } = options;
  let credential = options.credential.credential;
  registerSecret(credential);
  const audit = new AgentAuditLog(options.auditPath);
  const concurrency = options.concurrency ?? 4;
  const stop = new AbortController();

  const post = async <T>(path: string, body: unknown, timeoutMs = 30_000): Promise<T> => {
    const response = await doFetch(`${controlPlane}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]),
    });
    // A platform in front of the control plane may answer an error with no JSON at all (a 502 from a stopped instance).
    const answer = ((await response.json().catch(() => undefined)) ?? {}) as T & { error?: ErrorBody };
    if (response.status === 401) {
      // Rotated meanwhile (islet agent rotate, while this runs): the state directory has the new one.
      const kept = state.credential()?.credential;
      if (kept && kept !== credential) {
        credential = kept;
        registerSecret(credential);
        logger.info("The agent took its rotated credential from its state directory", {});
        return post<T>(path, body, timeoutMs);
      }
      throw new Refused(`the control plane refused this agent's credential (${answer.error?.message ?? "401"}): it was revoked or rotated elsewhere; enroll again`);
    }
    if (!response.ok) throw IsletError.from({ code: answer.error?.code ?? "backend_unavailable", message: answer.error?.message ?? `${path} answered ${response.status}`, retryable: answer.error?.retryable ?? response.status >= 500, ...(answer.error?.path ? { path: answer.error.path } : {}) });
    return answer;
  };

  // Each provider's capabilities: the non-secret descriptor the control plane shows and plans with.
  const registrations: AgentRegisterRequest["providers"] = [];
  for (const [name, client] of Object.entries(options.providers)) {
    registrations.push({ name, capabilities: await client.call("capabilities", {}) });
  }

  let gatewayListen: { host: string; port: number } | undefined;
  let gatewayUrl: string | undefined;
  if (options.gateway) {
    const { host } = options.gateway.listen;
    const port = options.gateway.listen.port || (await freePort(host));
    gatewayListen = { host, port };
    const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    gatewayUrl = options.gateway.publicUrl ?? `http://${reachable}:${port}`;
  }
  // Its snapshot store, and the endpoint environments reach it on: listening before it registers, so an environment
  // told about it finds it there.
  const snapshotStore = options.snapshots ? agentSnapshotStore(options.snapshots.store, process.env, options.fetch) : undefined;
  if (snapshotStore) await snapshotStore.store.prepare();
  const snapshotServer = options.snapshots && snapshotStore ? await startSnapshotServer({ config: options.snapshots, store: snapshotStore.store, controlPlane, post, logger, ...(options.fetch ? { fetch: options.fetch } : {}) }) : undefined;
  let gatewayToken = state.gatewayToken();
  const register = async (newGatewayToken: boolean) =>
    post<AgentRegistered>("/v1/agent/register", {
      version: options.version,
      providers: registrations,
      ...(snapshotServer && snapshotStore ? { snapshots: { url: snapshotServer.url, store: snapshotStore.info } } : {}),
      ...(gatewayUrl ? { gateway: { url: gatewayUrl, ...(options.gateway?.hostSuffix ? { hostSuffix: options.gateway.hostSuffix } : {}) } } : {}),
      ...(newGatewayToken ? { newGatewayToken: true } : {}),
    } satisfies AgentRegisterRequest);
  // Refused at the start (revoked, or rotated elsewhere): an unauthorized error its caller can act on (enroll again).
  let registered = await register(!!gatewayUrl && !gatewayToken).catch(async (error: unknown) => {
    await snapshotServer?.close();
    throw error instanceof Refused ? new IsletError("unauthorized", error.message) : error;
  });
  if (registered.gatewayToken) {
    gatewayToken = registered.gatewayToken;
    state.saveGatewayToken(gatewayToken);
  }
  let gateway: RunningGateway | undefined;
  // A control plane that answers revocations with the poll: the gateway asks itself only when no poll came back
  // for a poll's wait and more (so a hosted control plane gets one request a poll, not one every 10 s as well).
  const fed = (r: AgentRegistered) => (r.pollRevocations ? { revocationsFedMs: (Math.max(r.pollWaitSeconds, r.pollIdleSeconds ?? 0) + 35) * 1000 } : {});
  if (gatewayListen && gatewayToken) {
    try {
      gateway = await startRegisteredGateway({ brokerUrl: controlPlane, token: gatewayToken, listen: gatewayListen, ...(options.gateway?.hostSuffix ? { hostSuffix: options.gateway.hostSuffix } : {}), ...(options.fetch ? { fetch: options.fetch } : {}), logger, agent: true, ...fed(registered) });
    } catch (error) {
      // The token kept here no longer names this agent's gateway (it was revoked and enrolled again): ask for a new one.
      if (!(error instanceof Error && /does not know this gateway token/.test(error.message))) throw error;
      registered = await register(true);
      gatewayToken = registered.gatewayToken!;
      state.saveGatewayToken(gatewayToken);
      gateway = await startRegisteredGateway({ brokerUrl: controlPlane, token: gatewayToken, listen: gatewayListen, ...(options.gateway?.hostSuffix ? { hostSuffix: options.gateway.hostSuffix } : {}), ...(options.fetch ? { fetch: options.fetch } : {}), logger, agent: true, ...fed(registered) });
    }
  }
  /** Where the agent dials its own gateway: the address it listens on, never its public name. */
  const localGateway = gatewayListen ? `http://${gatewayListen.host === "0.0.0.0" ? "127.0.0.1" : gatewayListen.host === "::" ? "[::1]" : gatewayListen.host}:${gatewayListen.port}` : undefined;
  const waitSeconds = Math.min(options.pollWaitSeconds ?? registered.pollWaitSeconds, registered.pollWaitSeconds);

  const status: AgentStatusFile = {
    pid: process.pid,
    version: options.version,
    controlPlane,
    agentId: registered.agentId,
    name: options.credential.name,
    startedAt: new Date().toISOString(),
    providers: Object.keys(options.providers),
    ...(gatewayUrl ? { gatewayUrl } : {}),
    running: 0,
    done: 0,
    refused: 0,
    failed: 0,
  };
  const saveStatus = () => {
    try {
      state.saveStatus(status);
    } catch (error) {
      logger.warn("The agent could not write its status file", { error });
    }
  };
  saveStatus();
  logger.info("Agent registered", { agent_id: registered.agentId, count: status.providers.length });

  /** Posts an answer until the control plane has it (or says the call is gone), kept on disk meanwhile. */
  const answer = async (id: string, body: unknown): Promise<void> => {
    state.savePending(id, body);
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      try {
        await post(`/v1/agent/calls/${encodeURIComponent(id)}/result`, body);
        state.clearPending(id);
        return;
      } catch (error) {
        if (error instanceof Refused) throw error;
        if (error instanceof IsletError && error.code === "not_found") return state.clearPending(id);
        // Refused as malformed: sending it again cannot help, and the call expires at the control plane.
        if (error instanceof IsletError && error.code === "invalid_spec") {
          logger.error("The control plane refused this agent's answer to a call", { call_id: id, error });
          return state.clearPending(id);
        }
        logger.info("The agent could not post an answer yet; it tries again", { call_id: id, error });
        await sleep(Math.min(30_000, 500 * 2 ** attempt), stop.signal);
      }
    }
  };

  const runControl = async (call: AgentCall): Promise<AgentControlResponse> => {
    const request = AgentControlRequest.parse(call.request);
    if (call.verb === "control.context" ? request.open.type !== "context" : request.open.type === "context") throw new IsletError("invalid_spec", `${call.verb} does not open ${request.open.type}`);
    if (!localGateway) throw new IsletError("backend_unavailable", "this agent runs no gateway, so it cannot reach an environment's control runtime; add gateway: to agent.yaml");
    return new Promise((resolve, reject) => {
      const out = { stdout: [] as Buffer[], stderr: [] as Buffer[], sizes: { stdout: 0, stderr: 0 } };
      let truncated = false;
      const keep = (channel: "stdout" | "stderr", data: Uint8Array) => {
        const room = AGENT_RUN_OUTPUT_LIMIT - out.sizes[channel];
        if (data.length > room) truncated = true;
        if (room <= 0) return;
        const part = Buffer.from(data.subarray(0, room));
        out[channel].push(part);
        out.sizes[channel] += part.length;
      };
      const connection = openControl({
        url: `${localGateway}/e/${encodeURIComponent(request.envId)}/control/`,
        token: request.token,
        open: request.open,
        WebSocket: WsWebSocket as unknown as typeof WebSocket,
        handlers: {
          opened: () => connection.closeStdin(),
          stdout: (data) => keep("stdout", data),
          stderr: (data) => keep("stderr", data),
          exit: (exit) => resolve({ ...exit, stdout: Buffer.concat(out.stdout).toString("base64"), stderr: Buffer.concat(out.stderr).toString("base64"), ...(truncated ? { truncated } : {}) }),
          error: (error) => reject(error),
        },
      });
      stop.signal.addEventListener("abort", () => connection.close(), { once: true });
    });
  };

  // The call's own secrets (the environment's secrets and credential) stay out of what the agent logs and posts.
  const run = (call: AgentCall): Promise<void> =>
    withContext({ env_id: typeof call.request.envId === "string" ? call.request.envId : undefined }, () => {
      const secrets = call.request.secrets && typeof call.request.secrets === "object" ? Object.values(call.request.secrets as Record<string, unknown>) : [];
      addSecrets([...secrets, (call.request.islet as { token?: unknown } | undefined)?.token, call.request.token].filter((value): value is string => typeof value === "string"));
      return runScoped(call);
    });

  const runScoped = async (call: AgentCall): Promise<void> => {
    const started = Date.now();
    const envId = typeof call.request.envId === "string" ? call.request.envId : undefined;
    const line = { call: call.id, provider: call.provider, verb: call.verb, ...(envId ? { envId } : {}) };
    const kept = state.pendingFor(call.id);
    // Run before, its answer not yet taken: post that answer, never run it twice.
    if (kept !== undefined) return answer(call.id, kept);
    // A call on the snapshot store names no provider.
    const onStore = (AGENT_STORE_VERBS as readonly string[]).includes(call.verb) && call.provider === "";
    const refused = onStore
      ? snapshotStore
        ? options.policy.deny.includes(call.verb) || (options.policy.allow && !options.policy.allow.includes(call.verb))
          ? `the agent's policy refuses ${call.verb}`
          : undefined
        : "this agent keeps no snapshot store"
      : !(call.verb in Verbs) && !(AGENT_CONTROL_VERBS as readonly string[]).includes(call.verb)
        ? `${call.verb} is not a call this agent runs`
        : options.providers[call.provider]
          ? refusal(options.policy, call.provider, call.verb)
          : `this agent has no provider ${call.provider}`;
    if (refused) {
      status.refused++;
      audit.write({ ts: new Date().toISOString(), ...line, outcome: "refused", code: "policy_denied", reason: refused });
      return answer(call.id, { error: { code: "policy_denied", message: refused, retryable: false } });
    }
    try {
      const response = onStore
        ? await runStoreCall(snapshotStore!.store, call.verb, call.request, options.snapshots?.spoolDir)
        : (AGENT_CONTROL_VERBS as readonly string[]).includes(call.verb)
        ? await runControl(call)
        : await options.providers[call.provider]!.call(call.verb as Verb, Verbs[call.verb as Verb].request.parse(call.request) as never);
      status.done++;
      audit.write({ ts: new Date().toISOString(), ...line, outcome: "ok", ms: Date.now() - started });
      await answer(call.id, { response: response ?? null });
    } catch (error) {
      if (error instanceof Refused) throw error;
      const wrapped = IsletError.wrap(error);
      status.failed++;
      audit.write({ ts: new Date().toISOString(), ...line, outcome: "error", code: wrapped.code, ms: Date.now() - started });
      logger.warn("A provider call failed on the agent", { call_id: call.id, verb: call.verb, error: wrapped });
      await answer(call.id, { error: { code: wrapped.code, message: redactSecrets(wrapped.message), retryable: wrapped.retryable } });
    }
  };

  const inFlight = new Map<string, Promise<void>>();
  let refusedBy: string | undefined;
  const loop = async () => {
    // Answers left from before a restart go first.
    for (const { id, body } of state.pending()) await answer(id, body).catch((error: unknown) => (error instanceof Refused ? (refusedBy = error.message) : undefined));
    let failures = 0;
    while (!stop.signal.aborted && !refusedBy) {
      if (inFlight.size >= concurrency) {
        await Promise.race([...inFlight.values(), sleep(30_000, stop.signal)]);
      }
      try {
        const revocations = registered.pollRevocations && gateway ? { revocations: { ...(gateway.gateway.revocations.cursor() ? { after: gateway.gateway.revocations.cursor() } : {}) } } : {};
        // Adaptive polling (a hosted control plane): the poll names the agent, so an idle one is answered without the database.
        const adaptive = registered.pollIdleSeconds ? { agentId: registered.agentId } : {};
        const polled = AgentPollResponse.parse(await post("/v1/agent/poll", { waitSeconds: inFlight.size >= concurrency ? 0 : waitSeconds, working: [...inFlight.keys()], max: Math.max(1, concurrency - inFlight.size), ...revocations, ...adaptive }, (waitSeconds + 30) * 1000));
        if (polled.revocations && gateway) gateway.gateway.revocations.apply(polled.revocations);
        failures = 0;
        status.lastPollAt = new Date().toISOString();
        delete status.lastError;
        for (const call of polled.calls) {
          if (inFlight.has(call.id)) continue;
          const job = run(call)
            .catch((error: unknown) => {
              if (error instanceof Refused) refusedBy = error.message;
              else logger.warn("A call failed in the agent", { call_id: call.id, error });
            })
            .finally(() => {
              inFlight.delete(call.id);
              status.running = inFlight.size;
              saveStatus();
            });
          inFlight.set(call.id, job);
        }
        status.running = inFlight.size;
        saveStatus();
        // Nothing new and nobody using it: come back when the control plane said (a call queued meanwhile waits at
        // most this long; calls in flight renew their leases, far longer, on that poll).
        if (polled.nextPollSeconds && !polled.calls.length) await sleep(polled.nextPollSeconds * 1000, stop.signal);
      } catch (error) {
        if (stop.signal.aborted) break;
        if (error instanceof Refused) {
          refusedBy = error.message;
          break;
        }
        failures++;
        status.lastError = error instanceof Error ? error.message : String(error);
        saveStatus();
        logger.warn("The agent could not reach the control plane; it tries again", { error, attempt: failures });
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), stop.signal);
      }
    }
    await Promise.allSettled(inFlight.values());
    if (refusedBy) {
      status.lastError = refusedBy;
      logger.error("The agent stops: the control plane refused its credential", { reason: refusedBy });
    }
    status.stoppedAt = new Date().toISOString();
    saveStatus();
    await gateway?.close().catch(() => undefined);
    await snapshotServer?.close().catch(() => undefined);
    if (refusedBy) throw new IsletError("unauthorized", refusedBy);
  };
  const done = loop();
  // `done` rejects when the credential is refused; whoever awaits it hears that, and nobody else is told twice.
  done.catch(() => undefined);
  return {
    agentId: registered.agentId,
    gatewayUrl,
    snapshotUrl: snapshotServer?.url,
    done,
    revocationCursor: () => gateway?.gateway.revocations.cursor(),
    close: async () => {
      stop.abort();
      await done.catch(() => undefined);
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}
