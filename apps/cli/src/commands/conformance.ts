import { parseRuntimeRef } from "@hangar/protocol";
import { resolveSpec } from "@hangar/core";
import { cliClient, runConformance } from "@hangar/provider-kit";
import { parse, parseSeconds, positionals, splitDashDash } from "../args.ts";
import { json, table, UsageError, type Ctx } from "../io.ts";

export const conformanceUsage = `usage: hangar provider conformance [--image <image>] [--runtime <name>…] [--timeout <seconds>] [--json] -- <provider command…>

Run the provider conformance suite against a CLI provider: create → ready → connect → stop → start → delete,
idempotency and the error cases. Exits 1 if any step fails.

  --image <image>       image for the test environment (default alpine:3.20)
  --runtime <name>      runtime to request, e.g. echo (repeatable)
  --timeout <seconds>   per-wait timeout (default 300)
`;

export async function conformance(argv: string[], ctx: Ctx): Promise<number> {
  const { before, after } = splitDashDash(argv);
  const { values, positionals: rest } = parse(
    before,
    { image: { type: "string" }, runtime: { type: "string", multiple: true }, timeout: { type: "string" }, json: { type: "boolean" } },
    conformanceUsage,
  );
  positionals(rest, [], conformanceUsage);
  if (!after?.length) throw new UsageError("missing provider command after --", conformanceUsage);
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
    ctx.out(`\n${results.length - failed}/${results.length} passed\n`);
  }
  return failed ? 1 : 0;
}
