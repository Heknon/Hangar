import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { kubernetesProvider, loadConfig } from "./index.ts";

/** `hangar provider serve kubernetes [--config file] <verb>`, or `--serve` for HTTP (HANGAR_PROVIDER_TOKEN). */
export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      serve: { type: "boolean" },
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
    },
  });
  const provider = kubernetesProvider({ config: loadConfig(values.config ?? process.env.HANGAR_K8S_CONFIG) });
  if (values.serve) {
    const token = process.env.HANGAR_PROVIDER_TOKEN;
    if (!token) throw new Error("--serve needs HANGAR_PROVIDER_TOKEN");
    const server = await serveProvider(provider, Number(values.port), { token }, values.host);
    createLogger({ service: "hangar-provider-kubernetes" }).info("Listening", { address: server.address() });
  } else {
    await runCli(provider, positionals);
  }
}
