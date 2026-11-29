#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { configFromArgs, dockerProvider } from "./index.ts";

const { config, positionals, serve } = configFromArgs(process.argv.slice(2));
const provider = dockerProvider(config);

if (serve) {
  if (!serve.token) throw new Error("--serve needs --token (or HANGAR_DOCKER_TOKEN)");
  await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
  createLogger({ service: "hangar-provider-docker" }).info("Listening", { url: `http://${serve.host}:${serve.port}` });
} else {
  await runCli(provider, positionals);
}
