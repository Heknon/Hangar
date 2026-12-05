import { describe, expect, it } from "bun:test";
import { AGENT_CREDENTIAL_PREFIX, AGENT_ENROLLMENT_PREFIX, PREVIEW_LINK_PREFIX } from "@islet/protocol";
import { ISLET_TOKEN_KINDS, redactSecrets } from "@islet/telemetry";
import { LOCAL_TOKEN_PREFIX } from "./commands/server.ts";
import { API_TOKEN_PREFIX, CONSOLE_SESSION_PREFIX, INVITE_PREFIX, SESSION_PREFIX } from "../../broker/src/broker/accounts.ts";
import { ENV_TOKEN_PREFIX } from "../../broker/src/broker/broker.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../broker/src/broker/gateways.ts";

/** Every token Islet mints starts with a prefix the redaction knows, and no two kinds share one. */
describe("token prefixes", () => {
  const minted = { ENV_TOKEN_PREFIX, SESSION_PREFIX, CONSOLE_SESSION_PREFIX, API_TOKEN_PREFIX, INVITE_PREFIX, GATEWAY_TOKEN_PREFIX, PREVIEW_LINK_PREFIX, LOCAL_TOKEN_PREFIX, AGENT_ENROLLMENT_PREFIX, AGENT_CREDENTIAL_PREFIX };

  it("are distinct, in the isl family, and each one the redaction knows", () => {
    const prefixes = Object.values(minted);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const prefix of prefixes) expect(prefix).toMatch(/^isl[a-z]_$/);
    expect(new Set(prefixes)).toEqual(new Set(Object.keys(ISLET_TOKEN_KINDS)));
  });

  it("are redacted down to the prefix wherever they appear", () => {
    for (const prefix of Object.values(minted)) {
      const token = `${prefix}${"Zq9_-".repeat(8)}`;
      expect(redactSecrets(`Authorization: x ${token} end`)).toBe(`Authorization: x ${prefix}[redacted] end`);
    }
  });
});
