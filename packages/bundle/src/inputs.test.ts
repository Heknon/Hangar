import { describe, expect, it } from "vitest";
import { HangarError } from "@hangar/protocol";
import { parseInputs } from "./inputs.ts";
import { hookCommands } from "./hooks.ts";
import { userEnv, withBundlePath } from "./env.ts";

const base = { envId: "env-1", owner: "alice", spec: { image: "debian" } };

describe("parseInputs", () => {
  it("fills defaults", () => {
    const inputs = parseInputs(JSON.stringify(base));
    expect(inputs.runtimes).toEqual([]);
    expect(inputs.secrets).toEqual({});
    expect(inputs.git).toBeUndefined();
  });

  it("accepts git, assertion and runtimes", () => {
    const inputs = parseInputs(
      JSON.stringify({
        ...base,
        runtimes: [{ name: "t3-server", version: ">=0.0.40" }],
        secrets: { "gitlab-token": "x" },
        git: { secret: "gitlab-token" },
        assertion: { issuer: "https://hangar.internal", jwksUrl: "https://hangar.internal/.well-known/jwks.json" },
        hangar: { url: "https://hangar.internal", token: "hgv_x" },
      }),
    );
    expect(inputs.hangar).toEqual({ url: "https://hangar.internal", token: "hgv_x" });
    expect(inputs.git).toEqual({ username: "oauth2", secret: "gitlab-token" });
    expect(inputs.assertion?.issuer).toBe("https://hangar.internal");
  });

  it("rejects a git secret that was not sent", () => {
    expect(() => parseInputs(JSON.stringify({ ...base, git: { secret: "nope" } }))).toThrow(/git secret nope/);
  });

  it("rejects secret names that could escape the secrets dir", () => {
    expect(() => parseInputs(JSON.stringify({ ...base, secrets: { "../etc": "x" } }))).toThrow(HangarError);
    expect(() => parseInputs(JSON.stringify({ ...base, secrets: { "..": "x" } }))).toThrow(HangarError);
  });

  it("rejects an invalid spec with a path", () => {
    const error = (() => {
      try {
        parseInputs(JSON.stringify({ ...base, spec: { customizations: { hangar: { bogus: 1 } } } }));
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(HangarError);
    expect((error as HangarError).message).toContain("bogus");
  });

  it("throws SyntaxError for a partially written file", () => {
    expect(() => parseInputs('{"envId": "e')).toThrow(SyntaxError);
  });
});

describe("hookCommands", () => {
  it("runs strings through /bin/sh and arrays as argv", () => {
    expect(hookCommands("make setup")).toEqual([["/bin/sh", "-c", "make setup"]]);
    expect(hookCommands(["npm", "ci"])).toEqual([["npm", "ci"]]);
    expect(hookCommands(undefined)).toEqual([]);
    expect(hookCommands("  ")).toEqual([]);
  });

  it("runs object entries sequentially in numeric-aware key order", () => {
    const hook = { "2-repo": "repo", "10-user": ["user"], "1-template": "template" };
    expect(hookCommands(hook)).toEqual([["/bin/sh", "-c", "template"], ["/bin/sh", "-c", "repo"], ["user"]]);
  });
});

describe("userEnv", () => {
  const user = { name: "dev", uid: 1000, gid: 1000, home: "/home/dev", shell: "/bin/sh" };

  it("layers containerEnv, remoteEnv and hangar.env, expanding secrets and removing nulls", () => {
    const env = userEnv(
      { PATH: "/usr/bin", DROP: "x" },
      {
        containerEnv: { A: "container", B: "container" },
        remoteEnv: { B: "remote", DROP: null, KEY: "${secret:llm}" },
        customizations: { hangar: { env: { A: "hangar" } } },
      },
      { llm: "s3cret" },
      user,
    );
    expect(env).toMatchObject({ A: "hangar", B: "remote", KEY: "s3cret", HOME: "/home/dev", USER: "dev", PATH: "/usr/bin" });
    expect(env.DROP).toBeUndefined();
  });

  it("puts agent shims first and the bundle's node last on PATH", () => {
    const env = withBundlePath({ PATH: "/usr/bin:/bin" }, { agentsBin: "/opt/hangar/agents/bin", nodeBin: "/opt/hangar/bin" }, true);
    expect(env.PATH).toBe("/opt/hangar/agents/bin:/usr/bin:/bin:/opt/hangar/bin");
    const tools = withBundlePath({ PATH: "/usr/bin:/opt/hangar/tools/bin" }, { agentsBin: "/a", nodeBin: "/opt/hangar/bin", toolsBin: "/opt/hangar/tools/bin" }, false, true);
    expect(tools.PATH).toBe("/usr/bin:/opt/hangar/tools/bin:/opt/hangar/bin");
  });
});
