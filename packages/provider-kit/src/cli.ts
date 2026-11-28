import { text } from "node:stream/consumers";
import { HangarError, VERBS } from "@hangar/protocol";
import { carrierFromEnv, context, contextFromCarrier, initTracing } from "@hangar/telemetry";
import { dispatch, type Provider } from "./provider.ts";

/**
 * The stdio contract: `hangar-provider-<name> <verb>` reads one JSON request on stdin and writes one
 * JSON response on stdout. Logs go to stderr. Exit 0 means a response was written, even an error.
 * The call continues the caller's trace from TRACEPARENT; spans are exported (and flushed before the
 * process exits) only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 */
export async function runCli(provider: Provider, argv = process.argv.slice(2)): Promise<void> {
  const verb = argv[0];
  if (!verb || verb === "--help" || verb === "-h") {
    process.stderr.write(`usage: hangar-provider-${provider.name} <${VERBS.join("|")}> < request.json\n`);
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
  const tracing = initTracing({ service: `hangar-provider-${provider.name}` });
  const response = await context.with(contextFromCarrier(carrierFromEnv()), () => dispatch(provider, verb, body));
  await tracing.shutdown();
  process.stdout.write(`${JSON.stringify(response)}\n`);
}
