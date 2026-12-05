import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentView, Environment } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { api, testBroker, TOKENS } from "../../../broker/src/testkit.ts";
import { cli, tempDir } from "../test-helpers.ts";

/** islet agent enroll, start, status, list, rotate and revoke: a real agent process against a real broker. */

let t: Awaited<ReturnType<typeof testBroker>>;
const as = (token: string) => ({ env: { ISLET_URL: t.url, ISLET_TOKEN: token } });
const BIN = join(import.meta.dir, "..", "bin.ts");
const children: ChildProcess[] = [];

beforeAll(async () => {
  t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { agents: { pollWaitSeconds: 2, pollIntervalMs: 50 } } });
});
afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await t.close();
});

async function until<T>(what: string, check: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe("islet agent", () => {
  it("enrolls an agent, runs it with a provider, rotates its credential and revokes it", async () => {
    const enrolled = await cli(["agent", "enroll", "--json"], as(TOKENS.alice));
    expect(enrolled.code, enrolled.err).toBe(0);
    const { token, command } = JSON.parse(enrolled.out) as { token: string; command: string };
    expect(command).toBe(`islet agent start --control-plane ${t.broker.config.publicUrl} --enroll ${token}`);
    const human = await cli(["agent", "enroll"], as(TOKENS.alice));
    expect(human.out).toMatch(/^Run this where your provider credentials are \(it works once, until \S+\):\n\n {2}islet agent start --control-plane \S+ --enroll isle_\S+\n/);

    const dir = tempDir();
    const stateDir = join(dir, "state");
    writeFileSync(
      join(dir, "agent.yaml"),
      `providers:\n  mem:\n    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(BIN)}, provider, serve, memory]\n    env: { ISLET_MEMORY_STATE: ${JSON.stringify(join(dir, "memory.json"))} }\npolicy:\n  deny: [snapshotDelete]\n`,
    );
    let output = "";
    const child = spawn(process.execPath, [BIN, "agent", "start", "--control-plane", t.url, "--enroll", token, "--config", join(dir, "agent.yaml"), "--state-dir", stateDir, "--name", "cli-test"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ISLET_LOG_LEVEL: "warn" } });
    children.push(child);
    child.stdout!.on("data", (data) => (output += data));
    child.stderr!.on("data", (data) => (output += data));
    const exited = new Promise<number | null>((done) => child.on("exit", done));

    const agent = await until("the agent to register", async () => {
      const { items } = JSON.parse((await cli(["agent", "list", "--json"], as(TOKENS.alice))).out) as { items: AgentView[] };
      return items.find((each) => each.name === "cli-test" && each.online && each.providers.length);
    });
    expect(agent.providers).toEqual([{ name: "mem", kind: "memory", regions: [] }]);
    expect(statSync(join(stateDir, "credential.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(stateDir, "credential.json"), "utf8")).toContain("isla_");
    const listed = await cli(["agent", "list"], as(TOKENS.alice));
    expect(listed.out).toMatch(new RegExp(`^ID\\s+NAME\\s+STATE\\s+LAST SEEN\\s+VERSION\\s+PROVIDERS\\s+GATEWAY\\s+QUEUED\\n${agent.id}\\s+cli-test\\s+online\\s+\\d+s ago\\s+\\S+\\s+mem \\(memory\\)\\s+-\\s+0\\n$`));

    const alice = api(t.url, TOKENS.alice);
    expect((await alice<Environment>("POST", "/v1/environments", { name: "via-cli-agent", provider: "mem" })).status).toBe(202);
    await until("the environment to be ready", async () => ((await alice<Environment>("GET", "/v1/environments/via-cli-agent")).body.state === "ready" ? true : undefined));

    const status = await cli(["agent", "status", "--json", "--state-dir", stateDir]);
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ agentId: agent.id, name: "cli-test", owner: "alice", running: true, status: { providers: ["mem"] } });
    const human2 = await cli(["agent", "status", "--state-dir", stateDir]);
    expect(human2.out).toMatch(/^agent +\S+ \(cli-test\)\nowner +alice\n/);
    expect(human2.out).toMatch(/\ncalls +\d+ running, \d+ done, 0 failed, 0 refused\n/);

    // Rotated while it runs: the agent takes the new credential from its state directory and keeps going.
    const before = readFileSync(join(stateDir, "credential.json"), "utf8");
    const rotated = await cli(["agent", "rotate", "--state-dir", stateDir]);
    expect(rotated.code, rotated.err).toBe(0);
    expect(readFileSync(join(stateDir, "credential.json"), "utf8")).not.toBe(before);
    expect((await alice<Environment>("POST", "/v1/environments", { name: "after-rotate", provider: "mem" })).status).toBe(202);
    await until("an environment after the rotation", async () => ((await alice<Environment>("GET", "/v1/environments/after-rotate")).body.state === "ready" ? true : undefined));

    // The audit log has what it ran, without what was asked.
    const audit = readFileSync(join(stateDir, "audit.jsonl"), "utf8");
    expect(audit).toContain('"verb":"create","outcome":"ok"');
    expect(audit).not.toContain("via-cli-agent");

    const revoked = await cli(["agent", "revoke", agent.id, "-y"], as(TOKENS.alice));
    expect(revoked).toMatchObject({ code: 0, out: `revoked ${agent.id}\n` });
    expect(await exited).toBe(1);
    expect(output).toContain("the control plane refused this agent's credential");
    const after = await cli(["agent", "status", "--json", "--state-dir", stateDir]);
    expect(after.code).toBe(1);
    expect(JSON.parse(after.out)).toMatchObject({ running: false });
    expect(JSON.parse((await cli(["agent", "list", "--json"], as(TOKENS.alice))).out).items).toEqual([]);
    // Its environments say so, and how to enroll again.
    const shown = await cli(["status", "via-cli-agent"], as(TOKENS.alice));
    expect(shown.out).toMatch(new RegExp(`\\nagent +cli-test \\(${agent.id}\\), revoked: calls to it fail; enroll an agent again \\(islet agent enroll\\) and start it with provider mem in its agent\\.yaml\\n`));
    expect((await cli(["list"], as(TOKENS.alice))).out).toMatch(/via-cli-agent +\S+ +mem \(agent revoked\)/);

    // Started again as the docs say, with a new token and the same state directory: it enrolls again (e6).
    const again = JSON.parse((await cli(["agent", "enroll", "--json"], as(TOKENS.alice))).out) as { token: string };
    let output2 = "";
    const second = spawn(process.execPath, [BIN, "agent", "start", "--control-plane", t.url, "--enroll", again.token, "--config", join(dir, "agent.yaml"), "--state-dir", stateDir, "--name", "cli-test"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ISLET_LOG_LEVEL: "warn" } });
    children.push(second);
    second.stdout!.on("data", (data) => (output2 += data));
    second.stderr!.on("data", (data) => (output2 += data));
    const back = await until("the agent to enroll again", async () => {
      const { items } = JSON.parse((await cli(["agent", "list", "--json"], as(TOKENS.alice))).out) as { items: AgentView[] };
      return items.find((each) => each.online && each.providers.length);
    });
    expect(back.id).not.toBe(agent.id);
    expect(output2).toContain("was refused");
    expect(output2).toContain(`enrolled as agent ${back.id}`);
    expect((await cli(["status", "via-cli-agent"], as(TOKENS.alice))).out).toMatch(/\nagent +cli-test, online\n/);
    second.kill("SIGTERM");
    expect(await new Promise((done) => second.on("exit", done))).toBe(0);

    // A used token with a refused credential: an unauthorized error that says what to do, not an internal one.
    expect((await cli(["agent", "revoke", back.id, "-y"], as(TOKENS.alice))).code).toBe(0);
    const refused = await cli(["agent", "start", "--control-plane", t.url, "--enroll", again.token, "--config", join(dir, "agent.yaml"), "--state-dir", stateDir]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("error unauthorized:");
    expect(refused.err).toContain("make a new token with islet agent enroll");
    expect(refused.err).not.toContain("error internal");
  }, 90_000);

  it("finds the state directory agent.yaml names, for status and rotate as for start (S7)", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "var", "lib", "islet-agent");
    writeFileSync(join(dir, "agent.yaml"), `stateDir: ${JSON.stringify(stateDir)}\nproviders:\n  mem2:\n    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(BIN)}, provider, serve, memory]\n    env: { ISLET_MEMORY_STATE: ${JSON.stringify(join(dir, "memory.json"))} }\n`);
    const token = (JSON.parse((await cli(["agent", "enroll", "--json"], as(TOKENS.bob))).out) as { token: string }).token;
    const child = spawn(process.execPath, [BIN, "agent", "start", "--control-plane", t.url, "--enroll", token, "--config", join(dir, "agent.yaml")], { stdio: "ignore", env: { ...process.env, ISLET_LOG_LEVEL: "warn" } });
    children.push(child);
    await until("bob's agent to register", async () => (JSON.parse((await cli(["agent", "list", "--json"], as(TOKENS.bob))).out) as { items: AgentView[] }).items.find((each) => each.online) ?? undefined);
    const env = { env: { HOME: join(dir, "home"), XDG_STATE_HOME: join(dir, "elsewhere") } };
    const status = await cli(["agent", "status", "--config", join(dir, "agent.yaml"), "--json"], env);
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ running: true, status: { providers: ["mem2"] } });
    const viaEnv = await cli(["agent", "status", "--json"], { env: { ...env.env, ISLET_AGENT_CONFIG: join(dir, "agent.yaml") } });
    expect(viaEnv.code, viaEnv.err).toBe(0);
    const before = readFileSync(join(stateDir, "credential.json"), "utf8");
    expect((await cli(["agent", "rotate", "--config", join(dir, "agent.yaml")], env)).code).toBe(0);
    expect(readFileSync(join(stateDir, "credential.json"), "utf8")).not.toBe(before);
    child.kill("SIGTERM");
  }, 60_000);

  it("says what to do without an enrolled agent", async () => {
    const status = await cli(["agent", "status", "--state-dir", join(tempDir(), "none")]);
    expect(status).toMatchObject({ code: 1, out: "" });
    expect(status.err).toContain("no agent is enrolled here");
    const start = await cli(["agent", "start", "--state-dir", join(tempDir(), "none")]);
    expect(start.code).not.toBe(0);
    expect(start.err).toContain("enroll first");
  });
});
