#!/usr/bin/env node
import { runCli, serveProvider } from "@hangar/provider-kit";
import { configFromArgs, sshProvider } from "./index.ts";

const { config, positionals, serve } = configFromArgs(process.argv.slice(2));
const provider = sshProvider(config);

if (serve) {
  if (!serve.token) throw new Error("--serve needs --token (or HANGAR_SSH_TOKEN)");
  await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
  process.stderr.write(`[hangar-ssh] serving on http://${serve.host}:${serve.port}\n`);
} else {
  await runCli(provider, positionals);
}
