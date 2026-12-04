import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { bundledSheet } from "@hangar/pricing";
import { privateDir, writePrivateFile } from "@hangar/vm";
import { locationsFor, offeredRegions, parseConfig } from "./config.ts";
import { decodeDoc, encodeDoc, enrollNonce, enrollProof, envSshKey, LABEL_VALUE, opaque, proofMatches } from "./keys.ts";
import { configFromArgs, main } from "./main.ts";
import { sheetFrom } from "./pricing.ts";
import { HELPERS_MARK, natUserData, networkRules, userData } from "./scripts.ts";
import { sshFailure, sshRunners } from "./ssh-runner.ts";
import { HcloudError, isHcloudError, type HcloudPricing, type HcloudServerType } from "./api.ts";
import { hetznerProvider } from "./index.ts";

const KEY = "unit-key-0123456789abcdef";

describe("hetzner errors", () => {
  it("say what kind of failure it was from Hetzner's code alone", () => {
    expect(new HcloudError("resource_limit_exceeded", 403)).toMatchObject({ code: "quota_exceeded", retryable: false, hcloud: "resource_limit_exceeded" });
    expect(new HcloudError("unauthorized", 401)).toMatchObject({ code: "backend_unavailable", retryable: false, message: expect.stringContaining("refused the provider's API key") });
    expect(new HcloudError("token_readonly", 403)).toMatchObject({ code: "backend_unavailable", retryable: false, message: expect.stringContaining("read-only") });
    expect(new HcloudError("locked", 423)).toMatchObject({ code: "backend_unavailable", retryable: true, message: "Hetzner answered locked (HTTP 423)" });
    expect(new HcloudError("invalid_input", 400)).toMatchObject({ retryable: false });
    expect(new HcloudError("unknown", 502)).toMatchObject({ retryable: true });
    expect(isHcloudError(new HcloudError("locked", 423), "locked", "conflict")).toBe(true);
    expect(isHcloudError(new Error("locked"), "locked")).toBe(false);
  });
});

describe("hetzner keys and labels", () => {
  it("derives each request's SSH key the same way in every process, in OpenSSH's formats", () => {
    const a = envSshKey(KEY, "hangar", "env-1", "req-1");
    expect(envSshKey(KEY, "hangar", "env-1", "req-1")).toEqual(a);
    expect(envSshKey(KEY, "hangar", "env-1", "req-2").publicKey).not.toBe(a.publicKey);
    expect(envSshKey("another-key-0123456789", "hangar", "env-1", "req-1").publicKey).not.toBe(a.publicKey);
    expect(a.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* hangar-hangar$/);
    const dir = mkdtempSync(join(tmpdir(), "hz-unit-"));
    try {
      writeFileSync(join(dir, "id"), a.privateKey, { mode: 0o600 });
      const derived = spawnSync("ssh-keygen", ["-y", "-f", join(dir, "id")], { encoding: "utf8" });
      if (derived.status === 0) expect(derived.stdout.trim().split(" ").slice(0, 2)).toEqual(a.publicKey.split(" ").slice(0, 2));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks a host key's proof against its nonce, in constant time", () => {
    const nonce = enrollNonce(KEY, "hangar", "hangar-abc-1");
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    const blob = "AAAAC3NzaC1lZDI1NTE5AAAAIOv0w5L6Y6S1e4kN6WxkW9y8yHq1i0rCqjvC6kZ9mR3p";
    expect(proofMatches(nonce, blob, enrollProof(nonce, blob))).toBe(true);
    expect(proofMatches(nonce, `${blob.slice(0, -1)}q`, enrollProof(nonce, blob))).toBe(false);
    expect(proofMatches(enrollNonce(KEY, "hangar", "hangar-abc-2"), blob, enrollProof(nonce, blob))).toBe(false);
    expect(proofMatches(nonce, blob, "not hex")).toBe(false);
  });

  it("keeps a definition sealed in valid labels and reads it back only with the provider's key and prefix", () => {
    const doc = { envId: "env-1", owner: "alice@example.com", labels: { team: "a", "a long label": "x".repeat(300) }, runtimes: [{ name: "echo" }] };
    const labels = encodeDoc(doc, KEY, "hangar");
    for (const [key, value] of Object.entries(labels)) {
      expect(key).toMatch(/^hangar-doc-\d{2}$/);
      expect(value).toMatch(LABEL_VALUE);
      expect(value.length).toBeLessThanOrEqual(63);
    }
    expect(decodeDoc(labels, KEY, "hangar")).toEqual(doc);
    // Sealed: the labels alone do not inflate to the document, as a plain one would.
    const text = Object.keys(labels).sort().map((k) => labels[k]!.slice(1, -1)).join("");
    let inflated = "";
    try {
      inflated = inflateRawSync(Buffer.from(text, "base64url")).toString("latin1");
    } catch {
      // Not deflate data at all.
    }
    expect(inflated).not.toContain("alice");
    expect(Buffer.from(text, "base64url").toString("latin1")).not.toContain("alice");
    expect(decodeDoc(labels, "another-key-0123456789", "hangar")).toBeUndefined();
    expect(decodeDoc(labels, KEY, "other")).toBeUndefined();
    // A plain document (as before sealing) does not read.
    expect(decodeDoc({ "hangar-doc-00": `a${deflateRawSync(Buffer.from(JSON.stringify(doc))).toString("base64url").slice(0, 61)}a` }, KEY, "hangar")).toBeUndefined();
    expect(decodeDoc({ "hangar-doc-00": "a!!a" }, KEY, "hangar")).toBeUndefined();
    expect(decodeDoc({}, KEY, "hangar")).toBeUndefined();
  });

  it("makes owner and template labels opaque and keyed", () => {
    const owner = opaque(KEY, "o", "user-1");
    expect(owner).toMatch(/^o-[0-9a-f]{20}$/);
    expect(owner).toMatch(LABEL_VALUE);
    expect(opaque("another-key-0123456789", "o", "user-1")).not.toBe(owner);
  });
});

describe("hetzner user data", () => {
  it("installs the helpers, locks SSH to the forced command, blocks the metadata service, and carries no secret", () => {
    const nonce = enrollNonce(KEY, "hangar", "hangar-abc-1");
    const script = userData({ nonce });
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain(HELPERS_MARK);
    expect(script).toContain("PermitRootLogin forced-commands-only");
    expect(script).toContain('restrict,command=\\"$BIN/hangar-ssh-exec\\"');
    expect(script).toContain("169.254.169.254");
    expect(script).toContain("table inet hangar_imds");
    // The nonce is scrubbed from cloud-init's copies once the proof is written.
    expect(script).toContain(`sed -i 's/${nonce}/used/g'`);
    expect(script).not.toContain(KEY);
    expect(script).not.toContain("ip route replace default");
    expect(script).not.toContain("hangar_net");
    const inNetwork = userData({ nonce, gateway: "10.88.0.1", network: { range: "10.88.0.0/16", allowFrom: ["203.0.113.7/32", "2001:db8::/64"], direct: true } });
    expect(inNetwork).toContain("ip route replace default via 10.88.0.1");
    // In the Network only the gateway and Hangar's addresses reach SSH; other environments only published ports.
    expect(inNetwork).toContain("ip saddr != 10.88.0.0/16 accept");
    expect(inNetwork).toContain("ip saddr 10.88.0.1 accept");
    expect(inNetwork).toContain("ip saddr { 203.0.113.7/32 } accept");
    expect(inNetwork).toContain("tcp dport 32768-60999 accept");
    expect(inNetwork.indexOf("hangar-net.service")).toBeLessThan(inNetwork.indexOf("/etc/ssh/sshd_config.d/00-hangar.conf"));
    expect(networkRules({ range: "10.88.0.0/16", gateway: "10.88.0.1", allowFrom: [], direct: false })).not.toContain("dport");
    expect(Buffer.byteLength(inNetwork)).toBeLessThan(32 * 1024);
    const nat = natUserData("10.88.0.0/16");
    expect(nat).toContain("ip saddr 10.88.0.0/16 ip daddr != 10.88.0.0/16 masquerade");
    expect(nat).toContain("PermitRootLogin no");
    // The shell parses them.
    for (const s of [script, inNetwork, nat]) expect(spawnSync("sh", ["-n", "-c", s]).status).toBe(0);
  });
});

describe("hetzner state directory", () => {
  const base = { allowFrom: ["127.0.0.1/32"], bundleImage: "b", endpoint: "http://127.0.0.1:9/v1" };
  const make = (stateDir: string | undefined) => hetznerProvider({ ...base, ...(stateDir ? { stateDir } : {}) }, { token: "t", key: KEY, livePricing: false });

  it("defaults to the user's own state directory, made 0700", () => {
    const home = mkdtempSync(join(tmpdir(), "hz-state-"));
    const saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = home;
    try {
      make(undefined);
      const [dir] = readdirSync(join(home, "hangar"));
      expect(dir).toMatch(/^hz-[0-9a-f]{8}$/);
      expect(statSync(join(home, "hangar", dir!)).mode & 0o777).toBe(0o700);
    } finally {
      if (saved === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a directory others can enter, one another user owns, or a link; writes keys over a planted link, never through it", () => {
    const root = mkdtempSync(join(tmpdir(), "hz-state-"));
    try {
      const open = join(root, "open");
      mkdirSync(open, { mode: 0o777 });
      chmodSync(open, 0o777);
      expect(() => make(open)).toThrow(/open to other users/);
      const link = join(root, "link");
      mkdirSync(join(root, "real"), { mode: 0o700 });
      symlinkSync(join(root, "real"), link);
      expect(() => make(link)).toThrow(/not this user's own directory/);
      if (process.getuid?.() === 0) {
        // Root runs the tests here: a directory another user made first (as /tmp allows) is refused.
        const nobody = Number(spawnSync("id", ["-u", "nobody"], { encoding: "utf8" }).stdout.trim());
        const theirs = join(root, "theirs");
        mkdirSync(theirs, { mode: 0o700 });
        chownSync(theirs, nobody, nobody);
        expect(() => make(theirs)).toThrow(/not this user's own directory/);
      }
      // A key file swapped for a link to someone else's file: the write replaces the link, the other file is untouched.
      const own = privateDir(join(root, "own"));
      const loot = join(root, "loot");
      writeFileSync(loot, "");
      symlinkSync(loot, join(own, "x.key"));
      writePrivateFile(join(own, "x.key"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
      expect(readFileSync(loot, "utf8")).toBe("");
      expect(lstatSync(join(own, "x.key")).isSymbolicLink()).toBe(false);
      expect(statSync(join(own, "x.key")).mode & 0o777).toBe(0o600);
      expect(readdirSync(own)).toEqual(["x.key"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("hetzner ssh", () => {
  it("names why a connection failed in one word, never ssh's text", () => {
    expect(sshFailure("Host key verification failed.")).toBe("host-key");
    expect(sshFailure("root@1.2.3.4: Permission denied (publickey).")).toBe("denied");
    expect(sshFailure("ssh: connect to host 1.2.3.4 port 22: Connection refused")).toBe("refused");
    expect(sshFailure("ssh: connect to host 1.2.3.4 port 22: Connection timed out")).toBe("timeout");
    expect(sshFailure("something else entirely")).toBe("unreachable");
  });

  it("pins the host key, offers only ed25519, and enrolls with accept-new into a file of its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hz-ssh-"));
    const seen: string[][] = [];
    try {
      const runners = sshRunners({ stateDir: dir, sshBin: "ssh", timeoutMs: 5000, exec: async (argv) => (seen.push(argv), { code: 0, stdout: "ok", stderr: "" }) });
      const target = { name: "hangar-abc-1", address: "203.0.113.7", port: 22, identityFile: join(dir, "id"), hostKey: `ssh-ed25519 ${"A".repeat(68)}` };
      await runners.runner(target)(["ps"]);
      const argv = seen[0]!;
      expect(argv).toContain("StrictHostKeyChecking=yes");
      expect(argv).toContain("HostKeyAlgorithms=ssh-ed25519");
      expect(argv.slice(-2)).toEqual(["203.0.113.7", "hangar-docker ps"]);
      await runners.runner(target)(["hangar-disk", "read-env", "env-1"]);
      expect(seen[1]!.at(-1)).toBe("hangar-disk read-env env-1");
      await expect(runners.runner({ ...target, hostKey: undefined })(["ps"])).rejects.toThrow(/no pinned host key/);
      expect(await runners.enroll(target, "00")).toBeUndefined();
      expect(seen.at(-1)).toContain("StrictHostKeyChecking=accept-new");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hetzner config, placement and prices", () => {
  const base = { allowFrom: ["203.0.113.7/32"], bundleImage: "b" };
  it("parses, and refuses a location outside the zone or no allowFrom", () => {
    expect(parseConfig(base)).toMatchObject({ networkZone: "eu-central", address: "ipv4", image: "ubuntu-24.04" });
    expect(() => parseConfig({ ...base, locations: ["ash"] })).toThrow(/not in the eu-central zone/);
    expect(() => parseConfig({ bundleImage: "b" })).toThrow(/allowFrom/);
    expect(() => parseConfig({ allowFrom: ["203.0.113.7/32"] })).toThrow(/bundleImage/);
  });

  it("maps portable regions to locations", () => {
    expect(offeredRegions(["fsn1", "nbg1", "hel1"])).toEqual(["eu-de", "eu-fi", "fsn1", "nbg1", "hel1"]);
    expect(locationsFor("eu", ["fsn1", "nbg1", "hel1"])).toEqual(["fsn1", "nbg1", "hel1"]);
    expect(locationsFor("eu-fi", ["fsn1", "nbg1", "hel1"])).toEqual(["hel1"]);
    expect(locationsFor("nbg1", ["fsn1", "nbg1", "hel1"])).toEqual(["nbg1"]);
    expect(locationsFor("us-east", ["ash"])).toEqual(["ash"]);
  });

  it("reads a location's sheet from Hetzner's pricing API, net of VAT, leaving out deprecated types", () => {
    const types: HcloudServerType[] = [
      { id: 1, name: "cx22", cores: 2, memory: 4, disk: 40, architecture: "x86", cpu_type: "shared", prices: [] },
      { id: 2, name: "cax11", cores: 2, memory: 4, disk: 40, architecture: "arm", cpu_type: "shared", prices: [] },
      { id: 3, name: "cx11", cores: 1, memory: 2, disk: 20, architecture: "x86", cpu_type: "shared", deprecated: true, prices: [] },
    ];
    const price = (h: string, m: string) => ({ location: "fsn1", price_hourly: { net: h }, price_monthly: { net: m } });
    const pricing: HcloudPricing = {
      currency: "EUR",
      vat_rate: "19.00",
      volume: { price_per_gb_month: { net: "0.044", gross: "0.05" } },
      primary_ips: [{ type: "ipv4", prices: [price("0.0008", "0.50")] }],
      server_types: [
        { id: 1, name: "cx22", prices: [price("0.006", "3.79")] },
        { id: 2, name: "cax11", prices: [price("0.006", "3.79")] },
        { id: 3, name: "cx11", prices: [price("0.005", "3.29")] },
      ],
    };
    const sheet = sheetFrom(pricing, types, "fsn1", "2026-12-01T00:00:00Z");
    expect(sheet).toMatchObject({ cloud: "hetzner", currency: "EUR", diskGbMonthly: 0.044, addressHourly: 0.0008, addressMonthly: 0.5 });
    expect(sheet.compute).toEqual({ cx22: { onDemand: 0.006, monthly: 3.79 }, cax11: { onDemand: 0.006, monthly: 3.79 } });
    expect(sheet.skus?.cax11).toEqual({ cpus: 2, memoryGb: 4, arch: "arm64" });
    expect(sheet.snapshotGbMonthly).toBe(bundledSheet("hetzner", "fsn1")!.snapshotGbMonthly);
    expect(() => sheetFrom(pricing, types, "sin", "x")).toThrow(/no server prices/);
  });
});

describe("hetzner CLI", () => {
  it("takes options from flags then variables, keys the prefix by the provider's key (not the token), and needs a key", async () => {
    const env = { HANGAR_HETZNER_API_TOKEN: "tok-123", HANGAR_HETZNER_ALLOW_FROM: "203.0.113.7/32, 198.51.100.0/24", HANGAR_HETZNER_BUNDLE_IMAGE: "b" };
    const { config } = configFromArgs(["--locations", "fsn1,hel1", "status"], { ...env, HANGAR_HETZNER_KEY: KEY });
    expect(config).toMatchObject({ locations: ["fsn1", "hel1"], allowFrom: ["203.0.113.7/32", "198.51.100.0/24"], bundleImage: "b" });
    expect(config.namePrefix).toMatch(/^h[0-9a-f]{12}$/);
    expect(JSON.stringify(config)).not.toContain("tok-123");
    expect(JSON.stringify(config)).not.toContain(KEY);
    // A new API token (a rotation) keeps the prefix; another key is another provider.
    expect(configFromArgs([], { ...env, HANGAR_HETZNER_KEY: KEY, HANGAR_HETZNER_API_TOKEN: "tok-456" }).config.namePrefix).toBe(config.namePrefix);
    expect(configFromArgs([], { ...env, HANGAR_HETZNER_KEY: "another-key-0123456789" }).config.namePrefix).not.toBe(config.namePrefix);
    expect(configFromArgs(["--name-prefix", "mine"], { ...env, HANGAR_HETZNER_KEY: KEY }).config.namePrefix).toBe("mine");
    expect(configFromArgs([], { ...env, HANGAR_HETZNER_DIRECT_NETWORK: "false" }).config.directNetwork).toBe(false);
    expect(configFromArgs([], env).config.directNetwork).toBeUndefined();
    await expect(main(["status"], { env: { ...env } })).rejects.toThrow(/HANGAR_HETZNER_KEY/);
    await expect(main(["status"], { env: { ...env, HANGAR_HETZNER_KEY: "short" } })).rejects.toThrow(/too short/);
    await expect(main(["status"], { env: { HANGAR_HETZNER_KEY: KEY } })).rejects.toThrow(/HANGAR_HETZNER_API_TOKEN/);
  });
});
