import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createLogger, initTracing, type Logger, type Tracing } from "@islet/telemetry";
import { createBroker, type Broker } from "../broker/broker.ts";
import { createBrokerHandler } from "../broker/http.ts";
import { hostedS3Credentials, OidcTokenSource, registerHostedSecrets, type HostedCredentialOptions } from "./credentials.ts";
import { IdleGate, s3JsonObject, s3MarkerStore } from "./idle.ts";
import { AgentPresence } from "./presence.ts";
import { hostedProfile, type Env, type HostedProfile } from "./profile.ts";

/**
 * The control plane as one Vercel function (Bun runtime): `api/islet.ts` exports what this returns. Each function
 * instance builds the broker once, on its first request, and serves every request through the broker's own
 * node:http handler, on a server of its own bound to 127.0.0.1 on a port the system picks (the loopback bridge):
 * the handler is the same one `islet server start` serves, unchanged.
 *
 * What a function may and may not do, and how this keeps to it:
 * - nothing is written outside /tmp (dataDir is /tmp/islet; the key and the audit log are not files);
 * - nothing runs after the response: background jobs run only when Vercel Cron calls /internal/tick/<job>, and
 *   the response's stream ends only once the spans it made are exported (Tracing.flush);
 * - anything held in memory (credentials, caches, the bridge itself) is safe to lose: an instance may be
 *   stopped between requests, or in the middle of one at maxDuration, and the next starts afresh;
 * - a bridge that cannot start, or stops answering, is a 503 at once, never a request left to hang; a broken one
 *   is closed (its server and its Postgres pools) before the next is built, and a 503 never says why (the log does);
 * - every secret of the contract is registered for redaction before anything is logged: the variables, the
 *   connection strings' passwords, each request's OIDC token and the role credentials STS gives for it;
 * - a tick with nothing to do answers from the idle marker (idle.ts) without building the broker or touching
 *   Postgres, so Neon can scale to zero while no agent is online;
 * - an idle agent's poll answers from its signal in S3 (presence.ts), the same way, so an online agent nobody is
 *   using keeps neither the database awake nor an instance busy.
 */
export interface HostedHandlerOptions extends HostedCredentialOptions {
  /** A broker already built (tests); otherwise the hosted profile builds one from `env`. */
  broker?: (env: Env, credentials: OidcTokenSource) => Promise<Broker>;
  /** How long a request may take end to end through the bridge before it is a 503: under maxDuration. */
  requestTimeoutMs?: number;
  /** The idle gate (tests); otherwise the hosted profile's marker when it has one. False: every tick runs. */
  idleGate?: IdleGate | false;
  /** Adaptive polling's signals (tests); otherwise the hosted profile's, when it has them. False: none. */
  agentPresence?: AgentPresence | false;
  /** The longest an event stream stays open (HttpOptions.streamMaxMs). */
  streamMaxMs?: number;
  logger?: Logger;
}

export interface HostedHandler {
  fetch(request: Request): Promise<Response>;
  /** Stops this instance's bridge and broker (tests; Vercel stops a function without it). */
  close(): Promise<void>;
  /** The bridge's address once started, for tests. */
  readonly bridgeUrl: string | undefined;
  /** The bridge's server once started, for tests that break it. */
  readonly bridgeServer: Server | undefined;
}

/** Vercel's maximum duration for the function (vercel.json): what every bound below is kept under. */
export const MAX_DURATION_SECONDS = 60;

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "host", "content-length"]);

const TICK_PATH = /^\/internal\/tick\/([a-z][a-z-]{0,31})$/;
/** Requests that make no work for a job: they never mark the idle marker due. */
const NO_WORK = /^\/(?:healthz|readyz|\.well-known\/|v1\/internal\/revocations$)/;

const bearerMatches = (header: string | null, secret: string): boolean => {
  const given = Buffer.from(header ?? "", "utf8");
  const wanted = Buffer.from(`Bearer ${secret}`, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};

const unavailable = (message: string, retryAfter = 5) =>
  new Response(JSON.stringify({ error: { code: "backend_unavailable", message, retryable: true } }), {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": String(retryAfter), "cache-control": "no-store" },
  });

interface Instance {
  broker: Broker;
  server: Server;
  url: string;
  tracing: Tracing;
}

export function createHostedHandler(env: Env = process.env, options: HostedHandlerOptions = {}): HostedHandler {
  registerHostedSecrets(env);
  const logger = options.logger ?? createLogger({ service: "islet-broker" });
  const tokens = new OidcTokenSource(env);
  const requestTimeoutMs = options.requestTimeoutMs ?? (MAX_DURATION_SECONDS - 5) * 1000;
  let starting: Promise<Instance> | undefined;
  let current: Instance | undefined;
  let profiled: { profile?: HostedProfile; gate?: IdleGate; presence?: AgentPresence } | undefined;
  /** The hosted profile, read once; a profile that cannot be read leaves the gate off (the broker then says why). */
  const profileOnce = () => {
    if (profiled) return profiled;
    profiled = {};
    if (options.agentPresence) profiled.presence = options.agentPresence;
    if (options.broker && options.idleGate === undefined) return profiled;
    try {
      if (!options.broker) profiled.profile = hostedProfile(env);
    } catch {
      return profiled;
    }
    const signals = profiled.profile?.agentSignals;
    if (signals && options.agentPresence === undefined) {
      const credentials = hostedS3Credentials(profiled.profile!.s3, env, tokens, options);
      profiled.presence = new AgentPresence({
        object: (name) => s3JsonObject({ ...signals, key: `${signals.prefix}${name}.json`, credentials }),
        idleSeconds: profiled.profile!.config.agents.pollIdleSeconds!,
      });
    }
    if (options.idleGate !== undefined) {
      if (options.idleGate) profiled.gate = options.idleGate;
      return profiled;
    }
    const profile = profiled.profile!;
    if (profile.idle) {
      profiled.gate = new IdleGate({
        store: s3MarkerStore({ ...profile.idle, credentials: hostedS3Credentials(profile.s3, env, tokens, options) }),
        logger,
        // With adaptive polling only busy polls mark the agent online (below), and an agent is busy while it is
        // hot: the ticks run for that, the write interval and a margin after its last busy poll, 4 minutes.
        ...(profile.config.agents.pollIdleSeconds
          ? { offlineAfterMs: profile.config.agents.hotSeconds * 1000, agentWriteMs: 60_000 }
          : { offlineAfterMs: profile.config.agents.offlineAfterSeconds * 1000 }),
      });
    }
    return profiled;
  };

  const build = async (): Promise<Instance> => {
    const tracing = await initTracing({ service: "islet-broker", env: env as NodeJS.ProcessEnv });
    let broker: Broker;
    if (options.broker) broker = await options.broker(env, tokens);
    else {
      const profile = profileOnce().profile ?? hostedProfile(env);
      const gate = profileOnce().gate;
      broker = await createBroker({
        config: profile.config,
        env: env as NodeJS.ProcessEnv,
        logger,
        policy: profile.policy,
        snapshotCredentials: hostedS3Credentials(profile.s3, env, tokens, options),
        ...(gate ? { ticksIdle: async () => (await gate.decide()).skip } : {}),
        ...(profileOnce().presence ? { agentSignals: profileOnce().presence! } : {}),
      });
    }
    const handler = createBrokerHandler(broker, { logger, streamMaxMs: options.streamMaxMs ?? (MAX_DURATION_SECONDS - 10) * 1000 });
    const server = createServer((req, res) => void handler(req, res));
    // Nothing reaches it but this instance's own requests: loopback, on a port the system picks.
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => (server.off("error", reject), resolve()));
      });
    } catch (error) {
      await broker.close().catch(() => undefined);
      throw error;
    }
    server.unref();
    const { port } = server.address() as AddressInfo;
    return { broker, server, url: `http://127.0.0.1:${port}`, tracing };
  };

  /** Closes an instance that is being replaced, its Postgres pools first, without holding up the request. */
  const retire = (old: Instance): void => {
    void (async () => {
      old.server.closeAllConnections();
      old.server.close();
      await old.broker.close();
      await old.tracing.shutdown(2000);
    })().catch((error: unknown) => logger.warn("A broken instance of the control plane did not close cleanly", { error }));
  };

  const instance = async (): Promise<Instance> => {
    if (current?.server.listening) return current;
    if (current) {
      retire(current);
      current = undefined;
      starting = undefined;
    }
    starting ??= build().then(
      (built) => (current = built),
      (error: unknown) => {
        starting = undefined;
        throw error;
      },
    );
    return starting;
  };

  const forward = async (request: Request, target: Instance): Promise<Response> => {
    const url = new URL(request.url);
    const headers = new Headers();
    request.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name)) headers.set(name, value);
    });
    // The broker reads the public scheme and host from its config, and the client's address from x-forwarded-for.
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
    headers.set("x-forwarded-host", url.host);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("the request took longer than the function may run")), requestTimeoutMs);
    request.signal?.addEventListener("abort", () => abort.abort(request.signal.reason), { once: true });
    let upstream: Response;
    try {
      upstream = await fetch(`${target.url}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        redirect: "manual",
        signal: abort.signal,
        ...(request.body && !["GET", "HEAD"].includes(request.method) ? { body: request.body, duplex: "half" } : {}),
      } as RequestInit);
    } catch (error) {
      clearTimeout(timer);
      if (abort.signal.aborted) return unavailable("the control plane did not answer in time; try again");
      // The bridge is gone (a broken instance): the next request builds it again.
      if (current === target) current = undefined;
      starting = undefined;
      retire(target);
      logger.warn("The control plane's loopback bridge did not answer; this instance starts it again on its next request", { error });
      return unavailable("the control plane is restarting; try again in a moment", 1);
    }
    const out = new Headers();
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name)) out.append(name, value);
    });
    // The body passes through as it comes (event streams too); it ends once the spans the request made are out.
    const body = upstream.body;
    if (!body) {
      clearTimeout(timer);
      await target.tracing.flush(2000);
      return new Response(null, { status: upstream.status, headers: out });
    }
    const reader = body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            clearTimeout(timer);
            await target.tracing.flush(2000);
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          clearTimeout(timer);
          controller.error(error);
        }
      },
      cancel(reason) {
        clearTimeout(timer);
        abort.abort(reason);
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: out });
  };

  return {
    get bridgeUrl() {
      return current?.url;
    },
    get bridgeServer() {
      return current?.server;
    },
    async fetch(request: Request): Promise<Response> {
      tokens.note(request.headers.get("x-vercel-oidc-token"));
      const { gate, presence } = profileOnce();
      const path = new URL(request.url).pathname;
      if (presence && path === "/v1/agent/poll" && request.method === "POST") {
        // An idle agent's poll: answered from its signal when nothing needs the database, else passed on as sent.
        const text = await request.text();
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
        }
        const credential = /^Bearer\s+(isla_\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
        const answer = await presence.answerIdlePoll(credential, body, gate ? () => gate.lastComputedAt() : undefined).catch((error: unknown) => {
          logger.warn("An agent's signal could not be read; its poll goes to the database", { error });
          return undefined;
        });
        if (answer) return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", "x-islet-answered": "signal" } });
        request = new Request(request.url, { method: request.method, headers: request.headers, body: text, signal: request.signal });
      }
      const tick = gate ? TICK_PATH.exec(path) : null;
      const cronSecret = env.CRON_SECRET?.trim();
      let decision: Awaited<ReturnType<IdleGate["decide"]>> | undefined;
      if (gate && tick && cronSecret && bearerMatches(request.headers.get("authorization"), cronSecret)) {
        decision = await gate.decide();
        if (decision.skip) {
          return new Response(JSON.stringify({ job: tick[1], ran: false, reason: "idle", message: "idle, skipped: no agent is online and no job has work due", dueAt: decision.dueAt }), {
            status: 200,
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          });
        }
      }
      let target: Instance;
      try {
        target = await instance();
      } catch (error) {
        logger.error("The control plane could not start in this function instance", { error });
        // The cause stays in the log: it may name the database's host or a variable's value.
        return unavailable("the control plane could not start; try again later", 30);
      }
      if (!gate) return forward(request, target);
      if (decision) {
        // A tick that ran: once it has finished, the next due time, computed while no agent is online.
        const response = await forward(request, target);
        const body = await response.arrayBuffer();
        if (response.ok && !decision.skip && decision.why !== "agent-online") await gate.recompute(target.broker.store.db);
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      let response = await forward(request, target);
      if (path === "/v1/agent/poll" && response.ok) {
        // An agent's poll the broker accepted: the agent is online, so the ticks run. With adaptive polling, only
        // while it is in use (calls, or hot): an idle agent's hourly poll to the database leaves the ticks idle.
        let busy = true;
        if (presence) {
          const text = await response.text();
          const polled = (() => {
            try {
              return JSON.parse(text) as { calls?: unknown[]; nextPollSeconds?: number };
            } catch {
              return undefined;
            }
          })();
          busy = !polled || !!polled.calls?.length || !polled.nextPollSeconds;
          response = new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        if (busy) await gate.agentPolled();
        // A poll makes no work for a job: a busy one keeps the ticks running anyway, and an idle agent's hourly
        // poll to the database must not wake them (nor Postgres) again.
        return response;
      }
      // Its work is committed once the broker answers: the next tick runs (a stream's later events make none).
      if (!tick && !NO_WORK.test(path)) await gate.workMayExist();
      return response;
    },
    async close(): Promise<void> {
      const running = current ?? (await starting?.catch(() => undefined));
      current = undefined;
      starting = undefined;
      if (!running) return;
      running.server.closeAllConnections();
      await new Promise<void>((resolve) => running.server.close(() => resolve()));
      await running.broker.close();
      await running.tracing.shutdown(2000);
    },
  };
}
