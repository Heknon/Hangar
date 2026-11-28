import { afterEach, describe, expect, it } from "vitest";
import {
  deriveTelemetryKey,
  forgetRegistered,
  hashIp,
  metricLabels,
  pseudonym,
  redactSecrets,
  registerPersonal,
  registerSecret,
  scrubFields,
  scrubText,
  setTelemetryKey,
} from "./redact.ts";
import { findLeaks, LEAK_PERSONAL, LEAK_SECRETS } from "./testing.ts";

afterEach(() => forgetRegistered());

describe("redactSecrets", () => {
  it("removes every token shape the leak fixtures carry", () => {
    const { secretValue, awsSecretAccessKey, bearer, ...shaped } = LEAK_SECRETS;
    const text = Object.values(shaped).map((value) => `value ${value} end`).join("\n");
    expect(findLeaks(redactSecrets(`Authorization: Bearer ${bearer}\n${text}`), { bearer, ...shaped })).toEqual([]);
    expect(redactSecrets(`token ${LEAK_SECRETS.environmentToken}`)).toBe("token hgv_[redacted]");
  });

  it("keeps the scheme of an authorization header and the user of a URL", () => {
    expect(redactSecrets("Authorization: Bearer abcdef0123456789")).toBe("Authorization: Bearer [redacted]");
    expect(redactSecrets("https://oauth2:s3cretpass@git.example/x")).toBe("https://oauth2:[redacted]@git.example/x");
  });

  it("removes secret key=value pairs in query strings, connection strings and JSON", () => {
    const text = 'https://s3/b?X-Amz-Signature=abc123&x=1 DefaultEndpointsProtocol=https;AccountKey=Zm9vYmFy; {"client_secret": "cs-123456"} password=hunter22';
    const out = redactSecrets(text);
    for (const leaked of ["abc123", "Zm9vYmFy", "cs-123456", "hunter22"]) expect(out).not.toContain(leaked);
    expect(out).toContain("x=1");
  });

  it("removes registered values and values passed in, but not short ones", () => {
    registerSecret(LEAK_SECRETS.secretValue);
    registerSecret("abc");
    expect(redactSecrets(`got ${LEAK_SECRETS.secretValue} and abc`)).toBe("got [redacted] and abc");
    expect(redactSecrets("one extra-value-1 two", ["extra-value-1"])).toBe("one [redacted] two");
  });

  it("leaves ordinary messages alone", () => {
    const text = "environment env-7f3a not found; invalid token: JWS signature verification failed";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("scrubText", () => {
  it("removes every personal-data shape", () => {
    registerPersonal(LEAK_PERSONAL.displayName);
    registerPersonal(LEAK_PERSONAL.username);
    registerPersonal(LEAK_PERSONAL.environmentName);
    const text = Object.values(LEAK_PERSONAL).map((value) => `<${value}>`).join(" ");
    const { userAgent, ...inText } = LEAK_PERSONAL;
    expect(findLeaks(scrubText(text), inText)).toEqual([]);
  });

  it("keeps a URL's scheme and host, hashes an address host and drops paths", () => {
    expect(scrubText("cloning https://git.example.org/adas-lab/engine.git failed")).toBe("cloning https://git.example.org/[path] failed");
    expect(scrubText("git@github.com:ada/engine.git")).toBe("github.com:[path]");
    expect(scrubText("provider http://10.0.0.5:8080 is unreachable")).toBe(`provider http://ip:${hashIp("10.0.0.5")}:8080 is unreachable`);
  });

  it("replaces home directories and addresses, but not times or versions", () => {
    expect(scrubText("/home/ada/.claude and /Users/ada/x")).toBe("/home/~/.claude and /Users/~/x");
    expect(scrubText("at 14:01:48, node 22.18.0")).toBe("at 14:01:48, node 22.18.0");
    expect(scrubText("from ::1 and 192.0.2.1")).toBe(`from ip:${hashIp("::1")} and ip:${hashIp("192.0.2.1")}`);
  });

  it("matches registered names only as whole words", () => {
    registerPersonal("dev");
    expect(scrubText("user dev in devcontainer")).toBe("user [name] in devcontainer");
  });
});

describe("scrubFields", () => {
  it("pseudonymizes user and org ids, hashes addresses, removes names and redacts secret fields", () => {
    const out = scrubFields({
      user_id: "alice",
      "hangar.org_id": "acme",
      client_ip: "203.0.113.77",
      email: LEAK_PERSONAL.email,
      name: "Ada",
      user_agent: LEAK_PERSONAL.userAgent,
      secrets: { "llm-key": LEAK_SECRETS.secretValue },
      authorization: `Bearer ${LEAK_SECRETS.bearer}`,
      env_id: "env-7f3a",
      count: 3,
      nested: { note: `mail ${LEAK_PERSONAL.email}` },
    });
    expect(out).toEqual({
      user_id: pseudonym("alice"),
      "hangar.org_id": pseudonym("acme"),
      client_ip: hashIp("203.0.113.77"),
      email: "[removed]",
      name: "[removed]",
      user_agent: "[removed]",
      secrets: "[redacted]",
      authorization: "[redacted]",
      env_id: "env-7f3a",
      count: 3,
      nested: { note: "mail [email]" },
    });
  });
});

describe("pseudonyms", () => {
  it("are 16 hex characters, stable for the same id and key, and differ across keys", () => {
    setTelemetryKey(Buffer.alloc(32, 1));
    const first = pseudonym("alice");
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(pseudonym("alice")).toBe(first);
    expect(pseudonym("bob")).not.toBe(first);
    setTelemetryKey(deriveTelemetryKey(Buffer.alloc(32, 2)));
    expect(pseudonym("alice")).not.toBe(first);
  });

  it("hash the same address the same way within a day and differently the next day", () => {
    setTelemetryKey(Buffer.alloc(32, 3));
    const morning = new Date("2026-11-28T01:00:00Z");
    const evening = new Date("2026-11-28T23:00:00Z");
    const tomorrow = new Date("2026-11-29T01:00:00Z");
    expect(hashIp("203.0.113.77", morning)).toBe(hashIp("203.0.113.77", evening));
    expect(hashIp("::ffff:203.0.113.77", morning)).toBe(hashIp("203.0.113.77", morning));
    expect(hashIp("203.0.113.77", tomorrow)).not.toBe(hashIp("203.0.113.77", morning));
    expect(hashIp("203.0.113.77", morning)).not.toBe(pseudonym("203.0.113.77"));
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
