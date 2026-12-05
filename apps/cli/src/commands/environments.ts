import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { EnvironmentName, IsletError, parseRuntimeRef, PauseLevel, SpecCheckResponse, StorageUsage, type Spec, type WsEndpoint } from "@islet/protocol";
import { parseSpecText } from "@islet/core";
import { clientFor, environments, type ApiEnvironment } from "../api.ts";
import { parse, parseLabels, parseSeconds, positionals, splitCommand } from "../args.ts";
import { age, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { previewLines } from "./ports.ts";
import { bytesText } from "./storage.ts";
import { confirmByName, describe, envArg, hourlyLine, madeLine, money, nextForState, pauseLine, renderEnvironment, SOURCE, stateText, waitFor, workNext } from "./common.ts";

const newUsage = `usage: islet new [<name>] [options]

Create an environment and wait until it is ready. Without a name, Islet picks
one (brisk-otter). Names are lower case letters, digits and hyphens.

  --template <name>       the template to start from (islet template list)
  --repo <url>            a repository to clone into the workspace
  --ref <ref>             the branch, tag or commit of --repo
  --no-repo-config        ignore the repository's own devcontainer.json
  --file <path>           a devcontainer.json (JSONC) layered over the template
  --image <image>         the image, over the template's
  --cpus <n>              at least this many CPUs
  --memory <size>         at least this much memory, e.g. 8gb
  --disk <size>           at least this much disk, e.g. 20gb
  --arch <arch>           amd64 or arm64
  --region <region>       a region: eu, us, asia, or narrower (eu-de)
  --capacity <kind>       on-demand, spot or spot-with-fallback
  --provider <name>       where it runs (islet provider list)
  --runtime <name@range>  a runtime to start, e.g. t3-server (repeatable);
                          without one, the template's or the agent CLIs;
                          --runtime control: nothing but islet shell and run
  --label <key=value>     a label (repeatable)
  --no-wait               return once Islet has accepted it
  --timeout <seconds>     how long to wait until it is ready (default 600)
  --json                  print the environment as JSON

Before it creates, it prints what it is estimated to cost an hour there;
islet spec shows that for each provider without creating anything.
`;

/** `estimate: $0.0416/hr on aws (sample prices as of 2026-11-01)`, from a spec check of the same request: before anything bills. */
async function estimateLine(ctx: Ctx, body: Record<string, unknown>, provider: string | undefined): Promise<string | undefined> {
  const answer = await clientFor(ctx)
    .json(SpecCheckResponse.loose(), "POST", "/v1/specs:check", { body })
    .catch(() => undefined);
  // The provider named, else the one the broker uses when none is: the default it marks.
  const where = answer?.providers.find((each) => (provider ? each.provider === provider : each.default));
  // Nothing prices it there: nothing to say before it starts (status and cost say "not priced" after).
  if (!where?.ok || !where.estimate) return undefined;
  const e = where.estimate;
  return `estimate: ${money(e.costHourly, e.currency, 4)}/hr on ${where.provider} (${e.label ?? SOURCE[e.pricingSource]})`;
}

async function createEnvironment(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      template: { type: "string" },
      repo: { type: "string" },
      ref: { type: "string" },
      "no-repo-config": { type: "boolean" },
      file: { type: "string" },
      image: { type: "string" },
      cpus: { type: "string" },
      memory: { type: "string" },
      disk: { type: "string" },
      arch: { type: "string" },
      region: { type: "string" },
      capacity: { type: "string" },
      provider: { type: "string" },
      runtime: { type: "string", multiple: true },
      label: { type: "string", multiple: true },
      "no-wait": { type: "boolean" },
      timeout: { type: "string" },
      json: { type: "boolean" },
    },
    newUsage,
  );
  const [name] = positionals(rest, ["name"], newUsage, 1);
  if (name !== undefined) checkName(name, newUsage);
  if (values.ref && !values.repo) throw new UsageError("--ref needs --repo", newUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  const cpus = values.cpus === undefined ? undefined : Number(values.cpus);
  if (cpus !== undefined && !(cpus > 0)) throw new UsageError("--cpus must be a positive number", newUsage);
  for (const flag of ["memory", "disk"] as const) {
    if (values[flag] !== undefined && !/^\d+(\.\d+)?(kb|mb|gb|tb)$/i.test(values[flag]!)) throw new UsageError(`--${flag} is a size like 8gb`, newUsage);
  }
  let spec: Spec | undefined = values.file ? parseSpecText(await readFile(resolve(ctx.cwd, values.file), "utf8"), values.file) : undefined;
  if (values.image) spec = { ...spec, image: values.image };
  const host = { ...(cpus ? { cpus } : {}), ...(values.memory ? { memory: values.memory.toLowerCase() } : {}), ...(values.disk ? { storage: values.disk.toLowerCase() } : {}) };
  if (Object.keys(host).length) spec = { ...spec, hostRequirements: { ...spec?.hostRequirements, ...host } };
  const placement = { ...(values.arch ? { arch: values.arch } : {}), ...(values.region ? { region: values.region } : {}), ...(values.capacity ? { capacity: values.capacity } : {}) };
  if (Object.keys(placement).length) {
    const islet = (spec?.customizations as { islet?: Record<string, unknown> } | undefined)?.islet;
    spec = { ...spec, customizations: { ...spec?.customizations, islet: { ...islet, ...placement } } } as Spec;
  }

  const api = environments(clientFor(ctx));
  const request = {
    template: values.template,
    spec,
    repo: values.repo ? { url: values.repo, ...(values.ref ? { ref: values.ref } : {}) } : undefined,
    useRepoConfig: values["no-repo-config"] ? false : undefined,
    runtimes: (values.runtime ?? []).map(parseRuntimeRef),
    provider: values.provider,
  };
  const estimate = values.json ? undefined : await estimateLine(ctx, JSON.parse(JSON.stringify(request)) as Record<string, unknown>, values.provider);
  let env = await api.create({ name, ...request, labels: parseLabels(values.label) });
  // Once the broker took it (a budget's hard cap may refuse it), before it is ready.
  if (estimate) ctx.err(`${estimate}\n`);
  if (values["no-wait"]) {
    ctx.out(values.json ? json(env) : `${env.name} is being created on ${env.provider}\n${next(`islet status ${env.name} --watch`)}`);
    return 0;
  }
  env = await waitFor(ctx, api, env.envId, ["ready"], `creating ${env.name} on ${env.provider}`, timeoutMs);
  if (values.json) ctx.out(json(env));
  else {
    const size = madeLine(env);
    ctx.out(`${env.name} is ready on ${env.provider}${size ? ` (${size})` : ""}\n${env.cost ? `cost: ${hourlyLine(env.cost)}\n` : ""}${await previewLines(api.client, env.name)}${next(await workNext(env, api.client))}`);
  }
  return 0;
}

const listUsage = `usage: islet list [--all] [options]

Your environments and your orgs', newest first.

  --all                 also those shared with you (as owner/name), and the
                        deleted ones a snapshot can bring back
  --state <s,...>       only these states (ready, paused, failed, ...)
  --template <name>     only those made from this template
  --provider <name>     only those on this provider
  --label <key=value>   only those with this label (repeatable)
  --search <text>       a part of the name, the envId, a label or template
  --everyone            everyone's environments (admins)
  --sort storage        largest snapshot storage first (islet storage)
  --json                print the API's { items }; with --all, also its
                        { resumable } entries (environment, latest snapshot)
`;

async function listEnvironments(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      all: { type: "boolean" },
      everyone: { type: "boolean" },
      state: { type: "string" },
      template: { type: "string" },
      provider: { type: "string" },
      label: { type: "string", multiple: true },
      search: { type: "string" },
      sort: { type: "string" },
      json: { type: "boolean" },
    },
    listUsage,
  );
  positionals(rest, [], listUsage);
  if (values.sort !== undefined && values.sort !== "storage") throw new UsageError("--sort takes storage", listUsage);
  const labels = parseLabels(values.label);
  const states = values.state?.split(",").map((s) => s.trim()).filter(Boolean);
  const api = environments(clientFor(ctx));
  const items: ApiEnvironment[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.list({
      all: values.everyone,
      // Plain list: your own and your orgs'; --all (and --everyone) adds those shared with you.
      ...(values.all || values.everyone ? {} : { scope: "own" as const }),
      state: states,
      template: values.template,
      provider: values.provider,
      label: values.label,
      q: values.search,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  const search = values.search?.toLowerCase();
  // The same filters the API applies to the live ones; a deleted one's state is deleted.
  const resumable = values.all
    ? (await api.resumable()).filter(({ environment: e, resumedAs }) =>
        !resumedAs &&
        (!states?.length || states.includes("deleted")) &&
        (!values.template || e.template === values.template) &&
        (!values.provider || e.provider === values.provider) &&
        Object.entries(labels).every(([key, value]) => e.labels?.[key] === value) &&
        (!search || [e.name, e.envId, e.template ?? "", JSON.stringify(e.labels ?? {})].some((field) => field.toLowerCase().includes(search))),
      )
    : [];
  // By what their snapshots take (GET /v1/storage), largest first; the rest keep their order after them.
  const stored = values.sort === "storage" ? new Map((await clientFor(ctx).json(StorageUsage, "GET", "/v1/storage")).items.map((item) => [item.envId, item.bytes])) : undefined;
  if (stored) items.sort((a, b) => (stored.get(b.envId) ?? -1) - (stored.get(a.envId) ?? -1));
  if (values.json) {
    // The API's own page, every page in one; with --all the API's resumable entries too, snapshot and all.
    ctx.out(json(values.all ? { items, resumable } : { items }));
    return 0;
  }
  const me = items.find((e) => e.owner)?.owner;
  if (!items.length && !resumable.length) {
    ctx.err(`no environments${values.state || values.template || values.provider || values.label || values.search ? " match" : " yet"}\n${next("islet new <name>")}`);
    return 0;
  }
  if (items.length) {
    const showOwner = new Set(items.map((e) => e.owner)).size > 1;
    ctx.out(
      table(
        ["name", "state", "provider", "template", "age", "id", ...(stored ? ["snapshots"] : [])],
        items.map((e) => [showOwner && e.owner !== me ? `${e.owner}/${e.name}` : e.name, e.phase ? `${e.state} (${e.phase})` : e.state, e.agent && !e.agent.online ? `${e.provider} (agent ${e.agent.revoked ? "revoked" : "offline"})` : e.provider, e.template ?? "-", age(e.createdAt), e.envId, ...(stored ? [bytesText(stored.get(e.envId) ?? 0)] : [])]),
      ),
    );
  }
  if (resumable.length) {
    ctx.out(`${items.length ? "\n" : ""}Deleted, and a snapshot can bring them back (islet resume <name>):\n`);
    ctx.out(table(["name", "deleted", "snapshot", "id"], resumable.map((r) => [r.environment.name, r.environment.deletedAt ? `${age(r.environment.deletedAt)} ago` : "-", `${age(r.latest.createdAt)} ago`, r.environment.envId])));
  }
  return 0;
}

const statusUsage = `usage: islet status [<env>] [--watch] [--json]

Show an environment: its state, pause level, size, problem and recent events.

  -f, --watch   keep printing each change until it is deleted (Ctrl-C stops)
  --json        print the environment as JSON (with --watch, one per line)
`;

async function statusCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { watch: { type: "boolean", short: "f" }, json: { type: "boolean" } }, statusUsage);
  const [given] = positionals(rest, ["env"], statusUsage, 1);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, statusUsage, api);
  if (!values.watch) {
    const env = await api.get(ref);
    ctx.out(values.json ? json(env) : `${renderEnvironment(env)}${next(await nextForState(env, api.client))}`);
    return 0;
  }
  let previous = "";
  await api.follow(
    ref,
    (env) => {
      const key = values.json ? JSON.stringify(env) : describe(env);
      if (key !== previous) ctx.out(values.json ? `${key}\n` : `${new Date().toISOString().slice(11, 19)}  ${key}\n`);
      previous = key;
      return env.state === "deleted";
    },
    Number.POSITIVE_INFINITY,
  );
  return 0;
}

const pauseUsage = `usage: islet pause [<env>] [--level <level>] [options]

Pause an environment. Each level keeps a different amount, and costs a
different amount while paused; islet status shows the levels it has. Archive
is charged on its snapshot's real size, which can be less than the disk the
estimate prices.

  --level <level>       suspend, stop, park or archive (default: the
                        provider's, or your policy's)
  --no-wait             return once the pause has started
  --timeout <seconds>   how long to wait (default 600)
  --json                print the environment as JSON
`;

async function pauseCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { level: { type: "string" }, "no-wait": { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } }, pauseUsage);
  const [given] = positionals(rest, ["env"], pauseUsage, 1);
  const level = values.level === undefined ? undefined : PauseLevel.safeParse(values.level);
  if (level && !level.success) throw new UsageError(`--level is one of ${PauseLevel.options.join(", ")}`, pauseUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, pauseUsage, api);
  let env = await api.pause(ref, level?.data);
  if (!values["no-wait"]) env = await waitFor(ctx, api, env.envId, ["paused"], `pausing ${env.name}`, timeoutMs);
  const soFar = env.cost ? `so far ${money(env.cost.soFar, env.cost.currency)} (estimate)\n` : "";
  ctx.out(values.json ? json(env) : `${env.state === "paused" ? pauseLine(env) : describe(env)}\n${soFar}${next(`islet resume ${env.name}`)}`);
  return 0;
}

const resumeUsage = `usage: islet resume [<env>] [options]

Bring back a paused environment, at any pause level, or a deleted one from its
latest snapshot (islet list --all shows those).

  --no-wait             return once the resume has started
  --timeout <seconds>   how long to wait until it is ready (default 600)
  --json                print the environment as JSON
`;

async function resumeCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "no-wait": { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } }, resumeUsage);
  const [given] = positionals(rest, ["env"], resumeUsage, 1);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, resumeUsage, api);
  const before = await api.get(ref).catch(() => undefined);
  let env = await api.resume(ref);
  if (!values["no-wait"]) env = await waitFor(ctx, api, env.envId, ["ready"], `resuming ${env.name}`, timeoutMs);
  if (values.json) {
    ctx.out(json(env));
    return 0;
  }
  const restored = !before || before.envId !== env.envId || before.pause?.survives === "snapshot";
  const how = restored ? "restored from its snapshot" : before?.pause?.survives === "memory" ? "where it left off" : "same files";
  const cost = env.state === "ready" && env.cost ? `cost: ${hourlyLine(env.cost)} · so far ${money(env.cost.soFar, env.cost.currency)}\n` : "";
  ctx.out(`${env.state === "ready" ? `${env.name} is running again, ${how}` : describe(env)}\n${cost}${next(env.state === "ready" ? await workNext(env, api.client) : `islet status ${env.name} --watch`)}`);
  return 0;
}

const renameUsage = `usage: islet rename <env> <new-name> [--json]

Rename an environment. Its envId stays the same, so links keep working.
`;

/** A name the broker would refuse, refused here as a usage error with the rule. */
function checkName(name: string, usage: string): void {
  const parsed = EnvironmentName.safeParse(name);
  if (!parsed.success) throw new UsageError(`${name} is not a name: ${parsed.error.issues[0]!.message}`, usage);
}

async function renameCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, renameUsage);
  const api = environments(clientFor(ctx));
  // One argument is the new name: of this environment inside one, else of one picked at a terminal.
  if (rest.length === 1 && ctx.env.ISLET_ENV_ID) rest.unshift(ctx.env.ISLET_ENV_ID);
  else if (rest.length === 1 && interactive(ctx)) rest.unshift(await envArg(ctx, undefined, renameUsage, api));
  else if (rest.length === 0 && interactive(ctx)) {
    rest.push(await envArg(ctx, undefined, renameUsage, api));
    rest.push((await ctx.prompt(`New name for ${rest[0]}: `)).trim());
  }
  const [ref, name] = positionals(rest, ["env", "new-name"], renameUsage);
  checkName(name!, renameUsage);
  const before = await api.get(ref!);
  const env = await api.rename(before.envId, name!);
  ctx.out(values.json ? json(env) : `${before.name} is now ${env.name}\n${next(`islet status ${env.name}`)}`);
  return 0;
}

const deleteUsage = `usage: islet delete [<env>] [options]

Delete an environment. It shows what goes and asks you to type the name.
Its named snapshots go with it unless you keep them; automatic snapshots
stay for a while either way, so islet resume can bring it back.

  --keep-disk        keep its disk on the provider
  --keep-snapshots   keep its named snapshots (islet snapshot list)
  -y, --yes          do not ask (needed without a terminal)
  --json             print the deleted environment as JSON
`;

async function deleteCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "keep-disk": { type: "boolean" }, "keep-snapshots": { type: "boolean" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, deleteUsage);
  const [given] = positionals(rest, ["env"], deleteUsage, 1);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, deleteUsage, api);
  const env = await api.get(ref);
  const snapshots = await api.snapshots(env.envId).catch(() => []);
  const named = snapshots.filter((s) => s.name);
  const keepNamed = values["keep-snapshots"] ?? false;
  // What a resume can bring it back from: automatic snapshots, and named ones only if they are kept.
  const kept = snapshots.length - (keepNamed ? 0 : named.length);
  if (!values.yes && interactive(ctx)) {
    const plural = (n: number) => `${n} named snapshot${n === 1 ? "" : "s"}`;
    ctx.err(
      [
        `This deletes ${env.name} (${env.envId}) on ${env.provider}:`,
        "  - the environment, and everything running in it",
        values["keep-disk"] ? "  - but not its disk, which stays on the provider (--keep-disk)" : "  - its disk",
        ...(named.length ? [keepNamed ? `  - but not its ${plural(named.length)} (--keep-snapshots)` : `  - its ${plural(named.length)} (${named.map((s) => s.name).join(", ")}); --keep-snapshots keeps them`] : []),
        kept ? `It keeps ${kept} snapshot${kept === 1 ? "" : "s"}: islet resume ${env.name} brings it back.` : "It has no snapshot left, so it cannot be brought back.",
        "",
      ].join("\n"),
    );
  }
  await confirmByName(ctx, env.name, values.yes, deleteUsage, `islet delete ${env.name}`);
  const gone = await api.delete(env.envId, { keepDisk: values["keep-disk"] ?? false, keepSnapshots: keepNamed });
  ctx.out(values.json ? json(gone) : `${env.name} deleted\n${next(kept ? `islet resume ${env.name}, to bring it back` : "islet new <name>")}`);
  return 0;
}

const openUsage = `usage: islet open [<env>] [<runtime>] [--print] [--json]

Open a runtime of the environment in your browser: T3 Code, code-server or
another web runtime. Without <runtime>, the first one it has.

  --print   print the URL only; it carries a short-lived token
  --json    print the endpoint as JSON (with its token)
`;

async function openCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { print: { type: "boolean" }, json: { type: "boolean" } }, openUsage);
  const [given, runtime] = positionals(rest, ["env", "runtime"], openUsage, 2);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, openUsage, api);
  const { endpoints } = await api.connect(ref);
  const web = endpoints.filter((e): e is WsEndpoint => e.kind === "ws" && (!runtime || e.runtime === runtime));
  const endpoint = web.find((e) => e.runtime === "t3-server") ?? web[0];
  if (!endpoint) {
    const has = endpoints.map((e) => e.runtime);
    throw new IsletError("not_found", `${ref} has no ${runtime ? `web runtime named ${runtime}` : "web runtime"}${has.length ? `; it has ${has.join(", ")}` : ""}`);
  }
  if (values.json) {
    ctx.out(json(endpoint));
    return 0;
  }
  const url = browserUrl(endpoint);
  ctx.out(`${url}\n`);
  if (!values.print && !(await openBrowser(ctx, url))) ctx.err("could not start a browser; open the URL above\n");
  return 0;
}

/** The ws endpoint as an http(s) URL with the gateway token in `?islet_token=`. */
export function browserUrl(endpoint: WsEndpoint): string {
  const url = new URL(endpoint.url.replace(/^ws(s?):/, "http$1:"));
  if (endpoint.token) url.searchParams.set("islet_token", endpoint.token);
  return url.toString();
}

function openBrowser(ctx: Ctx, url: string): Promise<boolean> {
  const opener = ctx.env.BROWSER ? splitCommand(ctx.env.BROWSER) : process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["explorer"] : ["xdg-open"];
  return new Promise((done) => {
    const child = spawn(opener[0]!, [...opener.slice(1), url], { stdio: "ignore", env: ctx.env as NodeJS.ProcessEnv });
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0));
  });
}

export const environmentCommands: Command[] = [
  { path: ["new"], args: "[<name>]", section: "Environments", summary: "create an environment and wait until it is ready", usage: newUsage, run: createEnvironment },
  { path: ["list"], section: "Environments", summary: "your environments (--all: also deleted ones)", usage: listUsage, run: listEnvironments },
  { path: ["status"], args: "[<env>]", section: "Environments", summary: "state, pause level, problem and events", usage: statusUsage, run: statusCommand },
  { path: ["pause"], args: "[<env>]", section: "Environments", summary: "pause it; islet resume brings it back", usage: pauseUsage, run: pauseCommand },
  { path: ["resume"], args: "[<env>]", section: "Environments", summary: "resume a paused or deleted environment", usage: resumeUsage, run: resumeCommand },
  { path: ["rename"], args: "<env> <new-name>", section: "Environments", summary: "rename it; links keep working", usage: renameUsage, run: renameCommand },
  { path: ["delete"], args: "[<env>]", section: "Environments", summary: "delete it, after showing what goes", usage: deleteUsage, run: deleteCommand },
  { path: ["open"], args: "[<env>] [<runtime>]", section: "Work inside", summary: "open T3 Code or another web runtime", usage: openUsage, run: openCommand },
];

