import { chownSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { HangarError, MaterializedReport } from "@hangar/protocol";
import { cloneRepo } from "./clone.ts";
import { userEnv, withBundlePath } from "./env.ts";
import { credentialAgent, forgeEnv, forgePaths, includeInSystemGitconfig, writeForgeFiles } from "./forge.ts";
import { hookCommands } from "./hooks.ts";
import type { Inputs } from "./inputs.ts";
import { appendLog, tailLines } from "./log.ts";
import { materialize } from "./materialize/index.ts";
import { writeOwned } from "./materialize/fsutil.ts";
import type { BundlePaths } from "./paths.ts";
import { run, type Identity } from "./proc.ts";
import { writeJsonAtomic, type Reporter, type RuntimeStatus } from "./report.ts";
import { loadRuntimes, resolveRuntimes } from "./runtimes/manifest.ts";
import { supervise, type Supervised } from "./runtimes/supervisor.ts";
import { ensureOwnedDir, ensureUser, lookupUser, type UserInfo } from "./user.ts";
import { applySnapshot, downloadSnapshot, statePaths, takeSnapshot, uploadSnapshot } from "./snapshot.ts";

/** Takes a snapshot and uploads it; set once bootstrap is ready when policy enables snapshots. */
export type Snapshotter = (reason: "stop" | "periodic" | "manual") => Promise<{ size: number }>;

export const AGENTS_RUNTIME = "agents";

/** Thrown after a step failure has been recorded in bootstrap.json. */
export class StepFailed extends Error {}

export interface BootstrapOptions {
  inputs: Inputs;
  paths: BundlePaths;
  reporter: Reporter;
  print: (line: string) => void;
  readyTimeoutMs: number;
  /** Supervised runtimes are pushed here as they start, so a shutdown can stop them mid-bootstrap. */
  supervised: Supervised[];
}

export function defaultWorkspace(inputs: Inputs): string {
  const repo = inputs.spec.customizations?.hangar?.repo?.url;
  const name = repo ? basename(repo.replace(/\/+$/, "")).replace(/\.git$/, "") : "workspace";
  return inputs.spec.workspaceFolder ?? `/workspaces/${name || "workspace"}`;
}

/** Who the environment belongs to, and how to verify the gateway's X-Hangar-Assertion. */
export function identityEnv(inputs: Inputs): Record<string, string> {
  return {
    HANGAR_ENV_ID: inputs.envId,
    HANGAR_OWNER: inputs.owner,
    ...(inputs.assertion
      ? { HANGAR_ASSERTION_ISSUER: inputs.assertion.issuer, HANGAR_ASSERTION_JWKS_URL: inputs.assertion.jwksUrl }
      : {}),
  };
}

function currentUser(): UserInfo {
  const info = userInfo();
  return { name: info.username, uid: info.uid, gid: info.gid, home: process.env.HOME ?? info.homedir, shell: info.shell ?? "/bin/sh" };
}

/** Login shells get what runtimes get: the bundled CLIs and the forge config directories. */
export function profileScript(paths: BundlePaths, options: { agents: boolean; tools: boolean; forge: boolean }): string {
  const tail = [...(options.tools ? [paths.toolsBin] : []), paths.nodeBin].join(":");
  const marker = options.agents ? paths.agentsBin : options.tools ? paths.toolsBin : paths.nodeBin;
  const forge = forgePaths(paths.forge);
  return `# Written by hangar-init: CLIs bundled with Hangar${options.forge ? " and forge credentials" : ""}.
export HANGAR_HOME=${JSON.stringify(paths.home)}
case ":$PATH:" in
  *":${marker}:"*) ;;
  *) PATH="${options.agents ? `${paths.agentsBin}:` : ""}$PATH:${tail}" ;;
esac
export PATH
${options.forge ? `export GH_CONFIG_DIR=${JSON.stringify(forge.gh)}
export GLAB_CONFIG_DIR=${JSON.stringify(forge.glab)}
export HANGAR_ACCESS_FILE=${JSON.stringify(paths.access)}
` : ""}`;
}

export async function bootstrap(options: BootstrapOptions): Promise<Snapshotter | undefined> {
  const { inputs, paths, reporter, print } = options;
  const spec = inputs.spec;
  const hangar = spec.customizations?.hangar ?? {};
  const isRoot = process.getuid?.() === 0;

  const step = async <T>(name: string, body: (log: (line: string) => void, logPath: string) => Promise<T> | T): Promise<T> => {
    reporter.step(name);
    print(`hangar: ${name}`);
    const logPath = join(paths.logs, `${name}.log`);
    const log = (line: string) => appendLog(logPath, line);
    try {
      return await body(log, logPath);
    } catch (cause) {
      const error = HangarError.wrap(cause);
      log(`hangar: ${error.message}`);
      reporter.fail(name, error.message, tailLines(logPath, 200));
      print(`hangar: ${name} failed: ${error.message}`);
      throw new StepFailed(error.message);
    }
  };

  const runtimes = await step("inputs", (log) => {
    const resolved = resolveRuntimes(inputs.runtimes, loadRuntimes(paths.runtimes));
    log(`env ${inputs.envId} for ${inputs.owner}; runtimes: ${resolved.map((entry) => entry.manifest.name).join(", ") || "none"}`);
    return resolved;
  });
  const withAgents = runtimes.some((entry) => entry.manifest.name === AGENTS_RUNTIME);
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
      user = currentUser();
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
      chownSync(paths.secrets, user.uid, user.gid);
      for (const name of Object.keys(inputs.secrets)) chownSync(join(paths.secrets, name), user.uid, user.gid);
      if ((withAgents || tools || inputs.hangar) && existsSync("/etc")) {
        mkdirSync("/etc/profile.d", { recursive: true });
        writeFileSync("/etc/profile.d/hangar.sh", profileScript(paths, { agents: withAgents, tools, forge: !!inputs.hangar }), { mode: 0o644 });
      }
    }
    log(`workspace ${workspace}`);
    return { user, identity };
  });

  let env = withBundlePath(userEnv(process.env, spec, inputs.secrets, user), paths, withAgents, tools);
  env.HANGAR_HOME = paths.home;
  const cwd = workspace;

  const forge = forgePaths(paths.forge);
  const forgeHosts = await step("forge", async (log) => {
    const access = inputs.hangar;
    if (!access) {
      log("no broker credential: forge tokens are not configured");
      return [];
    }
    const owner = isRoot ? user : undefined;
    try {
      writeForgeFiles(forge, [], paths.gitHelper, owner);
      if (isRoot) includeInSystemGitconfig("/etc/gitconfig", forge.gitconfig);
    } catch (error) {
      log(`forge files: ${HangarError.wrap(error).message}`);
    }
    const agent = credentialAgent({ access, paths: forge, helper: paths.gitHelper, owner, onReport: reporter.forge, log });
    const items = await agent.start();
    log(items.length ? `forge tokens for ${items.map((item) => item.host).join(", ")}` : "no forge tokens yet; the credential agent keeps trying");
    return items.map((item) => item.host);
  });
  if (inputs.hangar) env = { ...env, ...forgeEnv(env, forge, paths.gitHelper, forgeHosts) };
  if (inputs.hangar) {
    // For hangar-zone: the agent manages this environment's zones with the environment's own credential.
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
    const report = await materialize({
      spec,
      secrets: inputs.secrets,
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
        const note = `runtime ${entry.manifest.name} needs root and init is not root; skipped`;
        notes.push(note);
        log(note);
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
        throw new HangarError("internal", `${HangarError.wrap(error).message}${cause ? `: ${cause}` : ""}`);
      }
      log(`${entry.manifest.name} is healthy`);
    }
  });
  ready = true;
  reporter.ready(statuses(), notes.length ? notes.join("; ") : undefined);
  print("hangar: ready");

  const access = inputs.hangar;
  if (!snapshots || !access) return undefined;
  return async (reason) => {
    if (isRoot) ensureOwnedDir(dirname(scratch), user);
    const { archive } = await takeSnapshot({ envId: inputs.envId, home: user.home, paths: snapshotPaths, maxSize: snapshots.maxSize, ...(gitContext ? { git: gitContext } : {}), scratch, owner });
    await uploadSnapshot(access, archive, reason);
    return { size: archive.length };
  };
}

