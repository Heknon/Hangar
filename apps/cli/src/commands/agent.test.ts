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
    // Its environments say so.
    const shown = await cli(["status", "via-cli-agent"], as(TOKENS.alice));
    expect(shown.out).toMatch(/\nagent +cli-test, offline \(last seen \d+s ago\): calls to it fail until it polls again; start it with islet agent start\n/);
    expect((await cli(["list"], as(TOKENS.alice))).out).toMatch(/via-cli-agent +\S+ +mem \(agent offline\)/);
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
