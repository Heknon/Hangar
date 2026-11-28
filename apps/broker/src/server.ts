import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrokerConfig, GatewayFileConfig } from "./config.ts";
import { createBroker, type Broker, type BrokerOptions } from "./broker/broker.ts";
import { createBrokerServer, listen } from "./broker/http.ts";
import { defaultUiDir, staticHandler } from "./broker/static.ts";
import { createGateway, type Gateway } from "./gateway/gateway.ts";
import { createLogger, registerSecret, setTelemetryKey, telemetryKeyConfigured, type Logger } from "@hangar/telemetry";

export interface RunningBroker {
  broker: Broker;
  server: Server;
  url: string;
  close(): Promise<void>;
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
  for (const address of config.alsoListen) {
    const port = address.port ?? (server.address() as AddressInfo).port;
    try {
      extra.push(await listen(createBrokerServer(broker, httpOptions), port, address.host));
    } catch (error) {
      logger.warn("Not listening on an extra address (alsoListen) because it is not available here", { address: `${address.host}:${port}`, error });
    }
  }
  const timer = reaper === false ? undefined : setInterval(() => void broker.reap().catch(() => undefined), config.reaper.intervalSeconds * 1000);
  timer?.unref();
  const recovery = reaper === false ? undefined : setInterval(() => void broker.recover().catch(() => undefined), config.reaper.recoverIntervalSeconds * 1000);
  recovery?.unref();
  const refresh = reaper === false ? undefined : setInterval(() => void broker.forges.refreshDue().catch(() => undefined), config.reaper.forgeRefreshIntervalSeconds * 1000);
  refresh?.unref();
  return {
    broker,
    server,
    url: urlOf(server, config.listen.host),
    async close() {
      clearInterval(timer);
      clearInterval(recovery);
      clearInterval(refresh);
      for (const each of [server, ...extra]) {
        each.closeAllConnections();
        await new Promise<void>((resolve) => each.close(() => resolve()));
      }
      await broker.close();
    },
  };
}

export interface RunningGateway {
  gateway: Gateway;
  url: string;
  close(): Promise<void>;
}

export async function startGateway(config: GatewayFileConfig, overrides: { fetch?: typeof fetch; logger?: Logger } = {}): Promise<RunningGateway> {
  const section = config.gateway;
  const logger = overrides.logger ?? createLogger({ service: "hangar-gateway" });
  // A gateway in the broker's process uses the broker's key. A gateway of its own needs telemetry.hashKey for
  // its pseudonyms to match the broker's; without one it uses a key of its own and says so.
  if (config.telemetry.hashKey && !telemetryKeyConfigured()) setTelemetryKey(config.telemetry.hashKey);
  else if (!telemetryKeyConfigured()) logger.warn("telemetry.hashKey is not set, so the gateway's user pseudonyms do not match the broker's; set the broker's hashKey here too");
  registerSecret(config.gatewaySecret);
  const gateway = createGateway({
    brokerUrl: section.brokerUrl ?? config.publicUrl,
    issuer: config.publicUrl,
    gatewaySecret: config.gatewaySecret,
    hostSuffix: section.hostSuffix ?? config.gatewayHostSuffix,
    idleTimeoutMs: section.idleTimeoutMinutes * 60_000,
    activityIntervalMs: section.activityIntervalSeconds * 1000,
    metricsToken: config.telemetry.metricsTokenEnv ? process.env[config.telemetry.metricsTokenEnv] : undefined,
    ...overrides,
    logger,
  });
  await listen(gateway.server, section.listen.port, section.listen.host);
  return { gateway, url: urlOf(gateway.server, section.listen.host), close: () => gateway.close() };
}
