import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

/**
 * docs/getting-started.md as a reader runs it: `hangar server start --local` on Docker, then every `hangar` command
 * from "Create your first environment" to "Delete it", in order, as the page prints them. Two changes only: the
 * repository is a local one served by `git daemon` (a test does not reach GitHub), and the interactive commands
 * (`hangar shell`, `hangar port forward`) are left out.
 *
 * Needs Docker and a built bundle: the checkout's (`bun run build:local`), or HANGAR_SMOKE_BUNDLE=<dir of
 * bin/hangar>. Skips without either.
 */

const ROOT = resolve(import.meta.dirname, "..");
const PAGE = readFileSync(join(ROOT, "docs/getting-started.md"), "utf8");
const BUNDLE = [process.env.HANGAR_SMOKE_BUNDLE, join(ROOT, "packages/bundle/dist/opt/hangar")].find((dir) => dir && existsSync(join(dir, "bin/hangar")));
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const bridge = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";
const PREFIX = `hangar-test-gs-${process.pid}`;
const DOCS_REPO = /https:\/\/github\.com\/\S+/;

/** The `hangar` commands of the page's sh blocks between two headings, in order. */
function pageCommands(page: string, from: string, to: string): string[] {
  const section = page.slice(page.indexOf(`## ${from}`), page.indexOf(`## ${to}`));
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((block) => block[1]!.split("\n").filter((line) => line.startsWith("hangar ")));
}

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

let dir = "";
let server: ChildProcess | undefined;
let gitDaemon: ChildProcess | undefined;

function hangar(args: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HANGAR_CONFIG: join(dir, "cli.json") },
    timeout: 5 * 60_000,
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/** `a b -- sh -c 'x y'` into argv, single quotes kept together. */
const argv = (line: string) => [...line.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!);

const ok = (args: string[]) => {
  const r = hangar(args);
  expect(r.code, `hangar ${args.join(" ")}\n${r.out}`).toBe(0);
  return r.out;
};

describe.skipIf(!dockerOk || !BUNDLE || !bridge)("getting started, as the page says", () => {
  let repoUrl = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hangar-gs-"));
    // A repository like the page's, with four commits.
    const git = (cwd: string, ...args: string[]) => expect(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" }).status).toBe(0);
    mkdirSync(join(dir, "src"));
    git(join(dir, "src"), "init", "-q", "-b", "main");
    for (const n of [1, 2, 3, 4]) {
      writeFileSync(join(dir, "src/README.md"), `commit ${n}\n`);
      git(join(dir, "src"), "add", ".");
      git(join(dir, "src"), "commit", "-qm", `commit ${n}`);
    }
    git(dir, "clone", "-q", "--bare", "src", "Hangar.git");
    const gitPort = await freePort();
    // On Docker's bridge, where environments reach the host; git's own protocol, unauthenticated, read-only.
    gitDaemon = spawn("git", ["daemon", "--reuseaddr", "--export-all", `--base-path=${dir}`, `--listen=${bridge}`, `--port=${gitPort}`, dir], { stdio: "ignore" });
    for (let i = 0; i < 50 && spawnSync("git", ["ls-remote", `git://${bridge}:${gitPort}/Hangar.git`], { stdio: "ignore" }).status !== 0; i++) await Bun.sleep(100);
    repoUrl = `git://${bridge}:${gitPort}/Hangar.git`;

    const port = await freePort();
    server = spawn(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), "server", "start", "--local", "--data", join(dir, "data"), "--port", String(port), "--bundle", BUNDLE!], {
      cwd: ROOT,
      stdio: "ignore",
      env: { ...process.env, HANGAR_CONFIG: join(dir, "cli.json"), HANGAR_DOCKER_NAME_PREFIX: PREFIX },
    });
    for (let i = 0; i < 300 && !(await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)); i++) await Bun.sleep(100);
    // The server signs the CLI in once it is listening.
    for (let i = 0; i < 100 && !existsSync(join(dir, "cli.json")); i++) await Bun.sleep(100);
  }, 120_000);

  afterAll(() => {
    if (dir && server) for (const name of ["my-app", "my-app-try"]) hangar(["delete", name, "--yes"]);
    server?.kill("SIGTERM");
    gitDaemon?.kill("SIGTERM");
    const leftovers = spawnSync("docker", ["ps", "-aq", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (leftovers) spawnSync("docker", ["rm", "-fv", ...leftovers.split("\n")]);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (volumes) spawnSync("docker", ["volume", "rm", "-f", ...volumes.split("\n")]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("runs every command from creating the first environment to deleting the fork, then brings the fork back", () => {
    const commands = pageCommands(PAGE, "Create your first environment", "Add a provider of your own");
    expect(commands).toEqual([
      expect.stringMatching(/^hangar new my-app --repo /),
      "hangar run my-app -- git log --oneline -3",
      "hangar shell my-app",
      "hangar port preview my-app 3000",
      "hangar port forward my-app 3000",
      "hangar pause my-app",
      "hangar resume my-app",
      "hangar fork my-app my-app-try",
      "hangar delete my-app-try",
      "hangar list --all",
      "hangar resume my-app-try",
    ]);
    for (const line of commands) {
      const args = argv(line.replace(DOCS_REPO, repoUrl)).slice(1);
      if (args[0] === "shell" || args.join(" ").startsWith("port forward")) continue;
      // No terminal to type the name in: the page says to add --yes.
      if (args[0] === "delete") args.push("--yes");
      const out = ok(args);
      if (args[0] === "run") expect(out).toContain("commit 4");
      if (args[0] === "fork") {
        // The fork has the repository's uncommitted work.
        expect(ok(["run", "my-app-try", "--", "cat", "wip.txt"])).toContain("not committed");
      }
      if (args[0] === "new") ok(["run", "my-app", "--", "sh", "-c", "echo not committed > wip.txt"]);
      if (line === "hangar list --all") expect(out).toMatch(/Deleted[\s\S]*my-app-try/);
    }
    expect(ok(["run", "my-app-try", "--", "cat", "wip.txt"])).toContain("not committed");
  }, 15 * 60_000);
});
