import { describe, expect, it } from "bun:test";
import {
  declareSecrets,
  getIn,
  HANGAR,
  insertSecretRef,
  lineOfPath,
  parseSource,
  pathFromDotted,
  pathMatches,
  setIn,
  setMap,
  skillHint,
  toggleInList,
  validateLocally,
} from "./devcontainer.ts";

const SOURCE = `// Python with uv
{
  "image": "registry.internal/python:3.12", // pinned by the platform team
  "x-unknown-top": { "keep": [1, 2, 3] },
  "containerEnv": {
    // build cache
    "UV_CACHE_DIR": "/cache/uv",
    "TZ": "UTC"
  },
  "customizations": {
    "vscode": { "extensions": ["ms-python.python"] },
    "hangar": {
      "schemaVersion": 1,
      "agents": ["claude-code", "aider"]
    }
  }
}
`;

const value = (text: string) => parseSource(text).value;

describe("form ⇄ JSONC sync", () => {
  it("round-trips: setting a value and reading it back, with comments and unknown fields intact", () => {
    const out = setIn(SOURCE, ["hostRequirements", "cpus"], 4);
    expect(getIn(value(out), ["hostRequirements", "cpus"])).toBe(4);
    expect(out).toContain("// Python with uv");
    expect(out).toContain("// pinned by the platform team");
    expect(out).toContain("// build cache");
    expect(getIn(value(out), ["x-unknown-top"])).toEqual({ keep: [1, 2, 3] });
    expect(getIn(value(out), ["customizations", "vscode"])).toEqual({ extensions: ["ms-python.python"] });
  });

  it("is a no-op when a value is unchanged or removed twice", () => {
    expect(setIn(SOURCE, ["remoteUser"], undefined)).toBe(SOURCE);
    const once = setIn(SOURCE, ["image"], undefined);
    expect(setIn(once, ["image"], undefined)).toBe(once);
  });

  it("creates missing parents and prunes them again when the last field is cleared", () => {
    const withIdle = setIn(SOURCE, [...HANGAR, "lifecycle", "idleTimeout"], "2h");
    expect(getIn(value(withIdle), [...HANGAR, "lifecycle"])).toEqual({ idleTimeout: "2h" });
    const cleared = setIn(withIdle, [...HANGAR, "lifecycle", "idleTimeout"], undefined);
    expect(getIn(value(cleared), [...HANGAR, "lifecycle"])).toBeUndefined();
    // The hangar block still has other fields, so it stays.
    expect(getIn(value(cleared), [...HANGAR, "schemaVersion"])).toBe(1);
    expect(value(cleared)).toEqual(value(SOURCE));
  });

  it("never prunes a parent that still holds unknown fields", () => {
    const text = `{ "hostRequirements": { "cpus": 2, "x-vendor": true } }`;
    const out = setIn(text, ["hostRequirements", "cpus"], undefined);
    expect(value(out)).toEqual({ hostRequirements: { "x-vendor": true } });
  });

  it("starts from an empty document", () => {
    expect(value(setIn("", ["image"], "debian:12"))).toEqual({ image: "debian:12" });
  });

  it("toggles list items while keeping entries the form doesn't know", () => {
    const on = toggleInList(SOURCE, [...HANGAR, "agents"], "codex", true);
    expect(getIn(value(on), [...HANGAR, "agents"])).toEqual(["claude-code", "aider", "codex"]);
    const off = toggleInList(on, [...HANGAR, "agents"], "claude-code", false);
    expect(getIn(value(off), [...HANGAR, "agents"])).toEqual(["aider", "codex"]);
  });

  it("edits map values in place (keeping comments), renames by rewriting in order", () => {
    const edited = setMap(SOURCE, ["containerEnv"], { UV_CACHE_DIR: "/cache/uv2", TZ: "UTC" });
    expect(edited).toContain("// build cache");
    expect(getIn(value(edited), ["containerEnv", "UV_CACHE_DIR"])).toBe("/cache/uv2");

    const appended = setMap(SOURCE, ["containerEnv"], { UV_CACHE_DIR: "/cache/uv", TZ: "UTC", LANG: "C.UTF-8" });
    expect(appended).toContain("// build cache");
    expect(Object.keys(getIn(value(appended), ["containerEnv"]) as object)).toEqual(["UV_CACHE_DIR", "TZ", "LANG"]);

    const renamed = setMap(SOURCE, ["containerEnv"], { CACHE: "/cache/uv", TZ: "UTC" });
    expect(Object.keys(getIn(value(renamed), ["containerEnv"]) as object)).toEqual(["CACHE", "TZ"]);

    const emptied = setMap(SOURCE, ["containerEnv"], {});
    expect(getIn(value(emptied), ["containerEnv"])).toBeUndefined();
  });

  it("keeps a null env value (an explicit unset of an inherited variable)", () => {
    const out = setMap(SOURCE, ["containerEnv"], { UV_CACHE_DIR: "/cache/uv", TZ: null });
    expect(getIn(value(out), ["containerEnv", "TZ"])).toBeNull();
  });

  it("refuses to edit text with syntax errors", () => {
    expect(() => setIn(`{ "image": `, ["image"], "x")).toThrow();
    expect(parseSource(`{\n  "image": "a",,\n}`).syntaxError?.line).toBe(2);
  });
});

describe("secret references", () => {
  it("inserts ${secret:name} at the caret and declares the secret", () => {
    const result = insertSecretRef(SOURCE, ["containerEnv"], "TOKEN", "Bearer ", { start: 7, end: 7 }, "gitlab-token");
    expect(result.value).toBe("Bearer ${secret:gitlab-token}");
    expect(result.caret).toBe(result.value.length);
    expect(getIn(value(result.text), ["containerEnv", "TOKEN"])).toBe("Bearer ${secret:gitlab-token}");
    expect(getIn(value(result.text), [...HANGAR, "secrets"])).toEqual(["gitlab-token"]);
    expect(result.text).toContain("// build cache");
  });

  it("replaces a selection and does not declare a secret twice", () => {
    const first = insertSecretRef(SOURCE, [...HANGAR, "mcp", "gitlab", "env"], "GITLAB_TOKEN", "xxxx", { start: 0, end: 4 }, "gitlab-token");
    expect(first.value).toBe("${secret:gitlab-token}");
    const second = insertSecretRef(first.text, ["remoteEnv"], "T", "", { start: 0, end: 0 }, "gitlab-token");
    expect(getIn(value(second.text), [...HANGAR, "secrets"])).toEqual(["gitlab-token"]);
  });

  it("appends to an existing secrets list in place", () => {
    const text = `{ "customizations": { "hangar": { "secrets": ["a"] /* keep */ } } }`;
    const out = declareSecrets(text, ["b", "a", "c"]);
    expect(getIn(value(out), [...HANGAR, "secrets"])).toEqual(["a", "b", "c"]);
    expect(out).toContain("/* keep */");
  });

  it("rejects names the resolver would not accept", () => {
    expect(() => insertSecretRef(SOURCE, ["containerEnv"], "X", "", { start: 0, end: 0 }, "bad name")).toThrow();
  });
});

describe("error paths", () => {
  it("maps dotted paths onto JSON paths and form fields", () => {
    expect(pathFromDotted("customizations.hangar.agents.1")).toEqual(["customizations", "hangar", "agents", 1]);
    expect(pathMatches("customizations.hangar.lifecycle.idleTimeout", "customizations.hangar.lifecycle")).toBe(true);
    expect(pathMatches("customizations.hangar.lifecycleX", "customizations.hangar.lifecycle")).toBe(false);
  });

  it("finds the line of a path (or its nearest existing parent)", () => {
    expect(lineOfPath(SOURCE, ["containerEnv", "TZ"])).toBe(8);
    expect(lineOfPath(SOURCE, ["customizations", "hangar", "missing"])).toBe(12);
  });

  it("validates with the protocol schema, reporting unknown hangar keys", () => {
    expect(validateLocally(value(SOURCE)!)).toBeUndefined();
    expect(validateLocally({ customizations: { hangar: { agnets: [] } } })).toEqual({ path: "customizations.hangar.agnets", message: "unknown key agnets" });
    expect(validateLocally({ hostRequirements: { memory: "lots" } })?.path).toBe("hostRequirements.memory");
  });
});

describe("skill pin hints", () => {
  it.each([
    ["oci://registry/skills/review:1.3", "ok"],
    ["oci://registry/skills/review@sha256:" + "a".repeat(64), "ok"],
    ["oci://registry/skills/review", "error"],
    ["oci://registry:5000/skills/review", "error"],
    ["oci://registry/skills/review:latest", "warn"],
    ["git+https://git.example/skills.git#v1.0/review", "ok"],
    ["git+https://git.example/skills.git#main", "warn"],
    ["git+https://git.example/skills.git", "error"],
    ["file:///opt/skills/review", "ok"],
    ["file://opt/skills", "error"],
    ["https://example.com/skill", "error"],
  ] as const)("%s → %s", (ref, level) => {
    expect(skillHint(ref).level).toBe(level);
  });
});
