import { describe, expect, it } from "bun:test";
import { HangarError } from "@hangar/protocol";
import { addPersonal, scrubText, withContext } from "@hangar/telemetry";
import { parseInputs, personalNames } from "./inputs.ts";
import { hookCommands } from "./hooks.ts";
import { userEnv } from "./env.ts";

const base = { envId: "env-1", owner: "alice", spec: { image: "debian" } };

describe("personalNames", () => {
  it("names the owner, the user, the repository and the ref, so errors about them carry none of it", async () => {
    const inputs = parseInputs(
      JSON.stringify({
        ...base,
        owner: "adalovelace",
        spec: { image: "debian", remoteUser: "ada", workspaceFolder: "/workspaces/difference-engine", customizations: { hangar: { repo: { url: "/srv/git/adas-lab/difference-engine.git", ref: "adalovelace/thesis-draft" } } } },
      }),
    );
    const names = personalNames(inputs);
    expect(names).toEqual(expect.arrayContaining(["adalovelace", "ada", "adalovelace/thesis-draft", "thesis-draft", "adas-lab", "difference-engine"]));
    await withContext({}, async () => {
      addPersonal(names);
      expect(scrubText("git checkout adalovelace/thesis-draft failed in difference-engine for adas-lab")).not.toMatch(/adalovelace|thesis|difference|adas-lab/);
    });
  });

  it("names a user's template, but not an operator's shared one", () => {
    const withTemplate = (template: string) => personalNames(parseInputs(JSON.stringify({ ...base, spec: { image: "debian", customizations: { hangar: { template } } } })));
    expect(withTemplate("adalovelace/thesis-workspace")).toEqual(expect.arrayContaining(["adalovelace/thesis-workspace", "thesis-workspace"]));
    expect(withTemplate("default")).not.toContain("default");
  });
});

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

});

describe("the environment contract's variables", () => {
  it("are the same on every provider: id, name, owner, URL, region, and TZ=UTC unless the spec sets it", async () => {
    const { contractEnv } = await import("./bootstrap.ts");
    const inputs = parseInputs(JSON.stringify({ ...base, context: { name: "my-app", url: "https://hangar.test", region: "eu-de" } }));
    expect(contractEnv(inputs)).toEqual({ HANGAR_ENV_ID: "env-1", HANGAR_ENV_NAME: "my-app", HANGAR_OWNER: "alice", HANGAR_URL: "https://hangar.test", HANGAR_REGION: "eu-de", TZ: "UTC" });
    const ownTz = parseInputs(JSON.stringify({ ...base, spec: { image: "debian", containerEnv: { TZ: "Europe/Berlin" } } }));
    expect(contractEnv(ownTz)).toEqual({ HANGAR_ENV_ID: "env-1", HANGAR_ENV_NAME: "env-1", HANGAR_OWNER: "alice", HANGAR_URL: "", HANGAR_REGION: "" });
    expect(personalNames(parseInputs(JSON.stringify({ ...base, context: { name: "secret-project" } })))).toContain("secret-project");
  });

  it("go over the spec's layers; only TZ is the template's to choose, and an image's own TZ is kept", async () => {
    const { baseEnv } = await import("./bootstrap.ts");
    const user = { name: "dev", uid: 1000, gid: 1000, home: "/home/dev", shell: "/bin/sh" };
    const inputs = parseInputs(
      JSON.stringify({
        ...base,
        context: { name: "my-app", url: "https://hangar.test", region: "eu-de" },
        spec: { image: "debian", containerEnv: { HANGAR_ENV_ID: "spoofed", TZ: "Europe/Berlin" }, remoteEnv: { HANGAR_REGION: null, HANGAR_URL: "http://elsewhere" } },
      }),
    );
    expect(baseEnv(inputs, { HANGAR_OWNER: "image", PATH: "/usr/bin" }, user)).toMatchObject({
      HANGAR_ENV_ID: "env-1",
      HANGAR_ENV_NAME: "my-app",
      HANGAR_OWNER: "alice",
      HANGAR_URL: "https://hangar.test",
      HANGAR_REGION: "eu-de",
      TZ: "Europe/Berlin",
    });
    const plain = parseInputs(JSON.stringify(base));
    expect(baseEnv(plain, { TZ: "Asia/Tokyo" }, user).TZ).toBe("Asia/Tokyo");
    expect(baseEnv(plain, {}, user).TZ).toBe("UTC");
  });
});
