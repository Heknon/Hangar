import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrokerConfig, GatewayFileConfig } from "./config.ts";
import { createAuthenticator, type Authenticator } from "./broker/auth.ts";
import { createBroker, type Broker, type BrokerOptions } from "./broker/broker.ts";
import { createBrokerServer, listen } from "./broker/http.ts";
import { createGateway, type Gateway } from "./gateway/gateway.ts";

export interface RunningBroker {
  broker: Broker;
  server: Server;
  url: string;
  close(): Promise<void>;
}

export interface StartBrokerOptions extends Omit<BrokerOptions, "config"> {
  authenticate?: Authenticator;
  eventPollMs?: number;
  /** Disable the reaper timer (tests call `broker.reap()` directly). */
  reaper?: boolean;
}

const urlOf = (server: Server, host: string) => {
  const { port } = server.address() as AddressInfo;
  return `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;
};

export async function startBroker(config: BrokerConfig, options: StartBrokerOptions = {}): Promise<RunningBroker> {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const { authenticate, eventPollMs, reaper, ...brokerOptions } = options;
  const broker = await createBroker({ ...brokerOptions, config });
  const server = createBrokerServer(broker, { authenticate: authenticate ?? createAuthenticator(config.auth), eventPollMs });
  await listen(server, config.listen.port, config.listen.host);
  const timer = reaper === false ? undefined : setInterval(() => void broker.reap().catch(() => undefined), config.reaper.intervalSeconds * 1000);
  timer?.unref();
  return {
    broker,
    server,
    url: urlOf(server, config.listen.host),
    async close() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      broker.close();
    },
  };
}

export interface RunningGateway {
  gateway: Gateway;
  url: string;
  close(): Promise<void>;
}

export async function startGateway(config: GatewayFileConfig, overrides: { fetch?: typeof fetch } = {}): Promise<RunningGateway> {
  const section = config.gateway;
  const gateway = createGateway({
    brokerUrl: section.brokerUrl ?? config.publicUrl,
    issuer: config.publicUrl,
    gatewaySecret: config.gatewaySecret,
    hostSuffix: section.hostSuffix ?? config.gatewayHostSuffix,
    idleTimeoutMs: section.idleTimeoutMinutes * 60_000,
    activityIntervalMs: section.activityIntervalSeconds * 1000,
    ...overrides,
  });
  await listen(gateway.server, section.listen.port, section.listen.host);
  return { gateway, url: urlOf(gateway.server, section.listen.host), close: () => gateway.close() };
}
