import { chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { HangarError, MaterializedReport, type EnvironmentArtifactory } from "@hangar/protocol";
import { cloneRepo } from "./clone.ts";
import { componentDirs, componentPath, componentStatus, detectImage, loadComponents, selectComponents, type Found } from "./components.ts";
import { userEnv } from "./env.ts";
import { credentialAgent, forgeEnv, forgePaths, includeInSystemGitconfig, writeForgeFiles } from "./forge.ts";
import { hookCommands } from "./hooks.ts";
import { withSpan, type Logger } from "@hangar/telemetry";
import type { Inputs } from "./inputs.ts";
import { appendLog, tailLines } from "./step-log.ts";
import { AGENT_COMPONENTS, COMPONENT_COMMANDS, fillPlaceholders, INSTRUCTIONS_TITLE, joinInstructions, neededComponents } from "@hangar/core";
import { materialize } from "./materialize/index.ts";
import { pkgPaths } from "./pkg/config.ts";
import { configure, placeholderValues, preparePackages } from "./pkg/environment.ts";
import { writeOwned } from "./materialize/fsutil.ts";
import type { BundlePaths } from "./paths.ts";
import { run, type Identity } from "./proc.ts";
import { writeJsonAtomic, type Reporter, type RuntimeStatus } from "./report.ts";
import { loadRuntimes, resolveRuntimes } from "./runtimes/manifest.ts";
import { supervise, type Supervised } from "./runtimes/supervisor.ts";
import { ensureOwnedDir, ensureUser, lookupUser, type UserInfo } from "./user.ts";
import { applySnapshot, downloadSnapshot, statePaths, takeSnapshot, uploadSnapshot } from "./snapshot.ts";

/** Takes a snapshot and uploads it; set once bootstrap is ready when policy enables snapshots. */
export type Snapshotter = (reason: "pause" | "periodic" | "manual") => Promise<{ size: number; id?: string | undefined }>;

/** Thrown after a step failure has been recorded in bootstrap.json. Its message never carries a command's output. */
export class StepFailed extends Error {}

/**
 * A step error with what a runtime or command printed (`output`): that goes to the step log and
 * bootstrap.json, which the user reads, and never into Hangar's own log lines or spans.
 */
export class StepError extends HangarError {
  readonly output: string;
  constructor(message: string, output: string) {
    super("internal", message);
    this.output = output;
  }
}

export interface BootstrapOptions {
  inputs: Inputs;
  paths: BundlePaths;
  reporter: Reporter;
  /** Hangar's own process log (stdout); what steps print goes to their step logs. */
  logger: Logger;
  readyTimeoutMs: number;
  /** Supervised runtimes are pushed here as they start, so a shutdown can stop them mid-bootstrap. */
  supervised: Supervised[];
  /** The image's environment, as hooks and runtimes get it (init's own may differ). */
  env?: NodeJS.ProcessEnv;
  /** Called as each step ends, for the step-duration metric. */
  onStep?: (step: string, seconds: number, result: "ok" | "failed") => void;
}

export function defaultWorkspace(inputs: Inputs): string {
  const repo = inputs.spec.customizations?.hangar?.repo?.url;
  const name = repo ? basename(repo.replace(/\/+$/, "")).replace(/\.git$/, "") : "workspace";
  return inputs.spec.workspaceFolder ?? `/workspaces/${name || "workspace"}`;
}

/**
 * The environment contract's variables (next.md section 19), the same on every provider: its id, name and
 * owner, the Hangar URL it can reach, and the region its provider picked (empty when the provider names
 * none). TZ is UTC unless the spec or the image (its own `ENV TZ`) sets it. Hooks, runtimes and login
 * shells all get them, over anything the spec sets: TZ is the only one a template may choose.
 */
export function contractEnv(inputs: Inputs, imageEnv: Record<string, string | undefined> = {}): Record<string, string> {
  const spec = inputs.spec;
  const setsTz = imageEnv.TZ !== undefined || [spec.containerEnv, spec.remoteEnv, spec.customizations?.hangar?.env].some((layer) => layer && Object.hasOwn(layer, "TZ"));
  return {
    HANGAR_ENV_ID: inputs.envId,
    // A provider driven directly (no broker, no name) is told no name: the envId is the name then.
    HANGAR_ENV_NAME: inputs.context?.name || inputs.envId,
    HANGAR_OWNER: inputs.owner,
    HANGAR_URL: inputs.context?.url ?? inputs.hangar?.url ?? "",
    HANGAR_REGION: inputs.context?.region ?? "",
    ...(setsTz ? {} : { TZ: "UTC" }),
  };
}

/**
 * Environment networks and workload identity (next.md section 19), the same on every provider: the networks it
 * started in, the file its peers' names are kept in (also /etc/hosts where the environment may write it), and the
 * identity token the control runtime keeps fresh.
 */
export function networkEnv(inputs: Inputs, paths: { network: string; identity: string }): Record<string, string> {
  return {
    HANGAR_NETWORKS: (inputs.context?.networks ?? []).join(","),
    HANGAR_PEERS: join(paths.network, "hosts"),
    HANGAR_IDENTITY_TOKEN_FILE: join(paths.identity, "token"),
  };
}

/**
 * What hooks and runtimes start from: the image's variables, the spec's layers, then the contract's over
 * them all. A template may choose TZ (contractEnv leaves it out then), nothing else of the contract; an
 * image's own ENV TZ is kept too.
 */
export function baseEnv(inputs: Inputs, imageEnv: Record<string, string | undefined>, user: UserInfo): Record<string, string> {
  return { ...userEnv(imageEnv, inputs.spec, inputs.secrets, user), ...contractEnv(inputs, imageEnv) };
}

/**
 * Who the environment belongs to, and how to verify the gateway's X-Hangar-Assertion (the broker's public
 * keys too when inputs carry them, so a runtime can verify without reaching the broker).
 */
export function identityEnv(inputs: Inputs): Record<string, string> {
  const assertion = inputs.assertion;
  return {
    HANGAR_ENV_ID: inputs.envId,
    HANGAR_OWNER: inputs.owner,
    ...(assertion ? { HANGAR_ASSERTION_ISSUER: assertion.issuer, HANGAR_ASSERTION_JWKS_URL: assertion.jwksUrl } : {}),
    ...(assertion?.keys?.length ? { HANGAR_ASSERTION_KEYS: JSON.stringify(assertion.keys) } : {}),
  };
}


/**
 * Who init runs as when it is not root. A platform that assigns the uid (OpenShift restricted, a pod's
 * runAsUser) often has no passwd entry for it, so userInfo() throws: then the uid, $HOME (or /tmp) and
 * the name the spec asked for.
 */
export function currentUser(env: Record<string, string | undefined> = process.env, wanted?: string, info: () => { username: string; uid: number; gid: number; homedir: string; shell: string | null } = () => userInfo()): UserInfo {
  try {
    const found = info();
    return { name: found.username, uid: found.uid, gid: found.gid, home: env.HOME || found.homedir, shell: found.shell ?? "/bin/sh" };
  } catch {
    const uid = process.getuid?.() ?? 0;
    return { name: env.USER || wanted || String(uid), uid, gid: process.getgid?.() ?? uid, home: env.HOME && env.HOME !== "/" ? env.HOME : "/tmp", shell: "/bin/sh" };
  }
}

/** A value for sh, in single quotes: nothing inside is expanded, and a ' is closed, escaped and reopened. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Login shells get what runtimes get: the bundle's bins the image lacks, the forge config directories and
 * `env` (the contract's variables, package sources). Every value is single-quoted, so a `$`, a backtick or
 * a quote in one is taken as it is; a key sh cannot export is left out.
 */
export function profileScript(paths: BundlePaths, options: { head: readonly string[]; tail: readonly string[]; forge: boolean; env?: Record<string, string> }): string {
  const dirs = [...options.head, ...options.tail];
  const forge = forgePaths(paths.forge);
  const path = dirs.length
    ? `case ":$PATH:" in
  *${shellQuote(`:${dirs[0]}:`)}*) ;;
  *) PATH=${[...options.head.map((dir) => shellQuote(`${dir}:`)), '"$PATH"', ...options.tail.map((dir) => shellQuote(`:${dir}`))].join("")} ;;
esac
export PATH
`
    : "";
  return `# Written by Hangar: CLIs bundled with Hangar${options.forge ? " and forge credentials" : ""}${options.env && Object.keys(options.env).length ? ", package sources and trusted CAs" : ""}.
export HANGAR_HOME=${shellQuote(paths.home)}
${path}${options.forge ? `export GH_CONFIG_DIR=${shellQuote(forge.gh)}
export GLAB_CONFIG_DIR=${shellQuote(forge.glab)}
export HANGAR_ACCESS_FILE=${shellQuote(paths.access)}
` : ""}${Object.entries(options.env ?? {})
    .filter(([key]) => SHELL_NAME.test(key))
    .map(([key, value]) => `export ${key}=${shellQuote(value)}\n`)
    .join("")}${options.env?.HANGAR_ENV_NAME === undefined ? "" : renamedScript(paths)}`;
}

/** A rename the broker pushed into the running environment (the control runtime writes it) wins over the name it started with. */
const renamedScript = (paths: BundlePaths) => {
  const file = shellQuote(join(paths.control, "name"));
  return `if [ -r ${file} ]; then HANGAR_ENV_NAME=$(cat ${file}); export HANGAR_ENV_NAME; fi\n`;
};

const INCLUDE_MARK = "# hangar: the environment's variables for login shells";

/**
 * Without root there is no /etc/profile.d to write: the profile goes next to init's other files and the
 * user's own login files include it (~/.profile, and bash's ~/.bash_profile or ~/.bash_login when there,
 * since bash then reads only that one). Once each, and only while the file exists.
 */
export function includeUserProfile(home: string, profile: string): void {
  const line = `${INCLUDE_MARK}\n[ -r ${shellQuote(profile)} ] && . ${shellQuote(profile)}\n`;
  for (const name of [".profile", ".bash_profile", ".bash_login"]) {
    const file = join(home, name);
    if (name !== ".profile" && !existsSync(file)) continue;
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.includes(INCLUDE_MARK)) continue;
    writeFileSync(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${line}`, { mode: 0o644 });
  }
}

export async function bootstrap(options: BootstrapOptions): Promise<Snapshotter | undefined> {
  const { inputs, paths, reporter, logger } = options;
  const imageEnv = options.env ?? process.env;
  const spec = inputs.spec;
  const hangar = spec.customizations?.hangar ?? {};
  const isRoot = process.getuid?.() === 0;

  // Each step is a span under the trace that created or started the environment (inputs' telemetry).
  const step = <T>(name: string, body: (log: (line: string) => void, logPath: string) => Promise<T> | T): Promise<T> =>
    withSpan(`bootstrap ${name}`, { attributes: { "hangar.step": name } }, async () => {
      reporter.step(name);
      logger.info("Bootstrap step started", { step: name });
      const logPath = join(paths.logs, `${name}.log`);
      const log = (line: string) => appendLog(logPath, line);
      const started = performance.now();
      try {
        const out = await body(log, logPath);
        options.onStep?.(name, (performance.now() - started) / 1000, "ok");
        return out;
      } catch (cause) {
        const error = HangarError.wrap(cause);
        const full = cause instanceof StepError && cause.output ? `${error.message}: ${cause.output}` : error.message;
        options.onStep?.(name, (performance.now() - started) / 1000, "failed");
        log(`hangar: ${full}`);
        reporter.fail(name, full, tailLines(logPath, 200));
        logger.error("Bootstrap step failed; its log is in /run/hangar/logs", { step: name, error: error.message });
        throw new StepFailed(error.message);
      }
    });

  const runtimes = await step("inputs", (log) => {
    // Control's manifest is `always`: resolveRuntimes starts it first whether or not the request names it.
    const resolved = resolveRuntimes(inputs.runtimes, loadRuntimes(paths.runtimes));
    log(`env ${inputs.envId} for ${inputs.owner}; runtimes: ${resolved.map((entry) => entry.manifest.name).join(", ") || "none"}`);
    return resolved;
  });
  const tools = existsSync(paths.toolsBin);

  await step("secrets", (log) => {
    mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
    for (const [name, value] of Object.entries(inputs.secrets)) {
      writeFileSync(join(paths.secrets, name), value, { mode: 0o400 });
      log(`wrote secret ${name}`);
    }
  });

  const workspace = defaultWorkspace(inputs);
  const { user, identity } = await step("user", (log) => {
    let user: UserInfo;
    let identity: Identity = {};
    if (!isRoot) {
      user = currentUser(process.env, spec.remoteUser);
      if (spec.remoteUser && spec.remoteUser !== user.name) {
        log(`init is not root; running everything as ${user.name} instead of remoteUser ${spec.remoteUser}`);
      }
      mkdirSync(user.home, { recursive: true });
      mkdirSync(workspace, { recursive: true });
    } else {
      if (spec.remoteUser && spec.remoteUser !== "root") {
        const ensured = ensureUser(spec.remoteUser);
        user = ensured.user;
        identity = { uid: user.uid, gid: user.gid };
        log(`${ensured.created ? "created" : "found"} user ${user.name} (${user.uid}:${user.gid}, home ${user.home})`);
      } else {
        user = lookupUser("root") ?? { name: "root", uid: 0, gid: 0, home: "/root", shell: "/bin/sh" };
      }
      ensureOwnedDir(user.home, user);
      ensureOwnedDir(workspace, user);
      chownSync(paths.activity, user.uid, user.gid);
      if (existsSync(paths.control)) chownSync(paths.control, user.uid, user.gid);
      for (const dir of [paths.network, paths.identity]) if (existsSync(dir)) chownSync(dir, user.uid, user.gid);
      // The control runtime (as the user) keeps its network peers' names in /etc/hosts; without root it cannot, and
      // they are in HANGAR_PEERS only (next.md section 19). Only the file, rewritten in place: it is often a bind mount.
      try {
        if (existsSync("/etc/hosts")) chownSync("/etc/hosts", user.uid, user.gid);
      } catch (error) {
        log(`could not let ${user.name} write /etc/hosts, so network peers' names are in HANGAR_PEERS only: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
      }
      chownSync(paths.secrets, user.uid, user.gid);
      for (const name of Object.keys(inputs.secrets)) chownSync(join(paths.secrets, name), user.uid, user.gid);
    }
    log(`workspace ${workspace}`);
    return { user, identity };
  });

  const contract = { ...contractEnv(inputs, imageEnv), ...networkEnv(inputs, paths) };
  const base = { ...baseEnv(inputs, imageEnv, user), ...networkEnv(inputs, paths) };
  const components = await step("components", async (log) => {
    const needed = neededComponents(hangar, runtimes.map((entry) => entry.manifest.name));
    let image = new Map<string, Found>();
    try {
      image = await detectImage(paths.home, needed, { ...identity, env: { ...base, PATH: componentPath(base.PATH, paths.home, { head: [], tail: [] }) } });
    } catch (error) {
      log(`detecting the image's tools failed, so the bundle's are used: ${HangarError.wrap(error).message}`);
    }
    const t3Request = inputs.runtimes.find((request) => request.name === "t3-server")?.version;
    const choices = selectComponents({ home: paths.home, needed, bundle: loadComponents(paths.home), image, tools: hangar.tools, ranges: t3Request ? { t3: t3Request } : {} });
    for (const choice of choices) log(`${choice.name}: ${choice.source}${choice.version ? ` ${choice.version}` : ""}${choice.path ? ` at ${choice.path}` : ""}${choice.note ? ` (${choice.note})` : ""}`);
    reporter.components(choices.map(componentStatus));
    const t3 = choices.find((choice) => choice.name === "t3");
    if (t3?.source === "missing") throw new HangarError("not_found", `t3-server needs T3 Code, and neither the image (t3 ${t3Request ?? "at the bundle's version"}) nor the bundle has it`);
    const agents = choices.filter((choice) => (AGENT_COMPONENTS as readonly string[]).includes(choice.name));
    if (agents.length && agents.every((choice) => choice.source === "missing")) {
      const which = agents.map((choice) => COMPONENT_COMMANDS[choice.name]).join(", ");
      throw new HangarError("not_found", `the agents runtime needs an agent CLI, and neither the image nor the bundle has any of ${which} (build the bundle without --no-agents, or use an image that has one)`);
    }
    if (choices.find((choice) => choice.name === "code-server")?.source === "missing") {
      throw new HangarError("not_found", "the code-server runtime needs code-server, and neither the image nor the bundle has it (build the bundle with --code-server)");
    }
    return choices;
  });
  // The core's bin (hangar package) always, after gh and glab.
  const dirs = componentDirs(components, [...(tools ? [paths.toolsBin] : []), join(paths.home, "bin")]);
  let env: Record<string, string> = { ...base, PATH: componentPath(base.PATH, paths.home, dirs), HANGAR_HOME: paths.home };
  const t3 = components.find((choice) => choice.name === "t3" && choice.path);
  if (t3?.path) env.HANGAR_T3 = t3.path;
  const codeServer = components.find((choice) => choice.name === "code-server" && choice.path);
  if (codeServer?.path) env.HANGAR_CODE_SERVER = codeServer.path;
  const cwd = workspace;

  const pkg = pkgPaths(join(paths.run, "pkg"));
  const packages = await step("packages", (log) => {
    const prepared = preparePackages({ operator: hangar.operator, user, isRoot, bundleHome: paths.home, paths: pkg, log });
    // Login shells (an ssh session, a terminal) get the contract's variables too, whatever the image's profile sets.
    const login = { ...contract, ...(base.TZ === undefined ? {} : { TZ: base.TZ }), ...prepared.env };
    const script = profileScript(paths, { ...dirs, forge: !!inputs.hangar, env: login });
    if (isRoot && existsSync("/etc")) {
      mkdirSync("/etc/profile.d", { recursive: true });
      writeFileSync("/etc/profile.d/hangar.sh", script, { mode: 0o644 });
    } else if (!isRoot) {
      const profile = join(paths.run, "profile.sh");
      writeFileSync(profile, script, { mode: 0o644 });
      try {
        includeUserProfile(user.home, profile);
      } catch (error) {
        log(`login shells will not get the environment's variables: ${HangarError.wrap(error).message}`);
      }
    }
    return prepared;
  });
  env = { ...env, ...packages.env };
  let reconfigure = false;

  const forge = forgePaths(paths.forge);
  const forgeState = await step("forge", async (log) => {
    const access = inputs.hangar;
    if (!access) {
      log("no broker credential: forge tokens are not configured");
      return { hosts: [], artifactory: undefined };
    }
    const owner = isRoot ? user : undefined;
    try {
      writeForgeFiles(forge, [], paths.gitHelper, owner);
      if (isRoot) includeInSystemGitconfig("/etc/gitconfig", forge.gitconfig);
    } catch (error) {
      log(`forge files: ${HangarError.wrap(error).message}`);
    }
    const config = packages.config;
    // Refreshes rewrite every tool config with the new token, once the first full setup below has run.
    const onArtifactory = config
      ? async (credential: EnvironmentArtifactory | undefined) => {
          if (reconfigure) await configure(config, pkg, credential, { isRoot });
        }
      : undefined;
    const agent = credentialAgent({ access, paths: forge, helper: paths.gitHelper, owner, onReport: reporter.forge, log, ...(onArtifactory ? { onArtifactory } : {}) });
    const items = await agent.start();
    log(items.length ? `forge tokens for ${items.map((item) => item.host).join(", ")}` : "no forge tokens yet; the credential agent keeps trying");
    if (config) log(agent.artifactory ? `Artifactory credential for ${agent.artifactory.username ?? "the owner"}` : "no Artifactory credential: tools read anonymously");
    return { hosts: items.map((item) => item.host), artifactory: agent.artifactory };
  });
  const forgeHosts = forgeState.hosts;

  await step("tool-configs", async (log) => {
    const config = packages.config;
    if (!config) return log("no Artifactory in policy: package managers keep the image's configuration");
    for (const result of await configure(config, pkg, forgeState.artifactory, { isRoot, log })) log(`${result.ecosystem}: ${result.ok ? "" : "not set up: "}${result.message}`);
    reconfigure = true;
  });
  if (inputs.hangar) env = { ...env, ...forgeEnv(env, forge, paths.gitHelper, forgeHosts) };
  if (inputs.hangar) {
    // For hangar zone: the agent manages this environment's zones with the environment's own credential.
    writeFileSync(paths.access, `${JSON.stringify(inputs.hangar)}\n`, { mode: 0o600 });
    if (isRoot) chownSync(paths.access, user.uid, user.gid);
    env.HANGAR_ACCESS_FILE = paths.access;
  }

  await step("clone", async (log, logPath) => {
    if (!hangar.repo) return log("no repo to clone");
    const repoHost = URL.canParse(hangar.repo.url) ? new URL(hangar.repo.url).host : undefined;
    if (repoHost && forgeHosts.includes(repoHost) && existsSync(paths.gitHelper)) {
      log(`cloning with the forge credential for ${repoHost}`);
      return void (await cloneRepo({ url: hangar.repo.url, ...(hangar.repo.ref ? { ref: hangar.repo.ref } : {}), dir: workspace, env, logPath, runDir: paths.run, ...identity, helper: paths.gitHelper }));
    }
    const credential = inputs.git ? { username: inputs.git.username, secretFile: join(paths.secrets, inputs.git.secret) } : undefined;
    await cloneRepo({
      url: hangar.repo.url,
      ...(hangar.repo.ref ? { ref: hangar.repo.ref } : {}),
      dir: workspace,
      env,
      logPath,
      runDir: paths.run,
      ...identity,
      ...(credential ? { credential } : {}),
    });
  });

  const marker = join(user.home, ".local", "state", "hangar", "created");
  const firstStart = !existsSync(marker);
  const snapshots = hangar.snapshots;
  const snapshotPaths = statePaths({ spec, runtimes: runtimes.map((entry) => entry.manifest) });
  const gitContext = hangar.repo ? { dir: workspace, env, ...identity } : undefined;
  const scratch = join(user.home, ".local", "state", "hangar", "snapshots");
  const owner = isRoot ? { uid: user.uid, gid: user.gid } : undefined;

  // A fresh disk of an environment resumed from a snapshot: state comes back before hooks, config and runtimes.
  // Best effort: an environment that cannot restore still starts, and says so; it never fails over a snapshot.
  let restoreNote: string | undefined;
  await step("restore", async (log) => {
    if (!snapshots || !inputs.hangar) return log("snapshots are not enabled");
    if (!firstStart) return log("not a fresh disk; nothing to restore");
    try {
      const archive = await downloadSnapshot(inputs.hangar);
      if (!archive) return log("no snapshot to restore");
      if (isRoot) ensureOwnedDir(dirname(scratch), user);
      const restored = await applySnapshot(archive, { home: user.home, paths: snapshotPaths, ...(gitContext ? { git: gitContext } : {}), scratch, owner, log });
      log(`restored ${restored.paths.join(", ") || "no state paths"}${restored.wip ? " and uncommitted work" : ""}`);
    } catch (error) {
      const message = HangarError.wrap(error).message;
      log(`could not restore a snapshot: ${message}; starting without it`);
      restoreNote = `started without restoring a snapshot (${message})`;
    }
  });

  const runHook = async (name: "onCreateCommand" | "postCreateCommand" | "postStartCommand", logPath: string) => {
    for (const argv of hookCommands(spec[name])) {
      appendLog(logPath, `$ ${argv.join(" ")}`);
      const code = await run({ argv, env, cwd, logPath, ...identity });
      if (code !== 0) throw new HangarError("internal", `${name} exited with ${code}`);
    }
  };

  for (const name of ["onCreateCommand", "postCreateCommand"] as const) {
    await step(name, async (log, logPath) => {
      if (!firstStart) return log(`not the first start (${marker} exists); skipped`);
      await runHook(name, logPath);
    });
  }
  if (firstStart) writeOwned(marker, `${new Date().toISOString()}\n`, 0o644, user);

  await step("materialize", async (log, logPath) => {
    mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
    const values = await placeholderValues({ config: packages.config, osPackages: packages.osPackages, paths: pkg, network: hangar.network, forges: forgeHosts, workspace, ca: hangar.operator?.ca });
    const text = typeof hangar.instructions === "string" ? hangar.instructions : joinInstructions(undefined, hangar.instructions);
    const report = await materialize({
      spec,
      secrets: inputs.secrets,
      instructions: text ? `${INSTRUCTIONS_TITLE}\n\n${fillPlaceholders(text, values)}` : undefined,
      ...(packages.config ? { extraMcp: { artifactory: { type: "stdio" as const, command: join(paths.home, "bin", "hangar"), args: ["package", "mcp"], env: { HANGAR_PKG_DIR: pkg.dir } } } } : {}),
      home: user.home,
      owner: user,
      bundleHome: paths.home,
      tmp: paths.tmp,
      log,
      runGit: (argv, gitCwd) => run({ argv, env, cwd: gitCwd, logPath }),
    });
    writeJsonAtomic(paths.materialized, MaterializedReport.parse(report));
  });

  await step("postStartCommand", (_, logPath) => runHook("postStartCommand", logPath));

  const notes: string[] = restoreNote ? [restoreNote] : [];
  const skipped: { name: string; reason: string }[] = [];
  const started: Supervised[] = [];
  const statuses = (): RuntimeStatus[] =>
    started.map((runtime) => ({
      name: runtime.name,
      version: runtime.manifest.version,
      kind: runtime.manifest.kind,
      ...(runtime.manifest.port === undefined ? {} : { port: runtime.manifest.port }),
      healthy: runtime.healthy,
      ...(runtime.healthy || runtime.lastError === undefined ? {} : { error: runtime.lastError }),
    }));
  let ready = false;
  await step("runtimes", async (log) => {
    for (const entry of runtimes) {
      if (entry.manifest.start?.root && !isRoot) {
        const reason = `it needs root, and this environment's entrypoint runs as uid ${process.getuid?.() ?? "unknown"}`;
        skipped.push({ name: entry.manifest.name, reason });
        notes.push(`runtime ${entry.manifest.name} skipped: ${reason}`);
        log(`runtime ${entry.manifest.name} skipped: ${reason}`);
        logger.warn("A runtime that needs root was skipped: the entrypoint is not root", { step: "runtimes" });
        continue;
      }
      const runtime = supervise(entry, {
        env: { ...env, ...identityEnv(inputs) },
        cwd,
        user: identity,
        bundleHome: paths.home,
        logDir: paths.logs,
        activityDir: paths.activity,
        onChange: () => ready && reporter.runtimes(statuses()),
      });
      runtime.start();
      started.push(runtime);
      options.supervised.push(runtime);
      log(`starting ${entry.manifest.name} ${entry.manifest.version}`);
      try {
        await runtime.waitReady(options.readyTimeoutMs);
      } catch (error) {
        const lines = tailLines(runtime.logPath, 200);
        for (const line of lines) log(line);
        const cause = lines.filter((line) => !/^hangar: (starting|.* exited with)/.test(line)).at(-1);
        throw new StepError(HangarError.wrap(error).message, cause ?? "");
      }
      log(`${entry.manifest.name} is healthy`);
    }
  });
  ready = true;
  reporter.ready(statuses(), notes.length ? notes.join("; ") : undefined, skipped);
  logger.info("Environment is ready");

  const access = inputs.hangar;
  if (!snapshots || !access) return undefined;
  return async (reason) => {
    if (isRoot) ensureOwnedDir(dirname(scratch), user);
    const { archive } = await takeSnapshot({ envId: inputs.envId, home: user.home, paths: snapshotPaths, maxSize: snapshots.maxSize, ...(gitContext ? { git: gitContext } : {}), scratch, owner });
    const stored = await uploadSnapshot(access, archive, reason);
    return { size: archive.length, id: stored.id };
  };
}

