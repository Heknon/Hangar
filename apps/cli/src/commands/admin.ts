import { z } from "zod";
import { capabilityLabel, parseRuntimeRef, ProbeResult, ProviderTestResult, ProviderView } from "@hangar/protocol";
import { clientFor } from "../api.ts";
import { parse, parseSeconds, positionals, splitDashDash } from "../args.ts";
import { interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import { planned, type Command } from "../registry.ts";
import { importUsage, mirrorUsage } from "../supply/usage.ts";
import { confirmByName } from "./common.ts";

const Providers = z.union([z.array(ProviderView.loose()), z.object({ items: z.array(ProviderView.loose()) }).transform((v) => v.items)]);
const providerPath = (name: string, suffix = "") => `/v1/providers/${encodeURIComponent(name)}${suffix}`;

const providerListUsage = `usage: hangar provider list [--json]

The providers you can create environments on: the instance's, and your own
clusters.
`;

async function providerList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, providerListUsage);
  positionals(rest, [], providerListUsage);
  const items = await clientFor(ctx).json(Providers, "GET", "/v1/providers");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err("this instance has no providers you can use\n");
  else {
    ctx.out(
      table(
        ["name", "kind", "scope", "environments", "last check"],
        items.map((p) => [p.name, p.kind, p.scope, String(p.environments), p.lastTest ? `${p.lastTest.ok ? "passed" : "failed"} ${p.lastTest.testedAt.slice(0, 10)}` : "-"]),
      ) + next("hangar new <name> --provider <provider>"),
    );
  }
  return 0;
}

const providerCheckUsage = `usage: hangar provider check <name> [--json]

Check a provider again. For one of your own: Hangar reaches it, signs in and
checks what it may do there; exits 1 when a check fails. For any provider:
what works there for disk snapshots and fork, and why anything does not.
`;

/** What a probe found, one row per capability, with the provider's reason when it does not work. */
const probeRows = (probe: ProbeResult) =>
  Object.entries(probe.results).map(([name, check]) => [capabilityLabel(name), check.available ? "works" : "not here", check.available ? (typeof check.untried === "string" ? check.untried : "") : (check.reason ?? "")]);

async function providerCheck(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, providerCheckUsage);
  const [name] = positionals(rest, ["name"], providerCheckUsage);
  const client = clientFor(ctx);
  const provider = await client.json(ProviderView.loose(), "GET", providerPath(name!));
  // A user's own cluster: the connection test, which probes too. The instance's: the probe alone.
  const result =
    provider.scope === "user"
      ? await client.json(ProviderTestResult.loose(), "POST", providerPath(name!, ":test"), { body: {} })
      : { ok: true, checks: [], probe: (await client.json(z.object({ probe: ProbeResult.nullable() }), "POST", providerPath(name!, ":check"), { body: {} })).probe ?? undefined };
  if (values.json) ctx.out(json(result));
  else {
    if (result.checks.length) ctx.out(table(["check", "result", "message"], result.checks.map((c) => [c.name, c.ok ? "ok" : c.warning ? "warning" : "FAILED", c.message])));
    if (result.probe) ctx.out(`${result.checks.length ? "\n" : ""}${table(["capability", "result", "why"], probeRows(result.probe))}`);
    else if (!result.checks.length) ctx.out(`${name} has nothing more to check: light snapshots and light fork work on every provider\n`);
    ctx.out(result.ok ? `${name} passed\n` : `${name} failed a check\n${next("fix what the failed check names, then hangar provider check " + name)}`);
  }
  return result.ok ? 0 : 1;
}

const providerRemoveUsage = `usage: hangar provider remove <name> [-y]

Remove one of your own providers. Its environments must be deleted first.

  -y, --yes   do not ask (needed without a terminal)
`;

async function providerRemove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, providerRemoveUsage);
  const [name] = positionals(rest, ["name"], providerRemoveUsage);
  const client = clientFor(ctx);
  if (!values.yes && interactive(ctx)) {
    const provider = await client.json(ProviderView.loose(), "GET", providerPath(name!));
    ctx.err(`This removes the provider ${provider.name} (${provider.kind}) and its stored credentials. It runs ${provider.environments} environment${provider.environments === 1 ? "" : "s"}.\n`);
  }
  await confirmByName(ctx, name!, values.yes, providerRemoveUsage, `hangar provider remove ${name}`);
  await client.json(z.unknown(), "DELETE", providerPath(name!));
  ctx.out(values.json ? json({ name, removed: true }) : `provider ${name} removed\n`);
  return 0;
}

const providerTestUsage = `usage: hangar provider test [options] -- <provider command...>

Run the conformance suite against any CLI provider: create, ready, connect,
pause, resume and delete, idempotency and the error cases. Exits 1 if a step
fails. For one of Hangar's own: -- hangar provider serve docker

  --image <image>       the test environment's image (default alpine:3.20)
  --runtime <name>      a runtime to request, e.g. echo (repeatable)
  --timeout <seconds>   how long each wait may take (default 300)
  --json                print the results as JSON
`;

async function providerTest(argv: string[], ctx: Ctx): Promise<number> {
  const { before, after } = splitDashDash(argv);
  const { values, positionals: rest } = parse(
    before,
    { image: { type: "string" }, runtime: { type: "string", multiple: true }, timeout: { type: "string" }, json: { type: "boolean" } },
    providerTestUsage,
  );
  positionals(rest, [], providerTestUsage);
  if (!after?.length) throw new UsageError("missing the provider command after --", providerTestUsage);
  const { resolveSpec } = await import("@hangar/core");
  const { cliClient, runConformance } = await import("@hangar/provider-kit");
  const { spec } = resolveSpec({ defaults: { image: values.image ?? "alpine:3.20" } });
  const results = await runConformance(cliClient(after, { env: ctx.env as NodeJS.ProcessEnv }), {
    spec,
    runtimes: (values.runtime ?? []).map(parseRuntimeRef),
    timeoutMs: parseSeconds(values.timeout, 300, "timeout"),
    log: (line) => ctx.err(`${line}\n`),
  });
  const failed = results.filter((r) => !r.ok).length;
  if (values.json) ctx.out(json({ ok: failed === 0, results }));
  else {
    ctx.out(table(["result", "step", "ms", "error"], results.map((r) => [r.ok ? "pass" : "FAIL", r.name, String(r.ms), r.error ?? ""])));
    ctx.out(`\n${results.length - failed} of ${results.length} passed\n`);
  }
  return failed ? 1 : 0;
}

async function airgapMirror(argv: string[], ctx: Ctx): Promise<number> {
  const { mirror } = await import("../supply/bundle.ts");
  return mirror(argv, ctx);
}

async function airgapImport(argv: string[], ctx: Ctx): Promise<number> {
  const { importBundle } = await import("../supply/bundle.ts");
  return importBundle(argv, ctx);
}

export const adminGroups = {
  provider: "where environments run",
  airgap: "carry a release across an air gap",
};

export const adminCommands: Command[] = [
  planned(["provider", "add"], "Administration", "6a", "adding a provider from the command line"),
  { path: ["provider", "list"], section: "Administration", summary: "the providers you can use", usage: providerListUsage, run: providerList },
  { path: ["provider", "check"], args: "<name>", section: "Administration", summary: "check one of your providers again", usage: providerCheckUsage, run: providerCheck },
  { path: ["provider", "remove"], args: "<name>", section: "Administration", summary: "remove one of your providers", usage: providerRemoveUsage, run: providerRemove },
  { path: ["provider", "test"], args: "-- <command...>", section: "Administration", summary: "run the conformance suite on a provider", usage: providerTestUsage, run: providerTest },
  { path: ["airgap", "mirror"], section: "Administration", summary: "fetch a release into one bundle file", usage: mirrorUsage, run: airgapMirror },
  { path: ["airgap", "import"], args: "<bundle.tar>", section: "Administration", summary: "verify a bundle and publish it inside", usage: importUsage, run: airgapImport },
  planned(["webhook", "add"], "Administration", "5", "webhooks"),
  planned(["webhook", "list"], "Administration", "5", "webhooks"),
  planned(["webhook", "test"], "Administration", "5", "webhooks"),
  planned(["webhook", "remove"], "Administration", "5", "webhooks"),
];
