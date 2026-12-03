import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrokerConfig, GatewayFileConfig } from "./config.ts";
import { createBroker, metricsToken, type Broker, type BrokerOptions } from "./broker/broker.ts";
import { createBrokerServer, listen } from "./broker/http.ts";
import { defaultUiDir, staticHandler } from "./broker/static.ts";
import { createGateway, type Gateway } from "./gateway/gateway.ts";
import { createLogger, registerSecret, setTelemetryKey, telemetryKeyConfigured, type Logger } from "@hangar/telemetry";
import type { Metrics } from "@hangar/telemetry/metrics";

export interface RunningBroker {
  broker: Broker;
  server: Server;
  url: string;
  /** The metrics listener's URL, when `telemetry.metrics.listen` is set. */
  metricsUrl?: string;
  close(): Promise<void>;
}

const bearerMatches = (header: string | undefined, token: string) => {
  const presented = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
};

/** GET /metrics on a listener of its own, behind the bearer token when one is configured. */
async function startMetricsListener(metrics: Metrics, listenAt: { host: string; port: number }, token: string | undefined): Promise<Server> {
  const server = createServer((req, res) => {
    if (token && !bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, { "content-type": "text/plain" }).end("GET /metrics needs the bearer token named by telemetry.metrics.tokenEnv\n");
      return;
    }
    if ((req.url ?? "").split("?")[0] !== "/metrics" || req.method !== "GET") {
      res.writeHead(404, { "content-type": "text/plain" }).end("only GET /metrics is served here\n");
      return;
    }
    metrics.handler(req, res);
  });
  return listen(server, listenAt.port, listenAt.host);
}

export interface StartBrokerOptions extends Omit<BrokerOptions, "config"> {
  eventPollMs?: number;
  /** Disable the reaper and recovery timers (tests call `broker.reap()` and `broker.recover()` directly). */
  reaper?: boolean;
}

const urlOf = (server: Server, host: string) => {
  const { port } = server.address() as AddressInfo;
  return `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;
};

export async function startBroker(config: BrokerConfig, options: StartBrokerOptions = {}): Promise<RunningBroker> {
  const { eventPollMs, reaper, ...brokerOptions } = options;
  const logger = brokerOptions.logger ?? createLogger({ service: "hangar-broker" });
  const broker = await createBroker({ ...brokerOptions, logger, config });
  const uiDir = config.ui.dir ?? defaultUiDir();
  const httpOptions = { eventPollMs, ui: uiDir ? staticHandler(uiDir) : undefined };
  const server = createBrokerServer(broker, httpOptions);
  try {
    await listen(server, config.listen.port, config.listen.host);
  } catch (error) {
    await broker.close();
    throw error;
  }
  const extra: Server[] = [];
  const timers: NodeJS.Timeout[] = [];
  let metricsServer: Server | undefined;
  const close = async () => {
    for (const timer of timers) clearInterval(timer);
    for (const each of [server, ...extra, ...(metricsServer ? [metricsServer] : [])]) {
      if (!each.listening) continue;
      each.closeAllConnections();
      await new Promise<void>((resolve) => each.close(() => resolve()));
    }
    await broker.close();
  };
  const metricsAt = config.telemetry.metrics.listen;
  try {
    for (const address of config.alsoListen) {
      const port = address.port ?? (server.address() as AddressInfo).port;
      try {
        extra.push(await listen(createBrokerServer(broker, httpOptions), port, address.host));
      } catch (error) {
        logger.warn("Not listening on an extra address (alsoListen) because it is not available here", { address: `${address.host}:${port}`, error });
      }
    }
    // A metrics port that is taken fails the start, and closes everything already open.
    metricsServer = metricsAt ? await startMetricsListener(broker.metrics.metrics, metricsAt, broker.metricsToken) : undefined;
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  if (reaper !== false) {
    timers.push(setInterval(() => void broker.reap().catch(() => undefined), config.reaper.intervalSeconds * 1000));
    timers.push(setInterval(() => void broker.recover().catch(() => undefined), config.reaper.recoverIntervalSeconds * 1000));
    timers.push(setInterval(() => void broker.forges.refreshDue().catch(() => undefined), config.reaper.forgeRefreshIntervalSeconds * 1000));
    for (const timer of timers) timer.unref();
  }
  return {
    broker,
    server,
    url: urlOf(server, config.listen.host),
    ...(metricsServer && metricsAt ? { metricsUrl: urlOf(metricsServer, metricsAt.host) } : {}),
    close,
  };
}

export interface RunningGateway {
  gateway: Gateway;
  url: string;
  metricsUrl?: string;
  close(): Promise<void>;
}

export async function startGateway(config: GatewayFileConfig, overrides: { fetch?: typeof fetch; logger?: Logger; linkCheckMs?: number; previewTunnelMaxMs?: number; upgradeTimeoutMs?: number; linkChannels?: number } = {}): Promise<RunningGateway> {
  const section = config.gateway;
  const logger = overrides.logger ?? createLogger({ service: "hangar-gateway" });
  // A gateway in the broker's process uses the broker's key. A gateway of its own needs telemetry.hashKey for
  // its pseudonyms to match the broker's; without one it uses a key of its own and says so.
  if (config.telemetry.hashKey && !telemetryKeyConfigured()) setTelemetryKey(config.telemetry.hashKey);
  else if (!telemetryKeyConfigured()) logger.warn("telemetry.hashKey is not set, so the gateway's user pseudonyms do not match the broker's; set the broker's hashKey here too");
  registerSecret(config.gatewaySecret);
  const token = metricsToken(config.telemetry.metrics.tokenEnv, process.env);
  registerSecret(token);
  const gateway = createGateway({
    brokerUrl: section.brokerUrl ?? config.publicUrl,
    issuer: config.publicUrl,
    gatewaySecret: config.gatewaySecret,
    hostSuffix: section.hostSuffix ?? config.gatewayHostSuffix,
    publicUrl: config.gatewayUrl,
    idleTimeoutMs: section.idleTimeoutMinutes * 60_000,
    activityIntervalMs: section.activityIntervalSeconds * 1000,
    ...overrides,
    logger,
  });
  try {
    await listen(gateway.server, section.listen.port, section.listen.host);
  } catch (error) {
    await gateway.close().catch(() => undefined);
    throw error;
  }
  const metricsAt = config.telemetry.metrics.listen;
  let metricsServer: Server | undefined;
  try {
    metricsServer = metricsAt ? await startMetricsListener(gateway.metrics.metrics, metricsAt, token) : undefined;
  } catch (error) {
    // A metrics port that is taken fails the start, and closes the gateway already listening.
    await gateway.close().catch(() => undefined);
    throw error;
  }
  return {
    gateway,
    url: urlOf(gateway.server, section.listen.host),
    ...(metricsServer && metricsAt ? { metricsUrl: urlOf(metricsServer, metricsAt.host) } : {}),
    async close() {
      if (metricsServer) await new Promise<void>((resolve) => metricsServer!.close(() => resolve()));
      await gateway.close();
    },
  };
}
