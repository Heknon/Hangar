import { describe, expect, it } from "bun:test";
import { HangarError } from "@hangar/protocol";
import { fullTree } from "./commands/full.ts";
import { environmentTree } from "./commands/index.ts";
import { UsageError } from "./io.ts";
import { closest, exitCode, SECTIONS, WIDTH } from "./registry.ts";
import { cli } from "./test-helpers.ts";

const inside = { HANGAR_ENV_ID: "env-abc" };
const words = (path: readonly string[]) => path.join(" ");

describe("the command tree", () => {
  it("keeps section 2's shape: whole lower-case words, groups of a noun and a verb, one place per command", () => {
    const seen = new Set<string>();
    const nouns = new Set(fullTree.commands.filter((c) => c.path.length === 2).map((c) => c.path[0]));
    for (const command of fullTree.commands) {
      expect(command.path.length === 1 || command.path.length === 2, words(command.path)).toBe(true);
      for (const word of command.path) expect(word, words(command.path)).toMatch(/^[a-z]{2,}$/);
      // A group never acts without a verb, so no top-level command shares a group's noun.
      if (command.path.length === 1) expect(nouns.has(command.path[0]), words(command.path)).toBe(false);
      expect(seen.has(words(command.path)), `${words(command.path)} is registered twice`).toBe(false);
      seen.add(words(command.path));
      expect(SECTIONS).toContain(command.section);
      expect(command.summary, words(command.path)).toMatch(/^[a-zA-Z0-9.<-][^]*[^.]$/);
      expect(command.usage, words(command.path)).toMatch(new RegExp(`^usage: hangar ${words(command.path)}( |\\n)`));
      expect(command.usage.endsWith("\n"), words(command.path)).toBe(true);
    }
  });

  it("uses only -h, -f (follow) and -y (yes) as short flags", () => {
    for (const command of fullTree.commands) {
      for (const flag of command.usage.match(/(?<![\w-])-[a-zA-Z](?![\w-])/g) ?? []) expect(["-h", "-f", "-y"], `${words(command.path)}: ${flag}`).toContain(flag);
    }
  });

  it("reads clearly at 80 columns: help, every group's help and every command's", async () => {
    const texts: [string, string][] = [];
    for (const env of [{}, inside]) {
      for (const tree of [fullTree, environmentTree]) texts.push([`help (${tree.variant}${env === inside ? ", inside" : ""})`, (await cli(["help"], { env, tree })).out]);
    }
    for (const noun of new Set(fullTree.commands.filter((c) => c.path.length === 2).map((c) => c.path[0]!))) texts.push([`hangar ${noun}`, (await cli([noun, "--help"])).out]);
    for (const command of fullTree.commands) texts.push([words(command.path), command.usage]);
    for (const [name, text] of texts) {
      expect(text.length, name).toBeGreaterThan(0);
      for (const line of text.split("\n")) expect(line.length, `${name}: "${line}"`).toBeLessThanOrEqual(WIDTH);
      expect(text, name).not.toMatch(/—/);
    }
  });

  it("lists the sections in section 2's order, inside-only commands only inside, and nothing that is not built", async () => {
    const outside = (await cli(["help"])).out;
    const headings = outside.split("\n").filter((line) => SECTIONS.includes(line as never));
    expect(headings).toEqual(SECTIONS.filter((s) => headings.includes(s)));
    expect(headings).toEqual(["Environments", "Work inside", "Ports", "Snapshots", "Sharing", "Cost and storage", "Account", "Project", "Administration"]);
    expect(outside).not.toMatch(/Inside an environment|zone <verb>|environment boot/);
    for (const later of fullTree.commands.filter((c) => c.planned)) expect(outside).not.toMatch(new RegExp(`^  ${words(later.path)}\\b`, "m"));

    const there = (await cli(["help"], { env: inside, tree: environmentTree })).out;
    expect(there).toMatch(/\nInside an environment\n  zone <verb> +places to deploy into and test against: kinds,\n/);
    expect(there).toMatch(/^The environment build of hangar: no server, gateway, provider or airgap\.$/m);
    expect(there).not.toMatch(/Administration|server start/);
    expect(there).toContain("here it defaults to this environment");
  });

  it("suggests the command meant, and the new name for an old one", async () => {
    expect(await cli(["snapshto"])).toMatchObject({ code: 2, err: 'error usage: unknown command snapshto. Did you mean "hangar snapshot"?\n' });
    expect((await cli(["create"])).err).toBe('error usage: unknown command create. Did you mean "hangar new"?\n');
    expect((await cli(["connect"])).err).toBe('error usage: unknown command connect. Did you mean "hangar open"?\n');
    expect((await cli(["events"])).err).toBe('error usage: unknown command events. Did you mean "hangar status --watch"?\n');
    expect((await cli(["mirror"])).err).toBe('error usage: unknown command mirror. Did you mean "hangar airgap mirror"?\n');
    expect((await cli(["frobnicate"])).err).toBe("error usage: unknown command frobnicate; hangar help lists the commands\n");
    expect((await cli(["token", "lst"])).err).toBe('error usage: hangar token has no verb lst. Did you mean "hangar token list"?\nusage: hangar token <verb> [options]\nRun hangar token --help for more.\n');
    // Never a command that only says it is not built yet.
    expect((await cli(["mvoe"])).err).toBe("error usage: unknown command mvoe; hangar help lists the commands\n");
    expect((await cli(["fokr"])).err).toBe('error usage: unknown command fokr. Did you mean "hangar fork"?\n');
    // Inside-only commands are suggested inside.
    expect((await cli(["zoen"], { env: inside })).err).toBe('error usage: unknown command zoen. Did you mean "hangar zone"?\n');
    expect(closest("pasue", ["pause", "resume"])).toBe("pause");
    expect(closest("x", ["pause"])).toBeUndefined();
  });

  it("never lets a group act without its verb", async () => {
    const group = await cli(["snapshot"]);
    expect(group).toMatchObject({ code: 2, out: "" });
    expect(group.err).toBe(
      "usage: hangar snapshot <verb> [options]\n\nNamed snapshots of an environment.\n\n  save <env> <name>         save a named snapshot, kept until you delete it\n  list [<env>]              an environment's snapshots\n  restore <env> <snapshot>  put it back to one of its snapshots\n  delete <env> <snapshot>   delete one of its snapshots\n\nRun hangar snapshot <verb> --help for a verb's options.\n",
    );
    expect(await cli(["snapshot", "--help"])).toMatchObject({ code: 0, out: group.err });
    expect(await cli(["help", "snapshot"])).toMatchObject({ code: 0, out: group.err });
    expect((await cli(["help", "new"])).out).toMatch(/^usage: hangar new \[<name>\] \[options\]\n/);
  });

  it("says what is not built yet, and exits 1", async () => {
    expect(await cli(["move", "a", "--provider", "b"])).toMatchObject({ code: 1, err: "error: hangar move is not available yet (phase 4b: moving an environment to another provider)\n" });
    expect(await cli(["logs", "a"])).toMatchObject({ code: 1, err: "error: hangar logs is not available yet (phase 2b: bootstrap and runtime logs)\n" });
    expect((await cli(["network", "create", "--help"])).out).toBe("usage: hangar network create\n\nNot available yet (phase 4b: environment networks).\n");
  });

  it("leaves the server out of the environment build, and says so", async () => {
    expect(await cli(["server", "start"], { tree: environmentTree })).toMatchObject({ code: 2, err: "error usage: hangar server is not in the environment build of hangar; run it where Hangar is installed\n" });
    expect(environmentTree.commands.some((c) => ["server", "gateway", "provider", "airgap"].includes(c.path[0]!))).toBe(false);
    expect((await cli(["version"], { tree: environmentTree })).out).toBe("hangar 0.1.0 (environment build)\n");
    expect(await cli(["--version"])).toMatchObject({ code: 0, out: "hangar 0.1.0\n" });
  });

  it("maps errors to section 2's exit codes", async () => {
    expect(exitCode(new UsageError("x"))).toBe(2);
    expect(exitCode(new HangarError("not_found", "x"))).toBe(3);
    for (const code of ["unauthorized", "forbidden", "policy_denied", "quota_exceeded"] as const) expect(exitCode(new HangarError(code, "x"))).toBe(4);
    expect(exitCode(new HangarError("backend_unavailable", "x"))).toBe(5);
    expect(exitCode(new HangarError("conflict", "x"))).toBe(1);
    expect(exitCode(new Error("x"))).toBe(1);
    expect(await cli(["list", "--nope"])).toMatchObject({ code: 2, err: "error usage: unknown option --nope\nusage: hangar list [--all] [options]\nRun hangar list --help for more.\n" });
    expect(await cli(["--nope", "list"])).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: --nope goes after a command/) });
    expect(await cli([])).toMatchObject({ code: 0, out: expect.stringMatching(/^usage: hangar <command>/) });
    expect((await cli(["--help"])).code).toBe(0);
  });
});
