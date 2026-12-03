import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type ProviderKindView, type Snapshot } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../../../broker/src/server.ts";
import { api, sandboxKind, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../../../broker/src/testkit.ts";
import type { ProviderKindDefinition } from "../../../broker/src/broker/provider-kinds.ts";
import { cli } from "../test-helpers.ts";

/**
 * Review 6a: hangar bucket update (B1), snapshot delete --forget (B1), storage following its pages (S5), and
 * provider add's switches, @files and --setup --json (S9, nits), against a real broker and an S3 server on loopback.
 */

const KEY = "open-sesame-0123456789";
let t: RunningBroker;
let s3: Server;
let endpoint = "";
/** The access key id the S3 server accepts; any other is refused, as a bucket refuses revoked keys. */
let acceptedKey = "AKIAFIRSTKEY00000001";
const objects = new Map<string, Buffer>();
const tokens = new Map<string, string>();
const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });

/** A kind with a switch whose default is on (S9). */
const seen: Record<string, unknown>[] = [];
const flagsKind: ProviderKindDefinition = {
  ...sandboxKind(),
  view: {
    kind: "flags",
    label: "Flags",
    description: "A kind with a switch.",
    fields: [
      { key: "auth.keys", label: "Keys", type: "list", required: true },
      { key: "region", label: "Region", type: "text", required: true },
      { key: "verify", label: "Verify TLS", type: "boolean", default: true },
    ],
    setup: { title: "Prepare", steps: [{ text: "Open {{region}}.", code: "flags open {{region}}" }], defaults: { region: "r0" } },
    permissions: [],
  },
  define(input, auth) {
    seen.push(input);
    return { settings: input, auth: auth ?? {} };
  },
  async test() {
    return { ok: true, testedAt: new Date().toISOString(), checks: [{ name: "reach", ok: true, message: "ok" }] };
  },
};

beforeAll(async () => {
  s3 = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const key = decodeURIComponent(new URL(req.url ?? "/", "http://s3").pathname);
      if (!String(req.headers.authorization).includes(`Credential=${acceptedKey}/`)) return void res.writeHead(403, { "content-type": "application/xml" }).end("<Error><Code>InvalidAccessKeyId</Code></Error>");
      if (req.method === "PUT") return void (objects.set(key, Buffer.concat(chunks)), res.writeHead(200).end());
      if (req.method === "GET") return void (objects.has(key) ? res.writeHead(200).end(objects.get(key)) : res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>"));
      if (req.method === "DELETE") return void (objects.delete(key), res.writeHead(204).end());
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => s3.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
  const dir = tempDir();
  t = await startBroker(testConfig(dir, { userProviders: { enabled: true }, snapshots: { store: { kind: "filesystem" }, stores: { allowPrivate: ["127.0.0.1/32"] } } }), {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } }),
    templates: testTemplates(),
    reaper: false,
    providerKinds: [sandboxKind({ key: KEY, onCreate: (envId, token) => void (token && tokens.set(envId, token)) }), flagsKind],
  });
});
afterAll(async () => {
  await t.close();
  s3.close();
});

describe("hangar bucket update, and snapshots its bucket could not delete", () => {
  it("rotates a bucket's keys after it is tested, then deletes or forgets what was kept", async () => {
    const alice = api(t.url, TOKENS.alice);
    expect((await alice("POST", "/v1/providers", { name: "lab", kind: "sandbox", region: "lab-1", auth: { accessKey: KEY } })).status).toBe(201);
    const store = await alice("POST", "/v1/stores", { name: "mine", endpoint, region: "eu-test-1", bucket: "snaps", forcePathStyle: true, accessKeyId: acceptedKey, secretAccessKey: "first-secret" });
    expect([store.status, store.body.error]).toEqual([201, undefined]);
    const env = (await alice<Environment>("POST", "/v1/environments", { template: "default", name: "kept", provider: "lab" })).body.envId;
    for (let i = 0; i < 200 && !tokens.has(env); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const put = async () => {
      const response = await fetch(`${t.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${tokens.get(env)}` }, body: "state" });
      expect(response.status).toBe(201);
      return ((await response.json()) as Snapshot).id;
    };
    const [first, second] = [await put(), await put()];

    // The keys are revoked at the bucket: a delete keeps the snapshot, saying so.
    acceptedKey = "AKIASECONDKEY0000002";
    const refused = await cli(["snapshot", "delete", "kept", first, "-y"], as(TOKENS.alice));
    expect([refused.code, refused.err]).toEqual([4, expect.stringContaining(`hangar snapshot delete kept ${first} --forget`)]);
    const listed = await cli(["snapshot", "list", "kept"], as(TOKENS.alice));
    expect(listed.out).toContain("light (store unreachable)");
    expect(listed.out).toContain(`hangar snapshot delete kept ${first} --forget`);
    const storage = await cli(["storage"], as(TOKENS.alice));
    expect(storage.out).toMatch(/kept\s+\w+\s+2 \(1 unreachable\)/);
    expect(storage.out).toContain("next: hangar bucket update <bucket> with keys that work");

    // Updating it: nothing to change, a secret on the command line, and keys that do not work are each refused.
    expect(await cli(["bucket", "update", "mine"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("nothing to change") });
    expect(await cli(["bucket", "update", "mine", "--access-key-id", "AKIAX", "--secret-access-key", "plain"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("reads the key from a file") });
    expect(await cli(["bucket", "update", "mine", "--access-key-id", "AKIAX"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("the secret access key too") });
    const dir = tempDir();
    writeFileSync(join(dir, "secret.txt"), "second-secret\n");
    const wrong = await cli(["bucket", "update", "mine", "--access-key-id", "AKIAWRONGKEY00000003", "--secret-access-key", "@secret.txt"], { ...as(TOKENS.alice), cwd: dir });
    expect([wrong.code, wrong.err]).toEqual([1, expect.stringContaining("the bucket did not work, so nothing changed")]);
    const updated = await cli(["bucket", "update", "mine", "--access-key-id", acceptedKey, "--secret-access-key", "@secret.txt", "--json"], { ...as(TOKENS.alice), cwd: dir });
    expect(updated.code).toBe(0);
    expect(JSON.parse(updated.out)).toMatchObject({ name: "mine", bucket: "snaps" });
    expect(updated.out).not.toContain("second-secret");

    // Now it deletes; and one forgotten leaves its archive where it is.
    expect((await cli(["snapshot", "delete", "kept", first, "-y"], as(TOKENS.alice))).code).toBe(0);
    // Only one whose bucket failed it can be forgotten: this one's has not.
    expect(await cli(["snapshot", "delete", "kept", second, "--forget", "-y"], as(TOKENS.alice))).toMatchObject({ code: 1, err: expect.stringContaining("has not failed to delete it") });
    acceptedKey = "AKIATHIRDKEY00000004";
    expect((await cli(["snapshot", "delete", "kept", second, "-y"], as(TOKENS.alice))).code).toBe(4);
    const objectsBefore = objects.size;
    const forgot = await cli(["snapshot", "delete", "kept", second, "--forget", "-y"], as(TOKENS.alice));
    expect(forgot.code).toBe(0);
    expect(forgot.out).toMatch(new RegExp(`^forgot snapshot ${second}; its archive may remain in Bucket mine, at .*\\.tar\\.gz of kept\\n`));
    expect(objects.size).toBe(objectsBefore);
    expect((await cli(["snapshot", "list", "kept", "--json"], as(TOKENS.alice))).out).not.toContain(second);
    // Without a terminal, forgetting asks for --yes like a delete (the keys that work again, to save one).
    acceptedKey = "AKIASECONDKEY0000002";
    const third = await put();
    expect(await cli(["snapshot", "delete", "kept", third, "--forget"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining(`hangar snapshot delete kept ${third} --forget asks you to confirm`) });
  });
});

describe("hangar storage, a page at a time", () => {
  it("follows nextCursor until the last page", async () => {
    const pages: string[] = [];
    const fake = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      pages.push(url.searchParams.get("cursor") ?? "");
      const item = (name: string) => ({ envId: `env-${name}`, name, owner: "alice", state: "running", snapshots: 1, diskSnapshots: 0, bytes: 10, stores: ["Hosted"] });
      const page = url.searchParams.get("cursor") === "p2" ? { items: [item("third")] } : url.searchParams.get("cursor") === "p1" ? { items: [item("second")], nextCursor: "p2" } : { items: [item("first")], nextCursor: "p1" };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...page, totalBytes: 30, quotas: [], defaultStore: "Hosted" }));
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
      const listed = await cli(["storage", "--json"], { env: { HANGAR_URL: url, HANGAR_TOKEN: TOKENS.alice } });
      expect(listed.err).toBe("");
      expect(listed.code).toBe(0);
      expect(JSON.parse(listed.out).items.map((i: { name: string }) => i.name)).toEqual(["first", "second", "third"]);
      expect(pages).toEqual(["", "p1", "p2"]);
    } finally {
      fake.close();
    }
  });
});

describe("hangar provider add, switches and files", () => {
  it("reads a switch typed as text, takes its default when unset or left empty at the prompt", async () => {
    const add = (name: string, ...rest: string[]) => cli(["provider", "add", "flags", name, "-y", "--set", "region=r1", "--set", "auth.keys=k1,k2", ...rest], as(TOKENS.bob));
    expect((await add("f1", "--set", "verify=false")).code).toBe(0);
    expect(seen.at(-1)).toMatchObject({ verify: false });
    expect((await add("f2", "--set", "verify=yes")).code).toBe(0);
    expect(seen.at(-1)).toMatchObject({ verify: true });
    expect((await add("f3")).code).toBe(0);
    expect(seen.at(-1)).toMatchObject({ verify: true });
    // At a terminal: an empty answer is the default (on), shown as the capital letter.
    const asked = await cli(["provider", "add", "flags", "f4", "--set", "region=r1"], { ...as(TOKENS.bob), answers: ["k1", ""] });
    expect(asked.code).toBe(0);
    expect(asked.err).toContain("Verify TLS (Y/n): \n");
    expect(seen.at(-1)).toMatchObject({ verify: true });
  });

  it("refuses an @file it cannot read as a usage error, and prints the kind as JSON with --setup --json", async () => {
    const dir = tempDir();
    const missing = await cli(["provider", "add", "flags", "f6", "-y", "--set", "region=r1", "--set", "auth.keys=@nope.txt"], { ...as(TOKENS.bob), cwd: dir });
    expect([missing.code, missing.err]).toEqual([2, expect.stringContaining("cannot read nope.txt: no such file")]);
    expect((await cli(["provider", "add", "flags", "f7", "--from-file", "gone.yaml"], { ...as(TOKENS.bob), cwd: dir })).code).toBe(2);
    const setup = await cli(["provider", "add", "flags", "--setup", "--json", "--set", "region=r9"], as(TOKENS.bob));
    expect(setup.code).toBe(0);
    const kind = JSON.parse(setup.out) as ProviderKindView;
    expect(kind.kind).toBe("flags");
    expect(kind.setup!.steps[0]).toEqual({ text: "Open r9.", code: "flags open r9" });
  });
});

