import { spawn } from "node:child_process";
import { chownSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { IsletError, type IsletAccess, type RuntimeManifest } from "@islet/protocol";
import { parseSize } from "@islet/core";
import { extractTar } from "./materialize/tar.ts";

/**
 * Snapshots keep what a fresh disk cannot rebuild: the harness's and agent CLIs' state (thread
 * databases, sessions) and uncommitted work in the repo, as a git bundle. A deleted environment is
 * resumed by creating a new one and restoring its newest snapshot before anything else starts.
 *
 * Archive layout (tar.gz): `islet-snapshot.json`, `home/<path under ~>`, `abs/<absolute path>`, and
 * `git/wip.bundle`.
 */

/** Where each agent CLI keeps its sessions; restored before the materializer writes fresh config. */
export const AGENT_STATE: Record<string, string[]> = {
  "claude-code": ["~/.claude", "~/.claude.json"],
  codex: ["~/.codex"],
  opencode: ["~/.local/share/opencode"],
};

export const SNAPSHOT_MANIFEST = "islet-snapshot.json";

export interface SnapshotManifest {
  version: 1;
  envId: string;
  createdAt: string;
  /** The declared paths as written (`~/…` or absolute), and whether each existed. */
  paths: { path: string; present: boolean }[];
  git?: { branch?: string; head: string; wip: boolean };
}

export interface StateSources {
  spec: { customizations?: { islet?: { agents?: string[]; state?: string[] } } };
  runtimes: Pick<RuntimeManifest, "state">[];
}

/** Every path a snapshot of this environment keeps, deduplicated, in declaration order. */
export function statePaths(sources: StateSources): string[] {
  const islet = sources.spec.customizations?.islet ?? {};
  return [...new Set([...sources.runtimes.flatMap((r) => r.state ?? []), ...(islet.agents ?? []).flatMap((a) => AGENT_STATE[a] ?? []), ...(islet.state ?? [])])];
}

const expand = (path: string, home: string) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
/** Where a declared path lives inside the archive. */
const archivePath = (path: string) => (path === "~" || path.startsWith("~/") ? join("home", path.slice(2)) : join("abs", path.replace(/^\/+/, "")));

// ---- tar (ustar, with GNU long names, which extractTar reads) ----

interface TarEntry {
  name: string;
  type: "file" | "dir";
  mode: number;
  mtime: number;
  body?: Buffer;
}

function header(name: string, size: number, mode: number, mtime: number, type: string): Buffer {
  const block = Buffer.alloc(512);
  const put = (value: string, offset: number, length: number) => block.write(value.slice(0, length), offset, length, "utf8");
  const octal = (value: number, offset: number, length: number) => put(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length);
  put(name, 0, 100);
  octal(mode & 0o7777, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.floor(mtime / 1000), 136, 12);
  block.fill(" ", 148, 156);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of block) sum += byte;
  octal(sum, 148, 7);
  block[155] = 0x20;
  return block;
}

const pad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

export function writeTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const name = entry.type === "dir" ? `${entry.name.replace(/\/+$/, "")}/` : entry.name;
    const body = entry.body ?? Buffer.alloc(0);
    if (Buffer.byteLength(name) > 100) {
      const long = Buffer.from(`${name}\0`);
      parts.push(header("././@LongLink", long.length, 0, 0, "L"), long, pad(long.length));
    }
    parts.push(header(name, entry.type === "dir" ? 0 : body.length, entry.mode, entry.mtime, entry.type === "dir" ? "5" : "0"));
    if (entry.type === "file") parts.push(body, pad(body.length));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** Files and directories under `source`, as tar entries named under `prefix`. Links, sockets and devices are skipped. */
function collect(source: string, prefix: string, budget: { left: number; limit: string }, out: TarEntry[]): void {
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    out.push({ name: prefix, type: "dir", mode: stat.mode, mtime: stat.mtimeMs });
    for (const name of readdirSync(source).sort()) collect(join(source, name), join(prefix, name), budget, out);
  } else if (stat.isFile()) {
    budget.left -= stat.size;
    if (budget.left < 0) throw new IsletError("quota_exceeded", `the snapshot is larger than ${budget.limit} (policy snapshots.maxSize); not taken`);
    out.push({ name: prefix, type: "file", mode: stat.mode, mtime: stat.mtimeMs, body: readFileSync(source) });
  }
}

// ---- git ----

export interface GitContext {
  dir: string;
  env: Record<string, string>;
  uid?: number | undefined;
  gid?: number | undefined;
}

function git(ctx: GitContext, args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", `safe.directory=${ctx.dir}`, "-C", ctx.dir, ...args], {
      env: { ...ctx.env, ...extraEnv, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      ...(ctx.uid === undefined ? {} : { uid: ctx.uid }),
      ...(ctx.gid === undefined ? {} : { gid: ctx.gid }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => resolve({ code: 127, stdout, stderr: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

const must = async (ctx: GitContext, args: string[], extraEnv: Record<string, string> = {}) => {
  const result = await git(ctx, args, extraEnv);
  if (result.code !== 0) throw new IsletError("internal", `git ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
};

const WIP_REF = "refs/islet/wip";
const IDENTITY = { GIT_AUTHOR_NAME: "Islet", GIT_AUTHOR_EMAIL: "islet@localhost", GIT_COMMITTER_NAME: "Islet", GIT_COMMITTER_EMAIL: "islet@localhost" };

/**
 * Uncommitted work and local commits, without touching the user's index or branches: the working tree
 * goes into a commit on HEAD through a temporary index, and the bundle carries every commit not on a
 * remote. Undefined when the directory is not a git work tree or has no commits.
 */
export async function captureWip(ctx: GitContext, scratch: string): Promise<{ bundle: Buffer; branch?: string; head: string } | undefined> {
  if (!existsSync(join(ctx.dir, ".git"))) return undefined;
  const head = await git(ctx, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return undefined;
  const branch = (await git(ctx, ["symbolic-ref", "-q", "--short", "HEAD"])).stdout || undefined;
  const index = join(scratch, "wip.index");
  const file = join(scratch, "wip.bundle");
  const env = { GIT_INDEX_FILE: index };
  try {
    await must(ctx, ["read-tree", "HEAD"], env);
    await must(ctx, ["add", "-A"], env);
    const tree = await must(ctx, ["write-tree"], env);
    const wip = await must(ctx, ["commit-tree", tree, "-p", head.stdout, "-m", "islet: uncommitted work at snapshot"], IDENTITY);
    await must(ctx, ["update-ref", WIP_REF, wip]);
    await must(ctx, ["bundle", "create", file, WIP_REF, "--not", "--remotes"]);
    return { bundle: readFileSync(file), ...(branch ? { branch } : {}), head: head.stdout };
  } finally {
    await git(ctx, ["update-ref", "-d", WIP_REF]);
    rmSync(index, { force: true });
    rmSync(file, { force: true });
  }
}

/**
 * Put the snapshot's branch at its commit and its working tree back, changes left uncommitted. When the
 * bundle's base is gone from the remote (a force-push), the bundle is kept at `keep` for manual recovery.
 */
export async function restoreWip(ctx: GitContext, bundleFile: string, meta: { branch?: string | undefined; head: string }, keep: string, log: (line: string) => void): Promise<boolean> {
  const fetched = await git(ctx, ["fetch", "--no-tags", bundleFile, `${WIP_REF}:${WIP_REF}`]);
  if (fetched.code !== 0) {
    mkdirSync(dirname(keep), { recursive: true });
    cpSync(bundleFile, keep);
    log(`uncommitted work could not be restored (${fetched.stderr || "git fetch failed"}); the bundle is at ${keep}`);
    return false;
  }
  try {
    if (meta.branch) {
      await must(ctx, ["checkout", "-q", "-B", meta.branch, meta.head]);
      const upstream = await git(ctx, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${meta.branch}`]);
      if (upstream.code === 0) await git(ctx, ["branch", "-q", `--set-upstream-to=origin/${meta.branch}`]);
    } else {
      await must(ctx, ["checkout", "-q", "--detach", meta.head]);
    }
    await must(ctx, ["restore", `--source=${WIP_REF}`, "--worktree", "--staged", "--", ":/"]);
    await must(ctx, ["reset", "-q"]);
    return true;
  } finally {
    await git(ctx, ["update-ref", "-d", WIP_REF]);
  }
}

// ---- take and apply ----

export interface SnapshotContext {
  envId: string;
  home: string;
  paths: string[];
  maxSize: string;
  git?: GitContext;
  /** On disk, not tmpfs: a snapshot can be large. */
  scratch: string;
  /** Owns the scratch directory, so git (run as this user) can write its temporary index there. */
  owner?: { uid: number; gid: number } | undefined;
  now?: () => number;
}

export async function takeSnapshot(ctx: SnapshotContext): Promise<{ archive: Buffer; manifest: SnapshotManifest }> {
  const limit = parseSize(ctx.maxSize);
  const budget = { left: limit, limit: ctx.maxSize };
  const entries: TarEntry[] = [];
  const declared: SnapshotManifest["paths"] = [];
  for (const path of ctx.paths) {
    const source = expand(path, ctx.home);
    const present = existsSync(source);
    declared.push({ path, present });
    if (present) collect(source, archivePath(path), budget, entries);
  }
  scratchDir(ctx.scratch, ctx.owner);
  let wip: Awaited<ReturnType<typeof captureWip>>;
  if (ctx.git) {
    const scratch = mkdtempSync(join(ctx.scratch, "git-"));
    if (ctx.owner) chownSync(scratch, ctx.owner.uid, ctx.owner.gid);
    try {
      wip = await captureWip(ctx.git, scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (wip) {
    budget.left -= wip.bundle.length;
    if (budget.left < 0) throw new IsletError("quota_exceeded", `the snapshot is larger than ${ctx.maxSize} (policy snapshots.maxSize); not taken`);
    entries.push({ name: "git/wip.bundle", type: "file", mode: 0o600, mtime: Date.now(), body: wip.bundle });
  }
  const manifest: SnapshotManifest = {
    version: 1,
    envId: ctx.envId,
    createdAt: new Date((ctx.now ?? Date.now)()).toISOString(),
    paths: declared,
    ...(wip ? { git: { ...(wip.branch ? { branch: wip.branch } : {}), head: wip.head, wip: true } } : {}),
  };
  const manifestBody = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  return { archive: gzipSync(writeTar([{ name: SNAPSHOT_MANIFEST, type: "file", mode: 0o644, mtime: Date.now(), body: manifestBody }, ...entries])), manifest };
}

/**
 * The scratch directory, private to the environment's user: git runs as that user and writes its temporary index
 * below it, which it cannot do through a directory only root may enter.
 */
function scratchDir(path: string, owner: { uid: number; gid: number } | undefined): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (owner) chownSync(path, owner.uid, owner.gid);
}

function chownTree(path: string, uid: number, gid: number): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  chownSync(path, uid, gid);
  if (stat.isDirectory()) for (const name of readdirSync(path)) chownTree(join(path, name), uid, gid);
}

export interface ApplyOptions {
  home: string;
  /** Only paths still declared now are restored: a snapshot never writes where this environment's config does not say. */
  paths: string[];
  git?: GitContext;
  scratch: string;
  owner?: { uid: number; gid: number } | undefined;
  log: (line: string) => void;
}

/** Restore a snapshot onto a fresh disk. Returns what was restored, for the log. */
export async function applySnapshot(archive: Buffer, options: ApplyOptions): Promise<{ paths: string[]; wip: boolean }> {
  scratchDir(options.scratch, options.owner);
  const dir = mkdtempSync(join(options.scratch, "restore-"));
  try {
    extractTar(archive, dir);
    const manifestFile = join(dir, SNAPSHOT_MANIFEST);
    if (!existsSync(manifestFile)) throw new IsletError("invalid_spec", "not an Islet snapshot: no manifest");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as SnapshotManifest;
    const allowed = new Set(options.paths);
    const restored: string[] = [];
    for (const { path, present } of manifest.paths) {
      if (!present) continue;
      if (!allowed.has(path)) {
        options.log(`snapshot path ${path} is no longer declared; skipped`);
        continue;
      }
      const source = join(dir, archivePath(path));
      if (!existsSync(source)) continue;
      const target = expand(path, options.home);
      mkdirSync(dirname(target), { recursive: true });
      rmSync(target, { recursive: true, force: true });
      cpSync(source, target, { recursive: true });
      if (options.owner) chownTree(target, options.owner.uid, options.owner.gid);
      restored.push(path);
    }
    let wip = false;
    const bundle = join(dir, "git", "wip.bundle");
    if (manifest.git && existsSync(bundle) && options.git) {
      if (options.owner) chownTree(bundle, options.owner.uid, options.owner.gid);
      if (options.owner) chownSync(dir, options.owner.uid, options.owner.gid);
      wip = await restoreWip(options.git, bundle, manifest.git, join(options.home, ".local", "state", "islet", "unrestored-wip.bundle"), options.log);
    }
    return { paths: restored, wip };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- the broker ----

/** Where snapshots go: the agent's snapshot endpoint for an environment on an agent that keeps them, else the broker. */
const base = (access: IsletAccess) => (access.snapshotUrl ?? access.url).replace(/\/$/, "");

/** Uploads an archive; the broker answers with the snapshot it stored (its id). */
export async function uploadSnapshot(access: IsletAccess, archive: Buffer, reason: "pause" | "periodic" | "manual", fetchImpl: typeof fetch = fetch): Promise<{ id?: string }> {
  const response = await fetchImpl(`${base(access)}/v1/environment/snapshot?reason=${reason}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${access.token}`, "content-type": "application/gzip" },
    body: new Uint8Array(archive),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new IsletError(response.status === 413 ? "quota_exceeded" : "backend_unavailable", `uploading the snapshot failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  const stored = (await response.json().catch(() => ({}))) as { id?: unknown };
  return typeof stored.id === "string" ? { id: stored.id } : {};
}

/** What the broker said: its error's message, else the start of its answer. */
async function brokerSaid(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === "string") return message;
  } catch {
    // Not JSON: the text itself.
  }
  return text.slice(0, 200);
}

/** How long an environment told to expect a snapshot (`access.restore`) waits for the broker to have it. */
export const RESTORE_WAIT_MS = 120_000;

/**
 * The snapshot the broker chose to restore into this environment, or undefined (204). One told to expect a
 * snapshot (`access.restore`) may ask before the broker has recorded its credential (401) or the snapshot
 * (204, 404): it asks again every `pollMs` for up to `waitMs`, then fails rather than start empty unawares.
 * 410 is the broker saying it will never come (the snapshot was deleted): it fails at once, in the broker's words.
 */
export async function downloadSnapshot(
  access: IsletAccess & { restore?: boolean | undefined },
  fetchImpl: typeof fetch = fetch,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<Buffer | undefined> {
  const deadline = Date.now() + (options.waitMs ?? RESTORE_WAIT_MS);
  for (;;) {
    const response = await fetchImpl(`${base(access)}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(120_000) });
    const early = response.status === 204 || response.status === 404 || response.status === 401;
    if (access.restore && early) {
      if (Date.now() >= deadline) throw new IsletError("backend_unavailable", `the snapshot to restore was not there within ${Math.round((options.waitMs ?? RESTORE_WAIT_MS) / 1000)} s (last answer ${response.status})`);
      await response.arrayBuffer().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2000));
      continue;
    }
    if (response.status === 204 || response.status === 404) return undefined;
    if (response.status === 410) throw new IsletError("not_found", await brokerSaid(response), { retryable: false });
    if (!response.ok) throw new IsletError("backend_unavailable", `downloading the snapshot failed: ${response.status} ${await brokerSaid(response)}`);
    return Buffer.from(await response.arrayBuffer());
  }
}

/** For tests and debugging: write an archive's entries to a directory. */
export function unpackForInspection(archive: Buffer, dest: string): void {
  extractTar(archive, dest);
}
