import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { applySnapshot, downloadSnapshot, statePaths, takeSnapshot, unpackForInspection, writeTar } from "./snapshot.ts";

const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `hangar-snapshot-${name}-`));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env, encoding: "utf8" }).trim();

describe("state paths", () => {
  it("takes runtime, agent and spec paths, once each", () => {
    expect(
      statePaths({
        spec: { customizations: { hangar: { agents: ["claude-code", "unknown"], state: ["~/.cache/tool", "~/.t3"] } } },
        runtimes: [{ state: ["~/.t3"] }, { state: [] }],
      }),
    ).toEqual(["~/.t3", "~/.claude", "~/.claude.json", "~/.cache/tool"]);
  });
});

describe("download", () => {
  const answers = (...statuses: number[]) => {
    const asked: number[] = [];
    const fetchImpl = (async () => {
      const status = statuses[Math.min(asked.length, statuses.length - 1)]!;
      asked.push(status);
      return new Response(status === 200 ? "archive" : status === 204 ? null : "no", { status });
    }) as unknown as typeof fetch;
    return { asked, fetchImpl };
  };
  const access = { url: "http://broker.test", token: "t" };

  it("waits for a snapshot it was told to expect, through a credential or snapshot not recorded yet", async () => {
    const early = answers(401, 204, 404, 200);
    expect((await downloadSnapshot({ ...access, restore: true }, early.fetchImpl, { pollMs: 1 }))?.toString()).toBe("archive");
    expect(early.asked).toEqual([401, 204, 404, 200]);
    // For a bounded time, then it says so rather than start empty unawares.
    const never = answers(401);
    await expect(downloadSnapshot({ ...access, restore: true }, never.fetchImpl, { pollMs: 1, waitMs: 20 })).rejects.toThrow("the snapshot to restore was not there within 0 s (last answer 401)");
  });

  it("stops at once, in the broker's words, when the broker says the snapshot will never come", async () => {
    const asked: number[] = [];
    const gone = (async () => {
      asked.push(410);
      return Response.json({ error: { code: "not_found", message: "the snapshot to restore (snap-x) was deleted" } }, { status: 410 });
    }) as unknown as typeof fetch;
    await expect(downloadSnapshot({ ...access, restore: true }, gone, { pollMs: 1, waitMs: 60_000 })).rejects.toThrow(/^the snapshot to restore \(snap-x\) was deleted$/);
    expect(asked).toEqual([410]);
    // Other refusals keep the broker's message too, not its JSON.
    const refused = (async () => Response.json({ error: { code: "conflict", message: "snapshot snap-y is in the s3 store" } }, { status: 409 })) as unknown as typeof fetch;
    await expect(downloadSnapshot(access, refused)).rejects.toThrow("downloading the snapshot failed: 409 snapshot snap-y is in the s3 store");
  });

  it("without one to expect, takes no snapshot as none, at once", async () => {
    const none = answers(204);
    expect(await downloadSnapshot(access, none.fetchImpl)).toBeUndefined();
    expect(none.asked).toEqual([204]);
    await expect(downloadSnapshot(access, answers(401).fetchImpl)).rejects.toThrow("downloading the snapshot failed: 401");
  });
});

describe("tar", () => {
  it("writes archives the bundle's extractor reads, long names included", () => {
    const long = `${"deep/".repeat(30)}file.txt`;
    const archive = writeTar([
      { name: "a", type: "dir", mode: 0o755, mtime: 0 },
      { name: "a/b.txt", type: "file", mode: 0o644, mtime: 0, body: Buffer.from("hello") },
      { name: long, type: "file", mode: 0o755, mtime: 0, body: Buffer.alloc(1000, 7) },
    ]);
    const dest = temp("tar");
    unpackForInspection(archive, dest);
    expect(readFileSync(join(dest, "a/b.txt"), "utf8")).toBe("hello");
    expect(readFileSync(join(dest, long))).toEqual(Buffer.alloc(1000, 7));
  });
});

describe("take and apply", () => {
  it("restores agent state and uncommitted work, local commits included, onto a fresh clone", async () => {
    const remote = temp("remote");
    git(remote, "init", "-q", "--bare");
    const seed = temp("seed");
    git(seed, "init", "-q");
    writeFileSync(join(seed, "kept.txt"), "kept\n");
    writeFileSync(join(seed, "gone.txt"), "gone\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-q", "origin", "main");

    // The environment: a clone with a local commit, edits, a new file and a deletion, plus a thread database.
    const home = temp("home");
    const work = join(home, "work");
    git(home, "clone", "-q", remote, work);
    writeFileSync(join(work, "local.txt"), "committed locally\n");
    git(work, "add", "local.txt");
    git(work, "commit", "-q", "-m", "local only");
    const localHead = git(work, "rev-parse", "HEAD");
    writeFileSync(join(work, "kept.txt"), "kept, edited\n");
    writeFileSync(join(work, "new.txt"), "untracked\n");
    rmSync(join(work, "gone.txt"));
    mkdirSync(join(home, ".t3", "db"), { recursive: true });
    writeFileSync(join(home, ".t3", "db", "threads.sqlite"), "threads");
    writeFileSync(join(home, "secret.txt"), "not declared");

    const { archive, manifest } = await takeSnapshot({
      envId: "env-1",
      home,
      paths: ["~/.t3", "~/.claude", "~/.cache/dropped"],
      maxSize: "10mb",
      git: { dir: work, env },
      scratch: join(home, ".local", "state", "hangar", "scratch"),
    });
    expect(manifest).toMatchObject({ envId: "env-1", git: { branch: "main", head: localHead, wip: true } });
    expect(manifest.paths).toEqual([
      { path: "~/.t3", present: true },
      { path: "~/.claude", present: false },
      { path: "~/.cache/dropped", present: false },
    ]);
    // The user's own index and refs are untouched by taking it.
    const porcelain = (dir: string) => execFileSync("git", ["status", "--porcelain"], { cwd: dir, env, encoding: "utf8" }).split("\n").filter(Boolean).sort();
    expect(porcelain(work)).toEqual([" D gone.txt", " M kept.txt", "?? new.txt"]);
    expect(git(work, "for-each-ref", "refs/hangar")).toBe("");

    // A new environment: a fresh home and a fresh clone at main (without the local commit).
    const fresh = temp("fresh");
    const clone = join(fresh, "work");
    git(fresh, "clone", "-q", remote, clone);
    const lines: string[] = [];
    const restored = await applySnapshot(archive, { home: fresh, paths: ["~/.t3"], git: { dir: clone, env }, scratch: join(fresh, ".scratch"), log: (l) => lines.push(l) });
    expect(restored).toEqual({ paths: ["~/.t3"], wip: true });
    expect(readFileSync(join(fresh, ".t3", "db", "threads.sqlite"), "utf8")).toBe("threads");
    expect(existsSync(join(fresh, "secret.txt"))).toBe(false);
    expect(git(clone, "rev-parse", "HEAD")).toBe(localHead);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(readFileSync(join(clone, "kept.txt"), "utf8")).toBe("kept, edited\n");
    expect(readFileSync(join(clone, "new.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(clone, "gone.txt"))).toBe(false);
    // Changes come back uncommitted and unstaged, as they were.
    expect(porcelain(clone)).toEqual([" D gone.txt", " M kept.txt", "?? new.txt"]);
    expect(git(clone, "for-each-ref", "refs/hangar")).toBe("");
  });

  it.skipIf(process.getuid?.() !== 0)("as root, takes uncommitted work with git run as the environment's user", async () => {
    // As in an environment: the agent is root, the home and the repository are the user's, git runs as the user.
    const user = { uid: 65534, gid: 65534 };
    const home = temp("owned");
    execFileSync("chmod", ["755", home]);
    const work = join(home, "work");
    mkdirSync(work);
    git(work, "init", "-q");
    writeFileSync(join(work, "a.txt"), "a\n");
    git(work, "add", "a.txt");
    git(work, "commit", "-q", "-m", "a");
    writeFileSync(join(work, "wip.txt"), "not committed\n");
    mkdirSync(join(home, ".local", "state", "hangar"), { recursive: true });
    execFileSync("chown", ["-R", `${user.uid}:${user.gid}`, work, join(home, ".local")]);
    const { manifest } = await takeSnapshot({
      envId: "env-owned",
      home,
      paths: [],
      maxSize: "10mb",
      git: { dir: work, env, ...user },
      scratch: join(home, ".local", "state", "hangar", "snapshots"),
      owner: user,
    });
    expect(manifest.git).toMatchObject({ wip: true });
  });

  it("skips paths no longer declared, and refuses snapshots over maxSize", async () => {
    const home = temp("limits");
    mkdirSync(join(home, ".t3"));
    writeFileSync(join(home, ".t3", "big"), Buffer.alloc(2_000_000));
    await expect(takeSnapshot({ envId: "e", home, paths: ["~/.t3"], maxSize: "1mb", scratch: join(home, ".s") })).rejects.toMatchObject({ code: "quota_exceeded" });
    const { archive } = await takeSnapshot({ envId: "e", home, paths: ["~/.t3"], maxSize: "10mb", scratch: join(home, ".s") });
    const lines: string[] = [];
    const other = temp("other");
    expect(await applySnapshot(archive, { home: other, paths: [], scratch: join(other, ".s"), log: (l) => lines.push(l) })).toEqual({ paths: [], wip: false });
    expect(lines).toEqual(["snapshot path ~/.t3 is no longer declared; skipped"]);
  });
});
