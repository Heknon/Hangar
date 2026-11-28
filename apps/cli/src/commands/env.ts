import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { HangarError, parseRuntimeRef, type Environment, type SshEndpoint, type State, type WsEndpoint } from "@hangar/protocol";
import { parseSpecText } from "@hangar/core";
import { parse, parseLabels, parseSeconds, positionals, splitCommand, splitDashDash } from "../args.ts";
import type { Backend, ListInput } from "../backend.ts";
import { age, fields, json, table, UsageError, type Ctx } from "../io.ts";

export function describe(env: Environment): string {
  const recovery = env.recovery && !env.recovery.gaveUp ? ` [restarting, attempt ${env.recovery.attempt} of ${env.recovery.maxAttempts}]` : "";
  return `${env.name}  ${env.state}${env.phase ? ` (${env.phase})` : ""}${env.message ? `: ${env.message}` : ""}${recovery}`;
}

const ACTIVE: readonly State[] = ["pending", "provisioning", "bootstrapping", "ready"];
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const durationMs = (d: string | undefined) => (d && /^\d+[smhd]$/.test(d) ? Number(d.slice(0, -1)) * UNIT_MS[d.slice(-1)]! : undefined);
const inFuture = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};

/** "pauses in 1h" / "deleted in 13d if unused", from the last activity and the resolved lifecycle. */
export function lifecycleLine(env: Environment & { spec?: { customizations?: { hangar?: { lifecycle?: { idleTimeout?: string; ttl?: string } } } } }, now = Date.now()): string | undefined {
  const lifecycle = env.spec?.customizations?.hangar?.lifecycle;
  const quiet = now - Date.parse(env.lastActiveAt);
  const idle = durationMs(lifecycle?.idleTimeout);
  const ttl = durationMs(lifecycle?.ttl);
  const parts = [
    idle !== undefined && ACTIVE.includes(env.state) ? `pauses in ${inFuture(idle - quiet)} if idle` : undefined,
    ttl !== undefined ? `deleted in ${inFuture(ttl - quiet)} if unused` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : undefined;
}

/** Problem, recovery and diagnostics, for `hangar status`. */
export function renderDiagnostics(env: Environment, now = Date.now()): string {
  const out: string[] = [];
  const { diagnostics, problem, recovery } = env;
  if (problem) out.push(`\nproblem  ${problem.code}${problem.retryable ? " (retryable)" : ""}: ${problem.message}${problem.detail ? `\n         ${problem.detail}` : ""}`);
  if (recovery) {
    out.push(
      recovery.gaveUp
        ? `recovery gave up after ${recovery.attempt} attempt${recovery.attempt === 1 ? "" : "s"}`
        : `recovery attempt ${recovery.attempt} of ${recovery.maxAttempts}${recovery.nextAttemptAt ? `, next ${recovery.nextAttemptAt}` : ""}`,
    );
  }
  const pod = diagnostics?.pod;
  if (pod) {
    out.push(`\npod ${pod.name}: ${pod.phase}${pod.reason ? ` (${pod.reason})` : ""}${pod.node ? ` on ${pod.node}` : ""}${pod.qosClass ? `, ${pod.qosClass}` : ""}${pod.message ? `\n  ${pod.message}` : ""}`);
    for (const c of pod.conditions) out.push(`  ${c.type}=${c.status}${c.reason ? ` ${c.reason}` : ""}${c.message ? `: ${c.message}` : ""}`);
    for (const c of pod.containers) {
      const state = [c.state, c.reason, c.exitCode === undefined ? undefined : `exit ${c.exitCode}`].filter(Boolean).join(" ");
      const last = c.lastState ? `; last ${[c.lastState.state, c.lastState.reason, c.lastState.exitCode === undefined ? undefined : `exit ${c.lastState.exitCode}`].filter(Boolean).join(" ")}` : "";
      out.push(`  ${c.init ? "init " : ""}${c.name}: ${state}, ${c.ready ? "ready" : "not ready"}, ${c.restartCount} restarts${last}`);
    }
  }
  if (diagnostics?.events.length) {
    out.push("\nevents:");
    for (const e of diagnostics.events) out.push(`  ${e.lastSeen ? age(e.lastSeen, now).padStart(4) : "   -"}  ${e.type.padEnd(7)}  ${e.reason}  ${e.object}: ${e.message}${e.count && e.count > 1 ? ` (x${e.count})` : ""}`);
  }
  for (const log of diagnostics?.logs ?? []) out.push(`\nlogs ${log.source}:`, ...log.lines.map((line) => `  ${line}`));
  return out.length ? `${out.join("\n")}\n` : "";
}

const runtimeRef = (r: { name: string; version?: string | undefined }) => (r.version ? `${r.name}@${r.version}` : r.name);

export function renderEnvironment(env: Environment): string {
  return fields([
    ["name", env.name],
    ["envId", env.envId],
    ["state", env.state],
    ["phase", env.phase],
    ["message", env.message],
    ["paused", env.pause ? `${env.pause.label} since ${env.pause.since} (keeps ${env.pause.survives}, bills ${env.pause.billing})` : undefined],
    ["owner", env.owner],
    ["provider", env.provider],
    ["placement", env.placement ? [env.placement.region, env.placement.arch, env.placement.capacity].filter(Boolean).join(", ") || undefined : undefined],
    ["template", env.template],
    ["runtimes", env.runtimes.map(runtimeRef).join(", ")],
    ["labels", Object.entries(env.labels).map(([k, v]) => `${k}=${v}`).join(", ")],
    ["specHash", env.specHash],
    ["created", env.createdAt],
    ["lastActive", env.lastActiveAt],
    ["lifecycle", lifecycleLine(env)],
  ]) + renderDiagnostics(env);
}

/** One status line on stderr: rewritten in place on a terminal, one line per change otherwise. */
export function statusLine(ctx: Ctx) {
  let previous = "";
  return {
    update(env: Environment) {
      const line = describe(env);
      if (line === previous) return;
      previous = line;
      ctx.err(ctx.isTTY ? `\r\x1b[2K${line}` : `${line}\n`);
    },
    finish() {
      if (ctx.isTTY && previous) ctx.err("\n");
    },
  };
}

/** Follow an environment until it reaches one of `targets`; `failed` (unless targeted) and `deleted` are errors. */
export async function waitFor(ctx: Ctx, backend: Backend, envId: string, targets: readonly State[], timeoutMs: number): Promise<Environment> {
  const line = statusLine(ctx);
  try {
    return await backend.follow(
      envId,
      (env) => {
        line.update(env);
        if (targets.includes(env.state)) return true;
        if (env.state === "failed") {
          throw new HangarError("internal", `environment ${envId} failed${env.phase ? ` during ${env.phase}` : ""}: ${env.message ?? "no message"}`);
        }
        if (env.state === "deleted") throw new HangarError("not_found", `environment ${envId} was deleted`);
        return false;
      },
      timeoutMs,
    );
  } finally {
    line.finish();
  }
}

export const createUsage = `usage: hangar create [options]

Create an environment.

  --name <name>           its name (broker only; without one the broker picks one)
  --template <name>       template to start from (broker only)
  --repo <url>            repository to clone
  --ref <ref>             branch, tag or commit of --repo
  --no-repo-config        do not read the repo's own devcontainer file
  -f, --file <path>       devcontainer.json (JSONC) to use as the spec
  --image <image>         image (direct mode default layer, or overrides -f)
  --runtime <name@range>  runtime to start, e.g. t3-server@>=0.0.40 (repeatable)
  --label <k=v>           label (repeatable)
  --provider <name>       broker provider to use
  --wait                  follow events until ready or failed
  --timeout <seconds>     how long --wait waits (default 600)
  --json                  print the environment as JSON
`;

export async function create(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      name: { type: "string" },
      template: { type: "string" },
      repo: { type: "string" },
      ref: { type: "string" },
      "no-repo-config": { type: "boolean" },
      file: { type: "string", short: "f" },
      image: { type: "string" },
      runtime: { type: "string", multiple: true },
      label: { type: "string", multiple: true },
      provider: { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      json: { type: "boolean" },
    },
    createUsage,
  );
  positionals(rest, [], createUsage);
  if (values.ref && !values.repo) throw new UsageError("--ref needs --repo", createUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  let spec = values.file ? parseSpecText(await readFile(resolve(ctx.cwd, values.file), "utf8"), values.file) : undefined;
  if (values.image) spec = { ...spec, image: values.image };
  if (backend.mode === "direct" && !spec?.image && !spec?.build) throw new UsageError("direct mode needs -f devcontainer.json or --image", createUsage);

  let env = await backend.create({
    name: values.name,
    template: values.template,
    spec,
    repo: values.repo ? { url: values.repo, ...(values.ref ? { ref: values.ref } : {}) } : undefined,
    useRepoConfig: values["no-repo-config"] ? false : undefined,
    runtimes: (values.runtime ?? []).map(parseRuntimeRef),
    labels: parseLabels(values.label),
    provider: values.provider,
  });
  if (values.wait) env = await waitFor(ctx, backend, env.envId, ["ready"], timeoutMs);
  ctx.out(values.json ? json(env) : renderEnvironment(env));
  return 0;
}

export const listUsage = `usage: hangar list [options]

List your environments and those shared with you, newest first.

  --state <s,…>       only these states (ready, paused, failed, …)
  --template <name>   only environments from this template
  --provider <name>   only environments on this provider
  --label <k=v>       only environments with this label (repeatable)
  --search <text>     a substring of the name, the envId, a label or the template
  --limit <n>         page size (default 50, max 200)
  --page-all          fetch every page (--json always does)
  --deleted           recently deleted environments instead (hangar recreate brings one back)
  --all               everyone's (admins only on a broker)
  --json              print the environments as a JSON array
`;

export async function list(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      all: { type: "boolean" },
      deleted: { type: "boolean" },
      state: { type: "string" },
      template: { type: "string" },
      provider: { type: "string" },
      label: { type: "string", multiple: true },
      search: { type: "string" },
      limit: { type: "string" },
      "page-all": { type: "boolean" },
      json: { type: "boolean" },
    },
    listUsage,
  );
  positionals(rest, [], listUsage);
  parseLabels(values.label);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 200)) throw new UsageError("--limit must be 1 to 200", listUsage);
  const query: ListInput = {
    all: values.all ?? false,
    deleted: values.deleted,
    state: values.state?.split(",").map((s) => s.trim()).filter(Boolean),
    template: values.template,
    provider: values.provider,
    label: values.label,
    q: values.search,
    limit,
  };
  const items: Environment[] = [];
  let cursor: string | undefined;
  do {
    const page = await backend.list({ ...query, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && (values.json || values["page-all"]));
  if (values.json) {
    ctx.out(json(items));
    return 0;
  }
  if (!items.length) {
    ctx.err(values.deleted ? "no recently deleted environments\n" : "no environments\n");
    return 0;
  }
  ctx.out(
    values.deleted
      ? table(
          ["name", "env", "owner", "template", "deleted", "by"],
          items.map((e) => [e.name, e.envId, e.owner, e.template ?? "-", e.deletedAt ? age(e.deletedAt) : "-", e.deletedReason === "ttl" ? "system (ttl)" : e.deletedReason === "gone" ? "system (provider)" : (e.deletedBy ?? "-")]),
        )
      : table(
          ["name", "env", "state", "owner", "provider", "template", "age"],
          items.map((e) => [e.name, e.envId, e.phase ? `${e.state} (${e.phase})` : e.state, e.owner, e.provider, e.template ?? "-", age(e.createdAt)]),
        ),
  );
  if (cursor) ctx.err(`showing the first ${items.length}; --page-all lists every page\n`);
  return 0;
}

export const recreateUsage = `usage: hangar recreate <envId> [--wait] [--timeout <seconds>] [--json]

Create a new environment from a recently deleted one: its resolved spec, template, runtimes and labels,
checked against today's policy. Secrets are resolved again; the new environment gets a new id.
`;

export async function recreate(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(argv, { wait: { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } }, recreateUsage);
  const [envId] = positionals(rest, ["envId"], recreateUsage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  let env = await backend.recreate(envId!);
  if (values.wait) env = await waitFor(ctx, backend, env.envId, ["ready"], timeoutMs);
  ctx.out(values.json ? json(env) : renderEnvironment(env));
  return 0;
}

export const statusUsage = `usage: hangar status <env> [--json]\n`;

export async function status(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, statusUsage);
  const [envId] = positionals(rest, ["envId"], statusUsage);
  const env = await backend.status(envId!);
  ctx.out(values.json ? json(env) : renderEnvironment(env));
  return 0;
}

export const eventsUsage = `usage: hangar events <env> [--json]

Stream status changes until the environment is deleted (Ctrl-C to stop). --json prints one JSON object per line.
`;

export async function events(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, eventsUsage);
  const [envId] = positionals(rest, ["envId"], eventsUsage);
  let previous = "";
  await backend.follow(
    envId!,
    (env) => {
      const line = values.json ? JSON.stringify(env) : `${new Date().toISOString()}  ${describe(env)}`;
      const key = values.json ? line : describe(env);
      if (key !== previous) ctx.out(`${line}\n`);
      previous = key;
      return env.state === "deleted";
    },
    Number.POSITIVE_INFINITY,
  );
  return 0;
}

const lifecycleUsage = (verb: string) => `usage: hangar ${verb} <env> [--wait] [--timeout <seconds>] [--json]\n`;
export const startUsage = lifecycleUsage("start");
export const stopUsage = lifecycleUsage("stop");

export async function lifecycle(verb: "start" | "stop", argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const usage = lifecycleUsage(verb);
  const { values, positionals: rest } = parse(argv, { wait: { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } }, usage);
  const [envId] = positionals(rest, ["envId"], usage);
  const timeoutMs = parseSeconds(values.timeout, 600, "timeout");
  await backend[verb](envId!);
  const env = values.wait ? await waitFor(ctx, backend, envId!, [verb === "start" ? "ready" : "paused"], timeoutMs) : await backend.status(envId!);
  ctx.out(values.json ? json(env) : `${describe(env)}\n`);
  return 0;
}

export const deleteUsage = `usage: hangar delete <env> [--keep-disk] [--json]\n`;

export async function remove(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "keep-disk": { type: "boolean" }, json: { type: "boolean" } }, deleteUsage);
  const [ref] = positionals(rest, ["envId"], deleteUsage);
  const gone = await backend.delete(ref!, values["keep-disk"] ?? false);
  ctx.out(values.json ? json({ envId: gone.envId, ...(gone.name ? { name: gone.name } : {}), state: "deleted" }) : `${ref}  deleted${values["keep-disk"] ? " (disk kept)" : ""}\n`);
  return 0;
}

export const connectUsage = `usage: hangar connect <env> [--json] [--runtime <name>] [--ssh [-- <ssh args…>]] [--open]

Print the environment's endpoints.

  --ssh             exec ssh with the returned certificate and host key
  --open            open the ws endpoint's web UI in a browser (prints the URL)
  --runtime <name>  pick the endpoint for this runtime
  --json            print the endpoints as JSON (includes tokens)
`;

export async function connect(argv: string[], ctx: Ctx, backend: Backend): Promise<number> {
  const { before, after } = splitDashDash(argv);
  const { values, positionals: rest } = parse(
    before,
    { json: { type: "boolean" }, ssh: { type: "boolean" }, open: { type: "boolean" }, runtime: { type: "string" } },
    connectUsage,
  );
  const [envId] = positionals(rest, ["envId"], connectUsage);
  if (values.ssh && values.open) throw new UsageError("--ssh and --open are exclusive", connectUsage);
  if (after && !values.ssh) throw new UsageError("arguments after -- are passed to ssh and need --ssh", connectUsage);
  const { endpoints } = await backend.connect(envId!);
  const matching = endpoints.filter((e) => !values.runtime || e.runtime === values.runtime);

  if (values.ssh) {
    const endpoint = matching.find((e): e is SshEndpoint => e.kind === "ssh");
    if (!endpoint) throw new HangarError("not_found", `environment ${envId} has no ssh endpoint${values.runtime ? ` for ${values.runtime}` : ""}`);
    return execSsh(ctx, endpoint, after ?? []);
  }
  if (values.open) {
    const endpoint = matching.find((e): e is WsEndpoint => e.kind === "ws");
    if (!endpoint) throw new HangarError("not_found", `environment ${envId} has no ws endpoint${values.runtime ? ` for ${values.runtime}` : ""}`);
    const url = browserUrl(endpoint);
    ctx.out(`${url}\n`);
    await openBrowser(ctx, url);
    return 0;
  }
  if (values.json) {
    ctx.out(json({ endpoints: matching }));
    return 0;
  }
  if (!matching.length) {
    ctx.err(`environment ${envId} has no endpoints\n`);
    return 0;
  }
  ctx.out(
    table(
      ["runtime", "kind", "address", "expires"],
      matching.map((e) =>
        e.kind === "ws"
          ? [e.runtime, e.kind, e.url, e.expiresAt ?? "-"]
          : [e.runtime, e.kind, `${e.user}@${e.host}:${e.port}${e.jump ? ` via ${e.jump}` : ""}`, e.credential.expiresAt ?? "-"],
      ),
    ),
  );
  return 0;
}

/** The ws endpoint as an http(s) URL with the gateway token in `?hangar_token=`. */
export function browserUrl(endpoint: WsEndpoint): string {
  const url = new URL(endpoint.url.replace(/^ws(s?):/, "http$1:"));
  if (endpoint.token) url.searchParams.set("hangar_token", endpoint.token);
  return url.toString();
}

function run(ctx: Ctx, command: string[], options: { inherit: boolean }): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: options.inherit ? "inherit" : "ignore", env: ctx.env as NodeJS.ProcessEnv });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function openBrowser(ctx: Ctx, url: string): Promise<void> {
  const opener = ctx.env.BROWSER ? splitCommand(ctx.env.BROWSER) : process.platform === "darwin" ? ["open"] : ["xdg-open"];
  if ((await run(ctx, [...opener, url], { inherit: false })) !== 0) ctx.err("could not open a browser; open the URL above\n");
}

const knownHostsName = (host: string, port: number) => (port === 22 ? host : `[${host}]:${port}`);

/** ssh arguments for an endpoint whose key, certificate and known_hosts live in `dir`. */
export function sshArgs(endpoint: SshEndpoint, dir: string, extra: readonly string[]): string[] {
  const args: string[] = [];
  if (endpoint.credential.type !== "none") args.push("-i", join(dir, "id"), "-o", "IdentitiesOnly=yes");
  if (endpoint.hostKey) args.push("-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-o", "StrictHostKeyChecking=yes");
  if (endpoint.proxyCommand) args.push("-o", `ProxyCommand=${endpoint.proxyCommand}`);
  if (endpoint.credential.type === "cert") args.push("-o", `CertificateFile=${join(dir, "id-cert.pub")}`);
  args.push("-p", String(endpoint.port));
  if (endpoint.jump) args.push("-J", endpoint.jump);
  args.push(`${endpoint.user}@${endpoint.host}`, ...extra);
  return args;
}

/** Write the credential to a 0700 temp dir (files 0600), run ssh, and remove the dir when it exits. */
export function writeSshFiles(endpoint: SshEndpoint): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-ssh-"));
  const withNewline = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);
  const { credential } = endpoint;
  const privateKey = credential.type === "cert" ? credential.privateKey : credential.type === "key" ? credential.value : undefined;
  if (credential.type !== "none" && !privateKey) {
    rmSync(dir, { recursive: true, force: true });
    throw new HangarError("internal", "the ssh endpoint has a certificate but no private key");
  }
  if (privateKey) writeFileSync(join(dir, "id"), withNewline(privateKey), { mode: 0o600 });
  if (credential.type === "cert" && credential.value) writeFileSync(join(dir, "id-cert.pub"), withNewline(credential.value), { mode: 0o600 });
  if (endpoint.hostKey) writeFileSync(join(dir, "known_hosts"), `${knownHostsName(endpoint.host, endpoint.port)} ${endpoint.hostKey.trim()}\n`, { mode: 0o600 });
  return dir;
}

async function execSsh(ctx: Ctx, endpoint: SshEndpoint, extra: string[]): Promise<number> {
  const dir = writeSshFiles(endpoint);
  try {
    const ssh = ctx.env.HANGAR_SSH ? splitCommand(ctx.env.HANGAR_SSH) : ["ssh"];
    const code = await run(ctx, [...ssh, ...sshArgs(endpoint, dir, extra)], { inherit: true });
    if (code === 127) throw new HangarError("internal", `could not run ${ssh[0]}`);
    return code;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
