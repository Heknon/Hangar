import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { createLogger, type Logger } from "./logger.ts";
import { initTracing, type Tracing } from "./tracing.ts";

/**
 * The leak tests' fixtures. Every phase that adds a log line, span attribute, metric, error or API
 * response pushes these through it and checks the output with `findLeaks`.
 */
export const LEAK_SECRETS = {
  bearer: "leak0Bearer0token0value0123456789",
  environmentToken: "hgv_leak0environment0credential0abcdef",
  session: "hgs_leak0session0token0abcdef012345",
  personalToken: "hgr_leak0personal0token0abcdef01234",
  awsAccessKeyId: "AKIALEAKTESTKEY01234",
  awsSecretAccessKey: "leak/aws/secret/access/key/0123456789ABCD",
  googleOauth: "ya29.leak0google0oauth0access0token0123",
  githubToken: "ghp_leak0github0token0abcdefghijklmnop",
  gitlabToken: "glpat-leak0gitlab0token0abcd",
  stripeKey: "sk_live_leak0stripe0key0abcdef",
  paddleKey: "pdl_live_apikey_leak0paddle0key0abcdef",
  anthropicKey: "sk-ant-leak0anthropic0key0abcdef0123",
  privateKey: "-----BEGIN PRIVATE KEY-----\nLEAK0PRIVATE0KEY0BODY\n-----END PRIVATE KEY-----",
  /** A value from a `secrets` map: it has no recognisable shape, so only registration or the key name stops it. */
  secretValue: "leak-plain-secret-value-6f1c",
} as const;

export const LEAK_PERSONAL = {
  email: "ada.lovelace@example.org",
  displayName: "Ada Lovelace",
  username: "adalovelace",
  ldapDn: "uid=adalovelace,ou=people,dc=example,dc=org",
  ipv4: "203.0.113.77",
  ipv6: "2001:db8:85a3::8a2e:370:7334",
  repoUrl: "https://git.example.org/adas-lab/difference-engine.git",
  environmentName: "adas-thesis-workspace",
  homePath: "/home/adalovelace/projects/engine",
  userAgent: "Mozilla/5.0 (AdaBook; leak-test) Browser/1.0",
} as const;

/** The parts of a secret that must not appear: the token itself, not the word "Bearer". */
function needles(value: string): string[] {
  if (value.startsWith("-----BEGIN")) return ["LEAK0PRIVATE0KEY0BODY"];
  return [value];
}

/** The names of the fixtures that appear raw in `output`. */
export function findLeaks(output: string, fixtures: Record<string, string> = { ...LEAK_SECRETS, ...LEAK_PERSONAL }): string[] {
  return Object.entries(fixtures)
    .filter(([, value]) => needles(value).some((needle) => output.includes(needle)))
    .map(([name]) => name);
}

/** A logger that keeps its lines, for asserting on them. */
export function capturingLogger(service = "hangar-test"): Logger & { lines: string[]; text(): string } {
  const lines: string[] = [];
  const logger = createLogger({ service, level: "debug", write: (line) => lines.push(line) });
  return Object.assign(logger, { lines, text: () => lines.join("\n") });
}

export interface MemoryTracing extends Tracing {
  exporter: InMemorySpanExporter;
  /** Finished spans, as exported (so after scrubbing). */
  spans(): ReadableSpan[];
  /** Every exported span as JSON, for leak checks. */
  text(): string;
}

/** Tracing into memory, through the same scrubbing exporter as production. Shut it down after the test. */
export function memoryTracing(service = "hangar-test"): MemoryTracing {
  const exporter = new InMemorySpanExporter();
  const tracing = initTracing({ service, exporter });
  const spans = () => exporter.getFinishedSpans();
  return {
    ...tracing,
    exporter,
    spans,
    text: () =>
      JSON.stringify(
        spans().map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status, resource: span.resource.attributes })),
      ),
  };
}
