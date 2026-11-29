import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { configFromArgs, sshProvider } from "./index.ts";

/** `hangar provider serve ssh [options] <verb>`: one verb over the CLI transport, or `--serve <port>` for HTTP. */
export async function main(argv: string[]): Promise<void> {
  const { config, positionals, serve } = configFromArgs(argv);
  const provider = sshProvider(config);
  if (serve) {
    if (!serve.token) throw new Error("--serve needs --token (or HANGAR_SSH_TOKEN)");
    await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
    createLogger({ service: "hangar-provider-ssh" }).info("Listening", { url: `http://${serve.host}:${serve.port}` });
  } else {
    await runCli(provider, positionals);
  }
}
