/**
 * A self-hosted broker with no way off the machine, for offline.test.ts: every outbound path (fetch, sockets, TLS,
 * DNS) is wrapped before the broker is imported, and anything not to this machine is refused and recorded. It
 * configures payments too, which self-hosted mode must ignore, uses the Team features, and prints one JSON line.
 */
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";

const attempts: string[] = [];
const local = (host: unknown) => typeof host !== "string" || host === "" || host === "localhost" || host === "::1" || host.startsWith("127.");
const refuse = (what: string): never => {
  attempts.push(what);
  throw new Error(`offline: ${what} refused`);
};
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!local(url.hostname)) refuse(`fetch ${url.hostname}`);
  return realFetch(input, init);
}, realFetch);
const hostOf = (args: unknown[]) => (typeof args[0] === "object" && args[0] !== null ? (args[0] as { host?: string }).host : typeof args[1] === "string" ? args[1] : undefined);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const options = args[0] as { path?: string } | undefined;
  if (!options?.path && !local(hostOf(args))) refuse(`connect ${hostOf(args)}`);
  return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof connect;
const tlsConnect = tls.connect;
(tls as { connect: unknown }).connect = (...args: unknown[]) => (local(hostOf(args)) ? (tlsConnect as (...a: unknown[]) => unknown)(...args) : refuse(`tls ${hostOf(args)}`));
const lookup = dns.lookup;
(dns as { lookup: unknown }).lookup = (host: string, ...rest: unknown[]) => (local(host) ? (lookup as (...a: unknown[]) => unknown)(host, ...rest) : refuse(`dns ${host}`));
const promisesLookup = dns.promises.lookup;
(dns.promises as { lookup: unknown }).lookup = (host: string, ...rest: unknown[]) => (local(host) ? (promisesLookup as (...a: unknown[]) => unknown)(host, ...rest) : refuse(`dns ${host}`));

// The guard itself: each way out is refused and recorded.
const guard: string[] = [];
for (const attempt of [() => fetch("https://api.paddle.com/"), () => dns.promises.lookup("api.paddle.com"), () => net.connect(443, "api.paddle.com"), () => tls.connect(443, "api.paddle.com")]) {
  try {
    await attempt();
  } catch {
    guard.push(attempts.length ? "refused" : "not refused");
    attempts.length = 0;
  }
}

const { TOKENS, testBroker } = await import("./testkit.ts");
const { allowAll } = await import("./broker/entitlements.ts");
const { inProcessClient } = await import("@hangar/provider-kit");
const { memoryProvider } = await import("@hangar/provider-memory");
// The console's directory, with the docs and the public site built into it as the release build does (apps/site),
// here, offline: the build fetches nothing either.
const { buildSite } = await import("../../site/src/build.ts");
const { mkdtempSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const uiDir = mkdtempSync(join(tmpdir(), "hangar-offline-ui-"));
writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>console</title>");
await buildSite(uiDir);
const running = await testBroker({
  providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
  config: {
    ui: { dir: uiDir },
    // Self-hosted (the default), with payments configured all the same: none of it may load or call out.
    billing: { payments: { provider: "paddle", paddle: { environment: "live", prices: { month: "pri_01month", year: "pri_01year" } } }, requireSubscriptionFrom: "2020-01-01" },
  },
  env: { PADDLE_API_KEY: "pdl_live_apikey_should0never0be0used", PADDLE_WEBHOOK_SECRET: "never-used" },
});
const alice = running.as(TOKENS.alice);
const bob = running.as(TOKENS.bob);
const results: Record<string, unknown> = {};
await bob("GET", "/v1/me");
results.org = (await alice("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status;
results.member = (await alice("POST", "/v1/orgs/acme/members", { user: "bob" })).status;
const env = (await alice<{ envId: string }>("POST", "/v1/environments", { template: "default", name: "app" })).body;
results.share = (await alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role: "user" })).status;
results.shared = (await bob("GET", `/v1/environments/${env.envId}`)).status;
results.billingView = (await alice("GET", "/v1/orgs/acme/billing")).status;
results.checkout = (await alice("POST", "/v1/orgs/acme/billing:checkout", {})).status;
results.webhook = (await realFetch(`${running.url}/v1/billing/paddle`, { method: "POST", body: "{}" })).status;
results.wellKnown = (await alice<Record<string, unknown>>("GET", "/.well-known/hangar")).body.billing ?? null;
const broker = running.broker;
results.entitlements = broker.entitlements === allowAll;
results.billing = broker.billing === undefined;
results.syncJob = broker.jobs.spec("billing-sync") === undefined;
const subject = { userId: "alice", org: "acme" };
results.features = await Promise.all(["shared_envs", "zones", "webhooks", "sso", "scim"].map(async (f) => (await broker.entitlements.check(subject, f as never)).allowed));
results.limits = [await broker.entitlements.limit(subject, "hosted_storage_bytes"), await broker.entitlements.limit(subject, "webhook_endpoints")].map(String);
for (const job of broker.jobs.names) await broker.jobs.tick(job);
const { rows } = await broker.store.db.query("select (select count(*)::int from subscriptions) + (select count(*)::int from billing_switches) as n");
results.rows = rows[0]!.n;
results.loaded = (globalThis as Record<symbol, unknown>)[Symbol.for("hangar.billing.loaded")] === true;
// The docs, served by this broker with no network: pages, search index, assets, a 404, and `/` stays the console.
const page = async (path: string) => {
  const res = await realFetch(`${running.url}${path}`);
  const text = await res.text();
  return `${res.status} ${/<title>([^<]*)<\/title>/.exec(text)?.[1] ?? res.headers.get("content-type")}`;
};
results.docs = await Promise.all(["/docs/", "/docs/getting-started", "/docs/api/", "/docs/search.json", "/_site/site.css", "/docs/no-such-page", "/"].map(page));
results.attempts = attempts;
results.guard = guard;
await running.close();
process.stdout.write(`${JSON.stringify(results)}\n`);
process.exit(0);
