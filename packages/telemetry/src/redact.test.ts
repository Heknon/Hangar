import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addSecrets, withContext } from "./context.ts";
import {
  deriveTelemetryKey,
  forgetSecrets,
  hashIp,
  metricLabels,
  pseudonym,
  redactSecrets,
  registerSecret,
  safeString,
  scrubText,
  setTelemetryKey,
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
    expect(redactSecrets(`token ${LEAK_SECRETS.environmentToken}`)).toBe("token hgv_[redacted]");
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

  it("stays fast on adversarial input", () => {
    for (const input of ["a".repeat(100_000), `${"a".repeat(50_000)}@`, `${"a.".repeat(50_000)}`, `${"x".repeat(50_000)}:${"a/".repeat(25_000)}`, "-----BEGIN PRIVATE KEY-----".repeat(5000), "password=".repeat(10_000), "1.".repeat(50_000), ":".repeat(100_000)]) {
      const started = performance.now();
      scrubText(input);
      redactSecrets(input);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(50);
    }
  });
});

describe("scrubText", () => {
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

  it("replaces home directories and addresses, but not times or versions", () => {
    expect(scrubText("/home/ada/.claude and /Users/ada/x")).toBe("/home/~/.claude and /Users/~/x");
    expect(scrubText("at 14:01:48, node 22.18.0")).toBe("at 14:01:48, node 22.18.0");
    expect(scrubText("from ::1 and 192.0.2.1")).toBe(`from ip:${hashIp("::1")} and ip:${hashIp("192.0.2.1")}`);
  });

  it("truncates long messages", () => {
    expect(scrubText("x".repeat(10_000)).length).toBeLessThan(2100);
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
    [...readFileSync(file, "utf8").matchAll(/\blogger\.(?:debug|info|warn|error)\(\s*("(?:[^"\\]|\\.)*"|`[^`]*`|[^,)]+)\s*(?:,\s*\{([^}]*)\})?/g)].map((match) => ({ where: relative(root, file), message: match[1]!.trim(), fields: match[2] ?? "" })),
  );

  it("finds the logger's calls", () => {
    expect(calls.length).toBeGreaterThan(30);
  });

  it("pass a fixed sentence, never a template", () => {
    expect(calls.filter((call) => !call.message.startsWith('"')).map((call) => `${call.where}: ${call.message}`)).toEqual([]);
  });

  it("only name fields that leave, so nobody logs a field expecting it to appear when it is dropped", () => {
    const local = new Set(["packages/bundle/src/init.ts", "packages/bundle/src/bootstrap.ts"]);
    const unknown = calls
      .filter((call) => !local.has(call.where) && !call.where.includes("leak-fixtures"))
      .flatMap((call) => [...call.fields.matchAll(/(?:^|,)\s*([A-Za-z_][\w]*)\s*(?=[:,]|$)/g)].map((match) => ({ key: match[1]!, where: call.where })))
      .filter(({ key }) => !(key in TELEMETRY_FIELDS))
      .map(({ key, where }) => `${where}: ${key}`);
    expect(unknown).toEqual([]);
  });
});
