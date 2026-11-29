import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { devpodProvider, loadConfig } from "./index.ts";

/** `hangar provider serve devpod [--config file] <verb>`, or `--serve` for HTTP (HANGAR_PROVIDER_TOKEN). */
export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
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
    createLogger({ service: "hangar-provider-devpod" }).info("Listening", { address: server.address() });
  } else {
    await runCli(provider, positionals);
  }
}
