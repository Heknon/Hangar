import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../../../broker/src/server.ts";
import { api, sandboxKind, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";

/** hangar provider add (a kind the CLI does not know, from the broker's data), hangar storage and list --sort storage, against a real broker. */

const KEY = "open-sesame-0123456789";
let t: RunningBroker;
const tokens = new Map<string, string>();
const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });

beforeAll(async () => {
  const dir = tempDir();
  t = await startBroker(testConfig(dir, { userProviders: { enabled: true } }), {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } }),
    templates: testTemplates(),
    reaper: false,
    providerKinds: [sandboxKind({ key: KEY, onCreate: (envId, token) => void (token && tokens.set(envId, token)) })],
  });
});
afterAll(() => t.close());

async function upload(envId: string, bytes: number): Promise<void> {
  for (let i = 0; i < 200 && !tokens.has(envId); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const response = await fetch(`${t.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${tokens.get(envId)}` }, body: "x".repeat(bytes) });
  expect(response.status).toBe(201);
}

describe("hangar provider add", () => {
  it("lists the kinds, shows a kind's fields and setup, and refuses what its fields refuse, before any call to save", async () => {
    const none = await cli(["provider", "add"], as(TOKENS.alice));
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/^KIND\s+WHAT\n(.*\n)*sandbox\s+Sandbox\n/);
    expect(none.err).toContain("error usage: name a kind: kubernetes, openshift, aws, hetzner, sandbox");
    expect((await cli(["provider", "add", "nomad"], as(TOKENS.alice))).err).toContain("this instance has no provider kind nomad; it offers kubernetes, openshift, aws, hetzner, sandbox");

    // Everything about the kind comes from the broker: its fields, its setup filled with the values given, its permissions.
    const setup = await cli(["provider", "add", "sandbox", "--setup", "--set", "region=lab-2"], as(TOKENS.alice));
    expect(setup.code).toBe(0);
    expect(setup.out).toContain("  auth.accessKey; Access key (required)\n  region; Region (required)\n  zones; Zones; comma-separated\n");
    expect(setup.out).toContain("Make a key:\n1. Make a key for lab-2.\n     sandbox keys create --region lab-2\n");
    expect(setup.out).toMatch(/PERMISSION\s+NEED\s+WHY\nenvironments\s+required\s+Each environment is one\./);

    expect(await cli(["provider", "add", "sandbox", "lab", "--set", "colour=red"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("sandbox has no field colour; its fields are auth.accessKey, region, zones") });
    const missing = await cli(["provider", "add", "sandbox", "lab", "-y", "--set", "region=lab-1"], as(TOKENS.alice));
    expect([missing.code, missing.err]).toEqual([2, expect.stringContaining("error usage: Access key is required: --set auth.accessKey=...")]);
    const pattern = await cli(["provider", "add", "sandbox", "lab", "-y", "--set", "region=Lab One", "--set", `auth.accessKey=${KEY}`], as(TOKENS.alice));
    expect([pattern.code, pattern.err]).toEqual([2, expect.stringContaining("error usage: region: A region like lab-1")]);
    expect((await cli(["provider", "list", "--json"], as(TOKENS.alice))).out).not.toContain('"lab"');
  });

  it("tests before it saves: a failed check saves nothing; then it adds one from flags, a file, or answers at the terminal", async () => {
    const refused = await cli(["provider", "add", "sandbox", "lab", "--set", "region=lab-1", "--set", "auth.accessKey=wrong"], as(TOKENS.alice));
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/^CHECK\s+RESULT\s+MESSAGE\ncredentials\s+FAILED\s+region lab-1 refused the access key\nlab was not saved: a check failed\n/);
    expect((await cli(["provider", "list", "--json"], as(TOKENS.alice))).out).not.toContain('"lab"');

    // @ reads a file, and a list is comma-separated.
    const dir = tempDir();
    writeFileSync(join(dir, "key.txt"), KEY);
    const added = await cli(["provider", "add", "sandbox", "lab", "--set", "region=lab-1", "--set", "auth.accessKey=@key.txt", "--set", "zones=a,b", "--description", "the lab"], { ...as(TOKENS.alice), cwd: dir });
    expect(added.code).toBe(0);
    expect(added.out).toMatch(/credentials\s+ok\s+signed in to lab-1\nprovider lab added \(Sandbox\)\nnext: hangar new <name> --provider lab\n$/);
    const saved = (await api(t.url, TOKENS.alice)<{ items: Record<string, unknown>[] }>("GET", "/v1/providers")).body.items.find((p) => p.name === "lab");
    expect(saved).toMatchObject({ kind: "sandbox", region: "lab-1", zones: ["a", "b"], description: "the lab" });
    expect(JSON.stringify(saved)).not.toContain(KEY);
    // The broker's own refusals come through as they are.
    const again = await cli(["provider", "add", "sandbox", "lab", "--set", "region=lab-1", "--set", `auth.accessKey=${KEY}`], as(TOKENS.alice));
    expect([again.code, again.err]).toEqual([1, expect.stringMatching(/^error conflict: .*lab/)]);

    // A YAML file, credentials under auth as in the API, with --json.
    writeFileSync(join(dir, "lab.yaml"), `name: yaml-lab\nregion: lab-3\nauth:\n  accessKey: ${KEY}\n`);
    const fromFile = await cli(["provider", "add", "sandbox", "--from-file", "lab.yaml", "--json"], { ...as(TOKENS.bob), cwd: dir });
    expect(fromFile.code).toBe(0);
    expect(JSON.parse(fromFile.out)).toMatchObject({ name: "yaml-lab", kind: "sandbox", region: "lab-3", scope: "user" });

    // At a terminal it asks for the name and each field it still needs, offering the setup's default.
    const asked = await cli(["provider", "add", "sandbox", "--set", `auth.accessKey=${KEY}`], { ...as(TOKENS.root), answers: ["carols-lab", ""] });
    expect(asked.code).toBe(0);
    expect(asked.err).toContain("Name for this provider: carols-lab\nRegion [lab-1]: \n");
    expect(asked.out).toContain("provider carols-lab added (Sandbox)");
  });
});

describe("hangar storage", () => {
  it("prints what each environment's snapshots take, largest first or as asked, and list sorts by it", async () => {
    const created = async (name: string) => (await api(t.url, TOKENS.alice)<Environment>("POST", "/v1/environments", { template: "default", name, provider: "lab" })).body.envId;
    const [small, big, none] = [await created("small"), await created("big"), await created("bare")];
    await upload(big, 3000);
    await upload(big, 2500);
    await upload(small, 10);
    void none;

    const listed = await cli(["storage"], as(TOKENS.alice));
    expect(listed.code).toBe(0);
    expect(listed.out).toMatch(/^ENVIRONMENT\s+STATE\s+SNAPSHOTS\s+SIZE\s+STORE\s+LAST SNAPSHOT\nbig\s+\w+\s+2\s+5\.5 KB\s+This Hangar's store\s+\d{4}-\d\d-\d\d\nsmall\s+\w+\s+1\s+10 B\s+This Hangar's store\s+\d{4}-\d\d-\d\d\nbare\s+\w+\s+0\s+0 B\s+-\s+-\n\n5\.5 KB in all; new snapshots go to This Hangar's store\n$/);
    expect((await cli(["storage", "--sort", "name"], as(TOKENS.alice))).out).toMatch(/\nbare\s.*\nbig\s.*\nsmall\s/);
    expect(await cli(["storage", "--sort", "colour"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("--sort is one of size, name, snapshots, last") });
    const usage = JSON.parse((await cli(["storage", "--json"], as(TOKENS.alice))).out);
    expect(usage.items.map((i: { name: string; bytes: number }) => [i.name, i.bytes])).toEqual([["big", 5500], ["small", 10], ["bare", 0]]);
    // Bob sees only his own.
    expect((await cli(["storage", "--json"], as(TOKENS.bob))).out).not.toContain('"big"');

    const sorted = await cli(["list", "--sort", "storage"], as(TOKENS.alice));
    expect(sorted.out).toMatch(/^NAME.*SNAPSHOTS\nbig\s.*5\.5 KB\nsmall\s.*10 B\nbare\s.*0 B\n$/);
    expect(await cli(["list", "--sort", "size"], as(TOKENS.alice))).toMatchObject({ code: 2 });
  });
});
