import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { configFromArgs, dockerProvider } from "./index.ts";

/** `hangar provider serve docker [options] <verb>`: one verb over the CLI transport, or `--serve <port>` for HTTP. */
export async function main(argv: string[]): Promise<void> {
  const { config, positionals, serve } = configFromArgs(argv);
  const provider = dockerProvider(config);
  if (serve) {
    if (!serve.token) throw new Error("--serve needs --token (or HANGAR_DOCKER_TOKEN)");
    await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
    createLogger({ service: "hangar-provider-docker" }).info("Listening", { url: `http://${serve.host}:${serve.port}` });
  } else {
    await runCli(provider, positionals);
  }
}
