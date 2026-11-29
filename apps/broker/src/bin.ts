#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { parseArgs } from "node:util";
import { loadBrokerConfig, loadGatewayConfig } from "./config.ts";
import { createLogger, initTracing } from "@hangar/telemetry";
import { startBroker, startGateway } from "./server.ts";

const usage = "usage: hangar-broker <serve|gateway> --config <file.yaml>\n";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { config: { type: "string", short: "c" } } });
const command = positionals[0];
const configPath = values.config;
if ((command !== "serve" && command !== "gateway") || !configPath) {
  process.stderr.write(usage);
  process.exit(2);
}

const service = command === "serve" ? "hangar-broker" : "hangar-gateway";
// Exports only when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise tracing does nothing.
const tracing = await initTracing({ service });
const running =
  command === "serve" ? await startBroker(loadBrokerConfig(configPath)) : await startGateway(loadGatewayConfig(configPath));
createLogger({ service }).info("Listening", { url: running.url });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void running.close().then(() => tracing.shutdown()).then(() => process.exit(0)));
}
