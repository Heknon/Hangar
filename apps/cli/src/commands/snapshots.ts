import { clientFor, environments } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { age, json, next, table, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { envArg } from "./common.ts";

const snapshotListUsage = `usage: hangar snapshot list [<env>] [--json]

The snapshots of an environment, newest first: taken when it pauses at the
archive level, on a schedule when policy sets one, and on request.
`;

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`);

async function snapshotList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, snapshotListUsage);
  const [given] = positionals(rest, ["env"], snapshotListUsage, 1);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, snapshotListUsage, api);
  const items = await api.snapshots(ref);
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`${ref} has no snapshots\n`);
  else ctx.out(table(["id", "taken", "size", "why"], items.map((s) => [s.id, `${age(s.createdAt)} ago`, size(s.size), s.reason])) + next(`hangar resume ${ref}, after a delete, brings back the newest`));
  return 0;
}

export const snapshotGroups = { snapshot: "an environment's snapshots" };

export const snapshotCommands: Command[] = [{ path: ["snapshot", "list"], args: "[<env>]", section: "Snapshots", summary: "an environment's snapshots", usage: snapshotListUsage, run: snapshotList }];
