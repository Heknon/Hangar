#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { devpodProvider, loadConfig } from "./index.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    serve: { type: "boolean" },
    port: { type: "string", default: "8788" },
    host: { type: "string", default: "127.0.0.1" },
  },
});

const provider = devpodProvider({ config: loadConfig(values.config ?? process.env.HANGAR_DEVPOD_CONFIG) });

if (values.serve) {
  const token = process.env.HANGAR_PROVIDER_TOKEN;
  if (!token) throw new Error("--serve needs HANGAR_PROVIDER_TOKEN");
  const server = await serveProvider(provider, Number(values.port), { token }, values.host);
  process.stderr.write(`hangar-provider-devpod listening on ${JSON.stringify(server.address())}\n`);
} else {
  await runCli(provider, positionals);
}
