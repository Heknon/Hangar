#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadBrokerConfig, loadGatewayConfig } from "./config.ts";
import { createLogger } from "@hangar/telemetry";
import { startBroker, startGateway } from "./server.ts";

const usage = "usage: hangar-broker <serve|gateway> --config <file.yaml>\n";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { config: { type: "string", short: "c" } } });
const command = positionals[0];
const configPath = values.config;
if ((command !== "serve" && command !== "gateway") || !configPath) {
  process.stderr.write(usage);
  process.exit(2);
}

const running =
  command === "serve" ? await startBroker(loadBrokerConfig(configPath)) : await startGateway(loadGatewayConfig(configPath));
createLogger({ service: command === "serve" ? "hangar-broker" : "hangar-gateway" }).info("Listening", { url: running.url });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void running.close().then(() => process.exit(0)));
}
