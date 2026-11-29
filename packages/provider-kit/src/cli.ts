import { text } from "node:stream/consumers";
import { HangarError, VERBS } from "@hangar/protocol";
import { carrierFromEnv, context, contextFromCarrier, initTracing } from "@hangar/telemetry";
import { dispatch, type Provider } from "./provider.ts";

/** The most a CLI provider spends sending its spans once it has answered. */
const CLI_FLUSH_MS = 1000;

/**
 * The stdio contract: `<provider> <verb>` (`hangar provider serve <kind> <verb>` for Hangar's own) reads one JSON request on stdin and writes one
 * JSON response on stdout. Logs go to stderr. Exit 0 means a response was written, even an error.
 * The call continues the caller's trace from TRACEPARENT, and records nothing without one (the broker
 * chose not to trace it); spans are exported only when OTEL_EXPORTER_OTLP_ENDPOINT is set, after the
 * response is written, and for at most a second, so a slow or unreachable collector never holds up the caller.
 */
export async function runCli(provider: Provider, argv = process.argv.slice(2)): Promise<void> {
  const verb = argv[0];
  if (!verb || verb === "--help" || verb === "-h") {
    process.stderr.write(`usage: hangar provider serve ${provider.name} [options] <${VERBS.join("|")}> < request.json\n`);
    process.exitCode = verb ? 0 : 2;
    return;
  }
  let body: unknown = {};
  try {
    const input = process.stdin.isTTY ? "" : await text(process.stdin);
    body = input.trim() ? JSON.parse(input) : {};
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: new HangarError("invalid_spec", `request is not JSON: ${String(error)}`).toBody() })}\n`);
    return;
  }
  const tracing = await initTracing({ service: `hangar-provider-${provider.name}`, exportTimeoutMs: CLI_FLUSH_MS, rootSampled: false });
  const response = await context.with(contextFromCarrier(carrierFromEnv()), () => dispatch(provider, verb, body));
  await new Promise<void>((resolve) => process.stdout.write(`${JSON.stringify(response)}\n`, () => resolve()));
  await tracing.shutdown(CLI_FLUSH_MS);
}
