import { capabilityLabel, IsletError, SnapshotName, type ForkPlan, type Snapshot } from "@islet/protocol";
import { clientFor, environments, type Environments } from "../api.ts";
import { parse, parseSeconds, positionals } from "../args.ts";
import { age, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName, describe, envArg, waitFor, workNext } from "./common.ts";

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`);
const WHY: Record<string, string> = { pause: "paused", periodic: "while active", manual: "saved", fork: "forked" };
/** What a kind of snapshot keeps, in words a user already knows. */
const KEEPS = { light: "the repository's files and uncommitted work, and agent history", disk: "the whole disk" } as const;

/** A name the broker would refuse, refused here as a usage error with the rule. */
function checkSnapshotName(name: string, usage: string): void {
  const parsed = SnapshotName.safeParse(name);
  if (!parsed.success) throw new UsageError(`${name} is not a snapshot name: ${parsed.error.issues[0]!.message}`, usage);
}

/** One of an environment's snapshots, by name or id. */
async function findSnapshot(api: Environments, ref: string, wanted: string): Promise<Snapshot> {
  const found = (await api.snapshots(ref)).find((s) => s.name === wanted || s.id === wanted);
  if (!found) throw new IsletError("not_found", `${ref} has no snapshot ${wanted}; islet snapshot list ${ref} shows its snapshots`);
  return found;
}

const snapshotListUsage = `usage: islet snapshot list [<env>] [--json]

The snapshots of an environment, newest first: the ones you saved by name,
and the automatic ones taken when it pauses and, when policy sets it, on a
schedule. Named ones are kept until you delete them.
`;

async function snapshotList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, snapshotListUsage);
  const [given] = positionals(rest, ["env"], snapshotListUsage, 1);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, snapshotListUsage, api);
  const items = await api.snapshots(ref);
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`${ref} has no snapshots\n${next(`islet snapshot save ${ref} <name>`)}`);
  else {
    const kind = (s: (typeof items)[number]) => `${s.kind ?? "light"}${s.pending ? " (saving)" : s.failed ? " (failed)" : s.unreachable ? " (store unreachable)" : ""}`;
    const rows = items.map((s) => [s.name ?? "-", kind(s), `${age(s.createdAt)} ago`, s.kind === "disk" && !s.size ? "-" : size(s.size), WHY[s.reason] ?? s.reason, s.id]);
    const failed = items.filter((s) => s.failed).map((s) => `${s.name ?? s.id} failed: ${s.failed}; delete it: islet snapshot delete ${ref} ${s.name ?? s.id}\n`);
    // Kept because its store could not be reached to delete it: fix the store, or forget it.
    for (const s of items.filter((each) => each.unreachable && !each.failed))
      failed.push(`${s.name ?? s.id} is kept: its store could not be reached to delete it (${s.unreachable}); fix the bucket's keys (islet bucket update) and delete it again, or forget it: islet snapshot delete ${ref} ${s.name ?? s.id} --forget\n`);
    const named = items.find((s) => s.name && !s.failed);
    ctx.out(table(["name", "kind", "taken", "size", "why", "id"], rows) + failed.join("") + next(named ? `islet snapshot restore ${ref} ${named.name}` : `islet snapshot save ${ref} <name>`));
  }
  return 0;
}

const snapshotSaveUsage = `usage: islet snapshot save [<env>] <name> [--disk] [--json]

Save a named snapshot of an environment, kept until you delete it. A light
snapshot (the default) keeps the repository's files, uncommitted work
included, and agent history; it works on every provider. --disk keeps the
whole disk, where the provider can (islet provider list says which can).
A disk snapshot of a running environment is taken as the disk is, like
pulling the plug: what programs had not written yet is not in it. Pause
the environment first for a clean one.

  --disk   a snapshot of the whole disk
  --json   print the snapshot as JSON
`;

async function snapshotSave(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { disk: { type: "boolean" }, json: { type: "boolean" } }, snapshotSaveUsage);
  // One argument is the name: of this environment inside one.
  if (rest.length === 1 && ctx.env.ISLET_ENV_ID) rest.unshift(ctx.env.ISLET_ENV_ID);
  const [ref, name] = positionals(rest, ["env", "name"], snapshotSaveUsage);
  checkSnapshotName(name!, snapshotSaveUsage);
  const api = environments(clientFor(ctx));
  const kind = values.disk ? "disk" : "light";
  if (!values.json) ctx.err(`saving ${kind} snapshot ${name} of ${ref}…\n`);
  const saved = await api.saveSnapshot(ref!, name!, kind);
  if (values.json) ctx.out(json(saved));
  else ctx.out(`saved ${name} of ${ref}: ${KEEPS[saved.kind ?? "light"]}${saved.size ? `, ${size(saved.size)}` : ""}\n${next(`islet snapshot restore ${ref} ${name}, to go back to it`, `islet fork ${ref} <new-name> --from ${name}, to try something beside it`)}`);
  return 0;
}

const snapshotRestoreUsage = `usage: islet snapshot restore [<env>] <snapshot> [options]

Put an environment back the way it was in one of its snapshots (a name or an
id from islet snapshot list). What it has now is replaced: it asks you to
type the environment's name first.

  --no-wait             return once the restore has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  -y, --yes             do not ask (needed without a terminal)
  --json                print the environment as JSON
`;

async function snapshotRestore(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "no-wait": { type: "boolean" }, timeout: { type: "string" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, snapshotRestoreUsage);
  if (rest.length === 1 && ctx.env.ISLET_ENV_ID) rest.unshift(ctx.env.ISLET_ENV_ID);
  const [ref, wanted] = positionals(rest, ["env", "snapshot"], snapshotRestoreUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  const api = environments(clientFor(ctx));
  const env = await api.get(ref!);
  const snapshot = await findSnapshot(api, env.name, wanted!);
  if (!values.yes && interactive(ctx)) {
    const kind = snapshot.kind ?? "light";
    ctx.err(
      [
        `This puts ${env.name} back to ${snapshot.name ?? snapshot.id}, taken ${age(snapshot.createdAt)} ago:`,
        `  - it comes back with ${KEEPS[kind]} as they were then`,
        kind === "light" ? "  - its disk now is deleted, with everything not in the snapshot" : "  - its disk now is replaced",
        "",
      ].join("\n"),
    );
  }
  await confirmByName(ctx, env.name, values.yes, snapshotRestoreUsage, `islet snapshot restore ${env.name}`);
  let restored = await api.restore(env.envId, snapshot.id);
  if (!values["no-wait"]) restored = await waitFor(ctx, api, restored.envId, ["ready"], `restoring ${env.name}`, timeoutMs);
  ctx.out(values.json ? json(restored) : `${restored.state === "ready" ? `${env.name} is back to ${snapshot.name ?? snapshot.id}` : describe(restored)}\n${next(restored.state === "ready" ? await workNext(restored, api.client) : `islet status ${env.name} --watch`)}`);
  return 0;
}

const snapshotDeleteUsage = `usage: islet snapshot delete [<env>] <snapshot> [--forget] [-y] [--json]

Delete one of an environment's snapshots, by name or id. It asks you to type
the snapshot's name first.

  --forget    only forget it, without reaching its store: for one whose store
              no longer works (a bucket whose keys stopped working). Its
              archive is not deleted and may remain in that store.
  -y, --yes   do not ask (needed without a terminal)
  --json      print what was deleted as JSON
`;

async function snapshotDelete(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { forget: { type: "boolean" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, snapshotDeleteUsage);
  if (rest.length === 1 && ctx.env.ISLET_ENV_ID) rest.unshift(ctx.env.ISLET_ENV_ID);
  const [ref, wanted] = positionals(rest, ["env", "snapshot"], snapshotDeleteUsage);
  const api = environments(clientFor(ctx));
  const snapshot = await findSnapshot(api, ref!, wanted!);
  const label = snapshot.name ?? snapshot.id;
  if (!values.yes && interactive(ctx))
    ctx.err(
      values.forget
        ? `This forgets snapshot ${label} of ${ref}, taken ${age(snapshot.createdAt)} ago, without reaching its store: Islet no longer lists it, and its archive may remain in that store for you to delete there.\n`
        : `This deletes snapshot ${label} of ${ref}, taken ${age(snapshot.createdAt)} ago; it cannot be restored or forked from after.\n`,
    );
  await confirmByName(ctx, label, values.yes, snapshotDeleteUsage, `islet snapshot delete ${ref} ${label}${values.forget ? " --forget" : ""}`);
  const done = await api.deleteSnapshot(snapshot.id, { forget: values.forget }).catch((error: unknown) => {
    // Its store refused or could not be reached: the broker keeps it, marked; say what can be done.
    if (!values.forget && error instanceof IsletError && (error.code === "forbidden" || error.code === "backend_unavailable"))
      ctx.err(`snapshot ${label} is kept: its store could not delete it\n${next(`fix the bucket's keys (islet bucket update <bucket>) and delete it again, or forget it: islet snapshot delete ${ref} ${label} --forget`)}`);
    throw error;
  });
  if (values.json) ctx.out(json({ ...snapshot, ...(values.forget ? { forgotten: true, message: done.message } : { deleted: true }) }));
  else ctx.out(`${values.forget ? (done.message ?? `forgot snapshot ${label}`) : `deleted snapshot ${label}`} of ${ref}\n${next(`islet snapshot list ${ref}`)}`);
  return 0;
}

const forkUsage = `usage: islet fork [<env>] <new-name> [options]

A new environment with the same files and agent history as <env>, to try
something without touching it. Islet copies the whole disk where the
provider can; elsewhere it copies the repository's files, uncommitted work
included, and agent history, and says so before it starts. Running programs
are not copied: the new environment starts its own.

A fork of an org's environment is that org's, as its source is, and says so
before it starts: an org's data stays in the org. --personal makes it yours
instead, which needs the org's admin role.

  --from <snapshot>     fork from one of its snapshots instead of how it is now
  --personal            make a fork of an org's environment your own
  --provider <name>     put the fork on another provider (copies its files, not
                        the disk: a disk cannot cross providers)
  --region <region>     put the fork in another region (likewise)
  --no-wait             return once the fork has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  --json                print the result as JSON
`;

/** What a fork brings over, and the better methods it could not use and why (in the provider's words). */
function planLines(plan: ForkPlan): string[] {
  const what = plan.fidelity === "disk" ? "the whole disk" : (plan.carries ?? KEEPS.light);
  return [
    `fork copies ${what} (${capabilityLabel(`fork.${plan.method}`).toLowerCase()})`,
    ...plan.skipped.map((s) => `  not ${capabilityLabel(`fork.${s.method}`).toLowerCase()}: ${s.reason}`),
    ...plan.notes.map((note) => `  ${note}`),
  ];
}

async function forkCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { from: { type: "string" }, personal: { type: "boolean" }, provider: { type: "string" }, region: { type: "string" }, "no-wait": { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } },
    forkUsage,
  );
  if (rest.length === 1 && ctx.env.ISLET_ENV_ID) rest.unshift(ctx.env.ISLET_ENV_ID);
  const [ref, name] = positionals(rest, ["env", "new-name"], forkUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  const api = environments(clientFor(ctx));
  const source = await envArg(ctx, ref, forkUsage, api);
  const options = { snapshot: values.from, personal: values.personal, provider: values.provider, region: values.region };
  // Said ahead of time when it is less than the whole disk, so nobody is surprised by what is missing, and
  // when it will be an org's rather than theirs.
  if (!values.json) {
    const plan = await api.fork(source, name!, { ...options, dryRun: true });
    if (plan.org) ctx.err(`the fork will be org ${plan.org}'s, as ${source} is (--personal makes it yours, with ${plan.org}'s admin role)\n`);
    if (plan.fidelity !== "disk") ctx.err(`${planLines(plan).join("\n")}\n`);
  }
  const forked = await api.fork(source, name!, options);
  let env = forked.environment;
  if (env && !values["no-wait"]) env = await waitFor(ctx, api, env.envId, ["ready"], `forking ${source} into ${name}`, timeoutMs);
  if (values.json) {
    ctx.out(json({ ...forked, ...(env ? { environment: env } : {}) }));
    return 0;
  }
  const how = forked.fidelity === "disk" ? "with the whole disk" : `with ${forked.carries ?? "its files and agent history"}`;
  const head = env?.state === "ready" ? `${name} is ready, forked from ${source} ${how}` : env ? describe(env) : `${name} is being forked from ${source}`;
  ctx.out(`${head}\n${next(env?.state === "ready" ? await workNext(env, api.client) : `islet status ${name} --watch`)}`);
  return 0;
}

export const snapshotGroups = { snapshot: "named snapshots of an environment" };

export const snapshotCommands: Command[] = [
  { path: ["snapshot", "save"], args: "<env> <name>", section: "Snapshots", summary: "save a named snapshot, kept until you delete it", usage: snapshotSaveUsage, run: snapshotSave },
  { path: ["snapshot", "list"], args: "[<env>]", section: "Snapshots", summary: "an environment's snapshots", usage: snapshotListUsage, run: snapshotList },
  { path: ["snapshot", "restore"], args: "<env> <snapshot>", section: "Snapshots", summary: "put it back to one of its snapshots", usage: snapshotRestoreUsage, run: snapshotRestore },
  { path: ["snapshot", "delete"], args: "<env> <snapshot>", section: "Snapshots", summary: "delete one of its snapshots", usage: snapshotDeleteUsage, run: snapshotDelete },
];

export const forkCommandEntry: Command = { path: ["fork"], args: "<env> <new-name>", section: "Environments", summary: "a new environment with the same files", usage: forkUsage, run: forkCommand };
