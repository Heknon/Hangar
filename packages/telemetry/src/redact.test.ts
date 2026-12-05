import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { addEnvironmentNames, addImageReferences, addPersonal, addSecrets, withContext } from "./context.ts";
import { createLogger } from "./logger.ts";
import {
  deriveTelemetryKey,
  ERROR_LIMIT,
  forgetSecrets,
  hashIp,
  metricLabels,
  pseudonym,
  redactForTelemetry,
  redactSecrets,
  registerSecret,
  SCRUB_LIMIT,
  safeString,
  scrubText,
  setTelemetryKey,
  ISLET_TOKEN_KINDS,
  TELEMETRY_FIELDS,
  telemetryFields,
} from "./redact.ts";
import { findLeaks, LEAK_PERSONAL, LEAK_SECRETS } from "./testing.ts";

afterEach(() => forgetSecrets());

describe("redactSecrets", () => {
  it("removes every token shape the leak fixtures carry", () => {
    const { secretValue, awsSecretAccessKey, bearer, ...shaped } = LEAK_SECRETS;
    const text = Object.values(shaped).map((value) => `value ${value} end`).join("\n");
    expect(findLeaks(redactSecrets(`Authorization: Bearer ${bearer}\n${text}`), { bearer, ...shaped })).toEqual([]);
    expect(redactSecrets(`token ${LEAK_SECRETS.environmentToken}`)).toBe("token islv_[redacted]");
    expect(redactSecrets(`https://env-a--p3000.envs.test/?islet_link=${LEAK_SECRETS.previewLink}`)).toBe("https://env-a--p3000.envs.test/?islet_link=[redacted]");
    expect(redactSecrets(`link ${LEAK_SECRETS.previewLink}`)).toBe("link isll_[redacted]");
  });

  it("redacts every kind of Islet token, keeping only its prefix", () => {
    for (const prefix of Object.keys(ISLET_TOKEN_KINDS)) {
      expect(redactSecrets(`t ${prefix}abc123XYZ_-def end`)).toBe(`t ${prefix}[redacted] end`);
    }
    // The broker's own prefixes are all kinds the redaction knows.
    const fixtures = Object.values(LEAK_SECRETS).filter((v) => /^isl[a-z]_/.test(v)).map((v) => v.slice(0, 5));
    expect(new Set(fixtures)).toEqual(new Set(Object.keys(ISLET_TOKEN_KINDS)));
  });

  it("keeps the scheme of an authorization header and the user of a URL", () => {
    expect(redactSecrets("Authorization: Bearer abcdef0123456789xyz")).toBe("Authorization: Bearer [redacted]");
    expect(redactSecrets("https://oauth2:s3cretpass@git.example/x")).toBe("https://oauth2:[redacted]@git.example/x");
  });

  it("removes credentials in every spelling a config, a header, a flag or a JSON body uses", () => {
    const cases = [
      "password: hunter2secret",
      '{"password": 12345678901}',
      '{\\"password\\":\\"hunter2secret\\"}',
      "X-Api-Key: hunter2secret",
      "Cookie: session=hunter2secret; theme=dark",
      "mysql --password hunter2secret",
      "PASS=hunter2secret",
      "pwd=hunter2secret",
      "passphrase=hunter2secret",
      "aws_secret_access_key = hunter2secret",
      "redirected to /callback?code=hunter2secret&state=x",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nhunter2secret\n-----END PGP PRIVATE KEY BLOCK-----",
      "https://s3/b?X-Amz-Signature=hunter2secret&x=1",
      "DefaultEndpointsProtocol=https;AccountKey=hunter2secret;",
    ];
    for (const text of cases) expect(redactSecrets(text), text).not.toContain("hunter2secret");
    expect(redactSecrets('{"password": 12345678901}')).not.toContain("12345678901");
  });

  it("leaves ordinary text alone", () => {
    for (const text of [
      "too many token requests",
      "Token refreshed for registry",
      "Negotiate protocol version 2",
      "key=value pairs parsed",
      "who the token belongs to",
      "environment env-7f3a not found; invalid token: JWS signature verification failed",
      "Bearer authentication failed",
      "https://example.com/docs and http://example.com",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it("removes configured secrets in their URL-encoded and JSON-escaped forms, whatever the case, and ignores short ones", () => {
    registerSecret("Pa55/word+with\"quote");
    registerSecret("short");
    expect(redactSecrets("got Pa55/word+with\"quote and pa55/WORD+with\"QUOTE")).toBe("got [redacted] and [redacted]");
    expect(redactSecrets(`url ${encodeURIComponent("Pa55/word+with\"quote")} json ${JSON.stringify("Pa55/word+with\"quote")}`)).not.toContain("Pa55");
    expect(redactSecrets("a short word")).toBe("a short word");
    expect(redactSecrets("one extra-value-1 two", ["extra-value-1"])).toBe("one [redacted] two");
  });

  it("removes a call's own secrets only while that call runs", async () => {
    const secret = "scoped-value-0123";
    await withContext({}, async () => {
      addSecrets([secret]);
      expect(redactSecrets(`saw ${secret}`)).toBe("saw [redacted]");
      await withContext({}, async () => expect(redactSecrets(secret)).toBe("[redacted]"));
    });
    expect(redactSecrets(`saw ${secret}`)).toBe(`saw ${secret}`);
    await withContext({}, async () => expect(redactSecrets(secret)).toBe(secret));
  });

  it("takes a call's secret of any size, matching a huge one in parts (round 3, D1)", async () => {
    // A 16 MiB value (a sign-in's password, before the schema refuses it) made a matcher too large to compile.
    const huge = Array.from({ length: 16 * 1024 * 1024 / 16 }, (_, i) => i.toString(16).padStart(16, "q")).join("");
    await withContext({}, async () => {
      addSecrets([huge]);
      const out = redactSecrets(`saw ${huge.slice(100, 3100)}`);
      expect(out).not.toContain(huge.slice(1000, 1100));
      expect(out).toContain("[redacted]");
    });
    // An ordinary one is matched whole, as before.
    const key = "k".repeat(3000);
    await withContext({}, async () => {
      addSecrets([key]);
      expect(redactSecrets(`saw ${key}`)).toBe("saw [redacted]");
    });
  });

  it("stays fast on adversarial input: telemetry text is cut first, other text is linear", () => {
    const inputs = ["a".repeat(100_000), `${"a".repeat(50_000)}@`, `${"a.".repeat(50_000)}`, `${"x".repeat(50_000)}:${"a/".repeat(25_000)}`, "-----BEGIN PRIVATE KEY-----".repeat(5000), "password=".repeat(10_000), "1.".repeat(50_000), ":".repeat(100_000), "user ".repeat(20_000), "Mozilla/5 (".repeat(10_000), "Key (".repeat(20_000), "cn=a\\,".repeat(15_000)];
    for (const input of inputs) {
      let started = performance.now();
      scrubText(input);
      redactForTelemetry(input, 512);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(50);
      started = performance.now();
      redactSecrets(input);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(1000);
    }
  });

  it("never leaves part of a secret where text is cut", () => {
    const secret = LEAK_SECRETS.githubToken;
    for (let at = SCRUB_LIMIT - secret.length; at <= SCRUB_LIMIT + 2; at++) {
      const text = `${"x ".repeat(at / 2)}${at % 2 ? "x" : ""}${secret} tail`;
      for (const out of [scrubText(text), redactForTelemetry(text, 512), redactForTelemetry(text, ERROR_LIMIT)]) expect(out).not.toMatch(/ghp_|leak0github|0abcdefghijklmnop/);
    }
    // Redacted first, then cut: a secret across the field limit is gone, not half there.
    const atLimit = `${"y".repeat(ERROR_LIMIT - 10)} ${secret}`;
    expect(scrubText(atLimit)).not.toContain("ghp_leak");
  });

  it("redacts short secrets passed for one text, but not short configured ones", async () => {
    expect(redactSecrets("pin is 4821 and ab1 stays", ["4821", "ab1"])).toBe("pin is [redacted] and ab1 stays");
    await withContext({}, async () => {
      addSecrets(["x9q2"]);
      expect(redactSecrets("token x9q2")).toBe("token [redacted]");
    });
    registerSecret("short1");
    expect(redactSecrets("short1 stays")).toBe("short1 stays");
  });

  it("redacts the base64 and hex forms of known secrets", async () => {
    const secret = "plain-secret-value-77";
    await withContext({}, async () => {
      addSecrets([secret]);
      for (const form of [Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"), Buffer.from(secret).toString("hex")]) expect(redactSecrets(`got ${form}`)).toBe("got [redacted]");
    });
  });

  it("keeps whole report text: nothing is cut outside telemetry", () => {
    const long = `${"line\n".repeat(2000)}end`;
    expect(redactSecrets(long)).toBe(long);
  });
});

describe("scrubText", () => {
  it("scrubs environment names as exact tokens at any length, and nothing they are only part of", () => {
    withContext({}, () => {
      addEnvironmentNames(["ml", "web", "snap-x", "Not A Name"]);
      expect(scrubText("ml failed; web is paused; devices and web-server and xml stay")).toBe("[name] failed; [name] is paused; devices and web-server and xml stay");
      // A name that is not a valid one is ignored, not turned into a pattern.
      expect(scrubText("Not A Name")).toBe("Not A Name");
    });
    // Forgotten outside the call.
    expect(scrubText("ml failed")).toBe("ml failed");
  });

  it("matches short names in their own case only, finds them after an encoded slash, and leaves a log line's fixed sentence alone", () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "islet-test", write: (line) => lines.push(line) });
    /** As the broker registers a name: as an environment name, and (four characters or more) as personal. */
    const register = (names: string[]) => (addEnvironmentNames(names), addPersonal(names));
    // A short name is matched in its own case only (lowercase): "API error" is not the environment api.
    withContext({}, () => {
      register(["api"]);
      expect(scrubText("API error: the api is down")).toBe("API error: the [name] is down");
    });
    // Four characters or more is personal too, which goes in any case.
    withContext({}, () => {
      register(["name"]);
      expect(scrubText("Name too long: name has 3 replicas")).toBe("[name] too long: [name] has 3 replicas");
    });
    withContext({}, () => {
      register(["error", "ml"]);
      expect(scrubText("Error: error is paused; ML is fine")).toBe("[name]: [name] is paused; ML is fine");
      // owner/name percent-encoded, as in a path: the name still ends the token.
      expect(scrubText("GET /v1/environments/alice%2Fml failed")).toBe("GET /v1/environments/alice%2F[name] failed");
      // A log line's msg is a fixed sentence: its words are never names; its fields are scrubbed.
      logger.warn("Provider call failed with an error", { error: "error: ml is gone" });
    });
    const line = JSON.parse(lines[0]!) as { msg: string; error: string };
    expect(line.msg).toBe("Provider call failed with an error");
    expect(line.error).toBe("[name]: [name] is gone");
  });

  it("scrubs a value added after something was already scrubbed", () => {
    withContext({}, () => {
      addPersonal(["first-owner"]);
      addEnvironmentNames(["web"]);
      expect(scrubText("first-owner web")).toBe("[name] [name]");
      // Each kind on its own: either one added must rebuild what the next scrub uses.
      addPersonal(["second-owner"]);
      expect(scrubText("second-owner first-owner web")).toBe("[name] [name] [name]");
      addEnvironmentNames(["db"]);
      expect(scrubText("db second-owner")).toBe("[name] [name]");
    });
  });

  it("keeps ids readable, but scrubs a name that only looks like one when the caller says it is a name", () => {
    withContext({}, () => {
      addPersonal(["env-abc123", "snap-9f2e"]);
      addPersonal(["env-legacy"], { idShaped: true });
      expect(scrubText("env-abc123 and snap-9f2e on env-legacy")).toBe("env-abc123 and snap-9f2e on [name]");
    });
  });

  it("builds its matchers once per change, not once per name added: a call with thousands of names stays fast", () => {
    withContext({}, () => {
      const started = performance.now();
      for (let i = 0; i < 3000; i++) {
        addEnvironmentNames([`name-${i}`]);
        addPersonal([`owner-number-${i}`]);
      }
      const added = performance.now() - started;
      expect(scrubText("name-2999 and owner-number-17 and name-1")).toBe("[name] and [name] and [name]");
      // Loose: rebuilding per name took seconds here; building once takes milliseconds.
      expect(added).toBeLessThan(500);
    });
  });

  it("removes every personal-data shape that can appear in an error message", () => {
    const text = [
      `mail ${LEAK_PERSONAL.email}`,
      `dn CN=Ada Lovelace,OU=People,DC=example,DC=org`,
      `dn ${LEAK_PERSONAL.ldapDn}`,
      `from ${LEAK_PERSONAL.ipv4} and ${LEAK_PERSONAL.ipv6}`,
      `clone ${LEAK_PERSONAL.repoUrl}`,
      "remote git@github.com:adalovelace/engine.git and github.com:adalovelace/engine.git",
      "module github.com/adalovelace/engine",
      `path ${LEAK_PERSONAL.homePath} and ${LEAK_PERSONAL.windowsHome} and ~adalovelace/notes`,
    ].join("\n");
    const out = scrubText(text);
    expect(out.toLowerCase()).not.toContain("adalovelace");
    expect(out).not.toContain("Lovelace");
    expect(findLeaks(out, { email: LEAK_PERSONAL.email, ipv4: LEAK_PERSONAL.ipv4, ipv6: LEAK_PERSONAL.ipv6, repoUrl: LEAK_PERSONAL.repoUrl })).toEqual([]);
  });

  it("keeps a URL's scheme and host, hashes an address host and drops paths", () => {
    expect(scrubText("cloning https://git.example.org/adas-lab/engine.git failed")).toBe("cloning https://git.example.org/[path] failed");
    expect(scrubText("provider http://10.0.0.5:8080 is unreachable")).toBe(`provider http://ip:${hashIp("10.0.0.5")}:8080 is unreachable`);
    expect(scrubText("host example.com:8080 refused")).toBe("host example.com:8080 refused");
  });

  it("scrubs the call's own image references exactly, in every shape a daemon prints, and leaves other text alone", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    withContext({}, () => {
      addImageReferences(["registry.invalid/analytical-lab/private-larch:1", "myreg:5999/analytical-lab/img:1", "private-larch-app:1.2", `private-larch-app@${digest}`, "acme-org/secret-service", "mirror.gcr.io/library/debian:bookworm-slim"]);
      for (const text of [
        "pulling registry.invalid/analytical-lab/private-larch:1 failed",
        "pull access denied for acme-org/secret-service, repository does not exist",
        "Error response from daemon: Get https://myreg:5999/v2/: manifest for myreg:5999/analytical-lab/img:1 not found",
        "manifest for private-larch-app:1.2 not found",
        `pulling private-larch-app@${digest}`,
      ]) {
        const out = scrubText(text);
        expect(findLeaks(out, { a: "analytical-lab", b: "private-larch", c: "acme-org", d: "secret-service", e: "myreg", f: "b".repeat(64) }), `${text} -> ${out}`).toEqual([]);
      }
      // A public image is no one's: its parts stay, so "debian" in other text does too.
      expect(scrubText("apt uses debian-bookworm")).toBe("apt uses debian-bookworm");
      // Nothing is guessed from a shape: paths, host:port pairs and runtime refs survive unchanged.
      for (const ordinary of ["at src/foo.ts:12:3", "dial client/server:8080 refused", "runtimes/agents:claude ready", "GET /v1/environments/{id} at node 22.18.0 and/or later"]) {
        expect(scrubText(ordinary)).toBe(ordinary);
      }
    });
    // Outside the call, nothing is registered.
    expect(scrubText("pull access denied for acme-org/secret-service")).toBe("pull access denied for acme-org/secret-service");
  });

  it("replaces home directories and addresses, but not times or versions", () => {
    expect(scrubText("/home/ada/.claude and /Users/ada/x")).toBe("/home/~/.claude and /Users/~/x");
    expect(scrubText("at 14:01:48, node 22.18.0")).toBe("at 14:01:48, node 22.18.0");
    expect(scrubText("from ::1 and 192.0.2.1")).toBe(`from ip:${hashIp("::1")} and ip:${hashIp("192.0.2.1")}`);
  });

  it("truncates long messages", () => {
    expect(scrubText("x".repeat(10_000)).length).toBeLessThan(2100);
  });

  it("removes the shapes errors carry names in", () => {
    const cases: [string, string][] = [
      ["clone into /workspaces/difference-engine failed", "clone into /workspaces/[repo] failed"],
      ["fatal: '/srv/git/adas-lab/difference-engine.git' does not exist", "fatal: '/srv/[path]' does not exist"],
      ['namespaces "x" is forbidden: User "adalovelace" cannot list', 'namespaces "x" is forbidden: User [name] cannot list'],
      ["permission denied for user adalovelace", "permission denied for user [name]"],
      ["Key (owner, name)=(adalovelace, adas-thesis-workspace) already exists.", "Key (owner, name)=([values]) already exists."],
      ['mail "ada.lovelace"@example.org and ada.lovelace%40example.org and ada@localhost', "mail [email] and [email] and [email]"],
      ["bind cn = Ada Lovelace,ou=people", "bind [dn]"],
      ["bind cn=Lovelace\\, Ada,ou=people,dc=example", "bind [dn]"],
      ["agent Mozilla/5.0 (AdaBook; leak-test) Browser/1.0", "agent [user-agent]"],
    ];
    for (const [input, output] of cases) expect(scrubText(input), input).toBe(output);
  });

  it("keeps ordinary diagnostics readable", () => {
    for (const text of ["user providers are off", "the user has no token", "pulled alpine@sha256:abcdef", "installed typescript@5.4.2", "/opt/islet/lib/init.mjs: exit 1"]) expect(scrubText(text), text).toBe(text);
  });

  it("matches a call's names whatever separates their words", async () => {
    await withContext({}, async () => {
      addPersonal(["Ada Lovelace"]);
      for (const form of ["Ada  Lovelace", "ada-lovelace", "Ada+Lovelace", "ada_lovelace", "Ada.Lovelace", "Ada%20Lovelace"]) expect(scrubText(`by ${form}.`), form).toBe("by [name].");
    });
  });
});

describe("telemetryFields", () => {
  it("keeps only allow-listed fields: pseudonymous ids, hashed addresses, bounded labels and the scrubbed error", () => {
    const { kept, dropped } = telemetryFields({
      user_id: "alice",
      client_ip: "203.0.113.77",
      env_id: "env-7f3a",
      route: "/v1/environments/{id}",
      status: 404,
      error: `clone of ${LEAK_PERSONAL.repoUrl} for ${LEAK_PERSONAL.email} failed`,
      email: LEAK_PERSONAL.email,
      name: "Ada",
      user_agent: LEAK_PERSONAL.userAgent,
      secrets: { "llm-key": LEAK_SECRETS.secretValue },
      template: "thesis",
      provider: LEAK_PERSONAL.ipv4,
    });
    expect(kept).toEqual({
      user_id: pseudonym("alice"),
      client_ip: hashIp("203.0.113.77"),
      env_id: "env-7f3a",
      route: "/v1/environments/{id}",
      status: 404,
      error: "clone of https://git.example.org/[path] for [email] failed",
      provider: "other",
    });
    expect(dropped.sort()).toEqual(["email", "name", "secrets", "template", "user_agent"]);
  });
});

describe("safeString", () => {
  it("never prints binary data, and handles collections, URLs, dates and BigInt", () => {
    expect(safeString(Buffer.from(LEAK_SECRETS.secretValue))).toBe("[binary 28 bytes]");
    expect(safeString(new Uint8Array(3))).toBe("[binary 3 bytes]");
    expect(safeString(new Map([["a", 1]]))).toBe("{a: 1}");
    expect(safeString(new Set([1, 2]))).toBe("[1, 2]");
    expect(safeString(new URL("https://x.test/a"))).toBe("https://x.test/a");
    expect(safeString(new Date(0))).toBe("1970-01-01T00:00:00.000Z");
    expect(safeString(10n)).toBe("10");
  });
});

describe("keys", () => {
  it("make pseudonyms of 16 hex characters, stable for the same id and key, different across keys", () => {
    setTelemetryKey(Buffer.alloc(32, 1));
    const first = pseudonym("alice");
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(pseudonym("alice")).toBe(first);
    expect(pseudonym("bob")).not.toBe(first);
    setTelemetryKey(deriveTelemetryKey(Buffer.alloc(32, 2)));
    expect(pseudonym("alice")).not.toBe(first);
  });

  it("hash the same address the same way within a day and differently the next day, from a key that is not the deployment's", () => {
    setTelemetryKey(Buffer.alloc(32, 3));
    const morning = new Date("2026-11-28T01:00:00Z");
    const evening = new Date("2026-11-28T23:00:00Z");
    const tomorrow = new Date("2026-11-29T01:00:00Z");
    const today = hashIp("203.0.113.77", morning);
    expect(hashIp("203.0.113.77", evening)).toBe(today);
    expect(hashIp("::ffff:203.0.113.77", evening)).toBe(today);
    expect(hashIp("203.0.113.77", tomorrow)).not.toBe(today);
    setTelemetryKey(Buffer.alloc(32, 3));
    expect(hashIp("203.0.113.77", tomorrow)).toBe(hashIp("203.0.113.77", tomorrow));
  });
});

describe("metricLabels", () => {
  it("keeps bounded labels and drops ids, addresses and unknown keys", () => {
    expect(metricLabels({ route: "/v1/environments/{id}", method: "GET", code: "not_found", env_id: "env-1", user_id: "alice", provider: "203.0.113.7", state: "a b" })).toEqual({
      route: "/v1/environments/{id}",
      method: "GET",
      code: "not_found",
      provider: "other",
      state: "other",
    });
  });
});

/** A call to a logger: any identifier ending in `logger` or `log` (optionally `?.`), a `.child(...)`, or `createLogger(...)`. */
const LOG_CALL = /(?:(?<![\w$#])[\w$#]*(?:[lL]ogger|[lL]og)\??|\bcreateLogger\((?:[^()]|\([^()]*\))*\)|\.child\((?:[^()]|\([^()]*\))*\))\.(?:debug|info|warn|error)\(\s*("(?:[^"\\]|\\.)*"|`[^`]*`|[^,)]+)\s*(?:,\s*\{([^}]*)\})?/g;

describe("log calls in the code base", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) return [];
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
    });
  const files = ["apps/broker/src", "packages", "providers"].flatMap((dir) => sources(join(root, dir)));
  const calls = files.flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(LOG_CALL)].map((match) => ({ where: relative(root, file), message: match[1]!.trim(), fields: match[2] ?? "" })),
  );

  it("finds the logger's calls", () => {
    expect(calls.length).toBeGreaterThan(30);
  });

  it("pass a fixed sentence, never a template", () => {
    expect(calls.filter((call) => !call.message.startsWith('"')).map((call) => `${call.where}: ${call.message}`)).toEqual([]);
  });

  it("only name fields that leave, so nobody logs a field expecting it to appear when it is dropped", () => {
    // The bootstrap's stdout lines keep only the step and the error.
    const local = new Set(["packages/bundle/src/init.ts", "packages/bundle/src/bootstrap.ts"]);
    const keys = (call: (typeof calls)[number]) => [...call.fields.matchAll(/(?:^|,)\s*([A-Za-z_][\w]*)\s*(?=[:,]|$)/g)].map((match) => match[1]!);
    const unknown = calls
      .filter((call) => !call.where.includes("leak-fixtures"))
      .flatMap((call) => keys(call).map((key) => ({ key, where: call.where })))
      .filter(({ key, where }) => (local.has(where) ? !["step", "error"].includes(key) : !(key in TELEMETRY_FIELDS)))
      .map(({ key, where }) => `${where}: ${key}`);
    expect(unknown).toEqual([]);
  });

  it("recognises every way the code reaches a logger", () => {
    const sample = [
      'logger?.warn("a", { x })',
      'this.logger.info("b")',
      'this.#logger.error("c")',
      'options.log.debug("d")',
      'base.child({ step }).info("e")',
      'createLogger({ service: "s" }).warn("f")',
      'silentLogger.info("g")',
    ].join("\n");
    expect([...sample.matchAll(LOG_CALL)].map((match) => match[1])).toEqual(['"a"', '"b"', '"c"', '"d"', '"e"', '"f"', '"g"']);
  });
});

describe("findLeaks", () => {
  it("matches a fixture shorter than four characters only as a whole token, never inside random text (review 6a N6)", () => {
    const fixtures = { shortPath: "kvy", longer: "marble-thistle" };
    // Ciphertext, a hash and an id that happen to hold the letters.
    expect(findLeaks('{"error":"could not store [\\"BmACSL5VLVndc5ZqUM3hN/swQn2IBJi4eM/EewFgSx+MdkVyc64s1xa\\"]","id":"snap-xKvYq1"}', fixtures)).toEqual([]);
    // As a name it is found, in a path, in quotes and in any case.
    for (const text of ["GET /v1/environments/kvy/snapshots", 'environment "KVY" is busy', "kvy", "name=kvy&x"]) expect(findLeaks(text, fixtures)).toEqual(["shortPath"]);
    expect(findLeaks("from marble-thistle-2", fixtures)).toEqual(["longer"]);
  });
});
