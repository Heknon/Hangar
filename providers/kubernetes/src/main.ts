import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@islet/provider-kit";
import { createLogger } from "@islet/telemetry";
import { kubernetesProvider, loadConfig } from "./index.ts";

/** `hangar provider serve kubernetes [--config file] <verb>`, or `--serve` for HTTP (ISLET_PROVIDER_TOKEN). */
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
  const provider = kubernetesProvider({ config: loadConfig(values.config ?? process.env.ISLET_K8S_CONFIG) });
  if (values.serve) {
    const token = process.env.ISLET_PROVIDER_TOKEN;
    if (!token) throw new Error("--serve needs ISLET_PROVIDER_TOKEN");
    const server = await serveProvider(provider, Number(values.port), { token }, values.host);
    createLogger({ service: "hangar-provider-kubernetes" }).info("Listening", { address: server.address() });
  } else {
    await runCli(provider, positionals);
  }
}
