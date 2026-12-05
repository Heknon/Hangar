import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { createLogger, type Logger } from "./logger.ts";
import { registerTracing } from "./tracing-sdk.ts";
import type { Tracing } from "./tracing.ts";

export type { ReadableSpan };
export { forgetTelemetryKey } from "./key.ts";

/**
 * The leak tests' fixtures. Every phase that adds a log line, span attribute, metric, error or API
 * response pushes these through it and checks the output with `findLeaks`.
 */
export const LEAK_SECRETS = {
  bearer: "leak0Bearer0token0value0123456789",
  environmentToken: "islv_leak0environment0credential0abcdef",
  session: "isls_leak0session0token0abcdef012345",
  personalToken: "islr_leak0personal0token0abcdef01234",
  consoleSession: "islc_leak0console0session0abcdef0123",
  invite: "isli_leak0invite0token0abcdef0123456",
  gatewayToken: "islw_leak0gateway0token0abcdef012345",
  localToken: "islo_leak0local0server0token0abcdef01",
  agentEnrollment: "isle_leak0agent0enrollment0abcdef0123",
  agentCredential: "isla_leak0agent0credential0abcdef0123",
  /** A preview's share link (`?islet_link=`), the secret part of its URL. */
  previewLink: "isll_leak0preview0link0abcdef0123456789",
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
  windowsHome: "C:\\Users\\adalovelace\\engine",
  userAgent: "Mozilla/5.0 (AdaBook; leak-test) Browser/1.0",
  /** Part of a value: a leak of "Lovelace" alone is still a leak. */
  surname: "Lovelace",
} as const;

/** The parts of a value that must not appear: the token itself, not the word "Bearer" or the PEM armour. */
function needles(value: string): string[] {
  if (value.startsWith("-----BEGIN")) return ["LEAK0PRIVATE0KEY0BODY"];
  if (value.startsWith("C:\\")) return ["adalovelace\\engine"];
  return [value];
}

/** Every form a value may leak in: as written, lower and upper case, URL-encoded and JSON-escaped. */
export function leakForms(value: string): string[] {
  return [...new Set(needles(value).flatMap((needle) => [needle, needle.toLowerCase(), needle.toUpperCase(), encodeURIComponent(needle), JSON.stringify(needle).slice(1, -1)]))];
}

/** Shorter fixtures than this are matched as whole tokens: three letters occur by chance in any long random text. */
const SHORT = 4;

/** The names of the fixtures that appear in `output`, in any of their forms. */
export function findLeaks(output: string, fixtures: Record<string, string> = { ...LEAK_SECRETS, ...LEAK_PERSONAL }): string[] {
  const lower = output.toLowerCase();
  const found = (form: string) => {
    if (form.length >= SHORT) return output.includes(form) || lower.includes(form.toLowerCase());
    // Not inside a longer run of letters and digits (an id, a hash, ciphertext): a name stands on its own.
    return new RegExp(`(?<![A-Za-z0-9])${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i").test(output);
  };
  return Object.entries(fixtures)
    .filter(([, value]) => leakForms(value).some(found))
    .map(([name]) => name);
}

/**
 * Which fixtures leaked, per output: `{ logs: [...], spans: [...] }`, with clean outputs left out, so a
 * test asserts `toEqual({})` and a failure names the path and the value. Telemetry outputs are checked
 * for secrets and personal data (`personal` adds a test's own fixtures, such as environment names); API
 * responses (the caller's own names are fine there) for secrets only.
 */
export function leakReport(telemetry: Record<string, string>, responses: Record<string, string> = {}, personal: Record<string, string> = {}): Record<string, string[]> {
  const report: Record<string, string[]> = {};
  for (const [name, text] of Object.entries(telemetry)) {
    const leaked = findLeaks(text, { ...LEAK_SECRETS, ...LEAK_PERSONAL, ...personal });
    if (leaked.length) report[name] = leaked;
  }
  for (const [name, text] of Object.entries(responses)) {
    const leaked = findLeaks(text, LEAK_SECRETS);
    if (leaked.length) report[name] = leaked;
  }
  return report;
}

/** A logger that keeps its lines, for asserting on them. */
export function capturingLogger(service = "islet-test"): Logger & { lines: string[]; text(): string } {
  const lines: string[] = [];
  const logger = createLogger({ service, level: "debug", write: (line) => lines.push(line) });
  return Object.assign(logger, { lines, text: () => lines.join("\n") });
}

export interface MemoryTracing extends Tracing {
  exporter: InMemorySpanExporter;
  /** Finished spans, as exported (so after scrubbing), once the batch has been flushed. */
  spans(): Promise<ReadableSpan[]>;
  /** Every exported span as JSON, for leak checks. */
  text(): Promise<string>;
}

/**
 * Tracing into memory on the production path: spans are scrubbed when they end and exported in
 * batches on a timer, outside the call that made them. Read them with `await spans()`, which flushes.
 * Shut it down after the test.
 */
export function memoryTracing(service = "islet-test", options: { rootSampled?: boolean } = {}): MemoryTracing {
  const exporter = new InMemorySpanExporter();
  const tracing = registerTracing({ service, ...options }, undefined, exporter, { scheduledDelayMillis: 20 });
  const spans = async () => {
    await tracing.flush(5000);
    return exporter.getFinishedSpans();
  };
  return {
    ...tracing,
    exporter,
    spans,
    text: async () =>
      JSON.stringify(
        (await spans()).map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status, links: span.links, resource: span.resource.attributes })),
      ),
  };
}

export interface CollectedSpan {
  service: string;
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: Record<string, unknown>;
  status?: { code?: number; message?: string };
}

type OtlpValue = Record<string, unknown>;
type OtlpAttribute = { key: string; value: OtlpValue };
type OtlpTraces = { resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: Record<string, unknown>[] }[] }[] };

const otlpValue = (v: OtlpValue | undefined) => v?.stringValue ?? v?.intValue ?? v?.boolValue ?? v?.doubleValue;

/** A fake OTLP/HTTP collector (JSON encoding), for asserting on what processes and environments actually send. */
export async function otlpCollector(host = "127.0.0.1"): Promise<{ url: string; port: number; spans: CollectedSpan[]; bodies: { path: string; body: string }[]; headers: Record<string, string | string[] | undefined>[]; close(): Promise<void> }> {
  const spans: CollectedSpan[] = [];
  const bodies: { path: string; body: string }[] = [];
  const headers: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push({ path: req.url ?? "", body });
      headers.push(req.headers);
      if (req.url === "/v1/traces") {
        const parsed = JSON.parse(body || "{}") as OtlpTraces;
        for (const resource of parsed.resourceSpans ?? []) {
          const service = String(otlpValue(resource.resource?.attributes?.find((a) => a.key === "service.name")?.value) ?? "");
          for (const scope of resource.scopeSpans ?? []) {
            for (const span of scope.spans ?? []) {
              const attributes = Object.fromEntries(((span.attributes as OtlpAttribute[] | undefined) ?? []).map((a) => [a.key, otlpValue(a.value)]));
              spans.push({
                service,
                name: String(span.name),
                traceId: String(span.traceId),
                spanId: String(span.spanId),
                ...(span.parentSpanId ? { parentSpanId: String(span.parentSpanId) } : {}),
                attributes,
                ...(span.status ? { status: span.status as CollectedSpan["status"] } : {}),
              });
            }
          }
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://${host}:${port}`, port, spans, bodies, headers, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
