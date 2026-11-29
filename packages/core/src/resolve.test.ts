import { describe, expect, it } from "bun:test";
import { HangarError } from "@hangar/protocol";
import { parseSpecText } from "./parse.ts";
import { checkPolicy, parsePolicyText, stdioIdentity } from "./policy.ts";
import { defaultWorkspaceFolder, resolveSpec } from "./resolve.ts";
import { globMatch, specHash } from "./util.ts";

const defaults = parseSpecText(`{
  // operator default template
  "image": "registry.internal/base:1",
  "remoteUser": "dev",
  "containerEnv": { "TZ": "UTC", "DROP_ME": "x" },
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code"] } },
}`);

const template = {
  name: "python",
  spec: parseSpecText(`{
    "image": "registry.internal/python:3.12",
    "postCreateCommand": "pip install -U pip",
    "customizations": { "hangar": {
      "secrets": ["llm-key"],
      "network": "restricted",
      "skills": ["oci://registry.internal/skills/a:1"],
      "locked": ["network", "secrets", "hostRequirements"]
    } }
  }`),
};

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof HangarError) return `${error.code}:${error.path ?? ""}`;
    throw error;
  }
  return undefined;
}

describe("resolveSpec", () => {
  it("merges layers with the documented rules", () => {
    const repo = parseSpecText(`{
      "containerEnv": { "DROP_ME": null, "APP": "1" },
      "postCreateCommand": ["make", "deps"],
      "customizations": { "hangar": { "agents": ["opencode", "claude-code"], "skills": ["oci://registry.internal/skills/b:2"] } }
    }`);
    const { spec, specHash: hash } = resolveSpec({ defaults, template, repo });
    expect(spec.image).toBe("registry.internal/python:3.12");
    expect(spec.containerEnv).toEqual({ TZ: "UTC", APP: "1" });
    expect(spec.customizations.hangar.agents).toEqual(["claude-code", "opencode"]);
    expect(spec.customizations.hangar.skills).toEqual(["oci://registry.internal/skills/a:1", "oci://registry.internal/skills/b:2"]);
    expect(spec.postCreateCommand).toEqual({ "1-template": "pip install -U pip", "2-repo": ["make", "deps"] });
    expect(spec.customizations.hangar.template).toBe("python");
    expect(spec.customizations.hangar.locked).toBeUndefined();
    expect(spec.workspaceFolder).toBe("/workspace");
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("puts a repository's checkout at /workspaces/<repo>, like dev containers", () => {
    expect(defaultWorkspaceFolder({ url: "https://github.com/acme/billing-api.git" })).toBe("/workspaces/billing-api");
    expect(defaultWorkspaceFolder({ url: "git@gitlab.corp:group/app" })).toBe("/workspaces/app");
    expect(defaultWorkspaceFolder({ url: "https://github.com/acme/.." })).toBe("/workspace");
    expect(defaultWorkspaceFolder(undefined)).toBe("/workspace");
    const { spec } = resolveSpec({ defaults, request: { customizations: { hangar: { repo: { url: "git://h/acme-app.git" } } } } });
    expect(spec.workspaceFolder).toBe("/workspaces/acme-app");
  });

  it("gives the same hash for the same spec regardless of key order", () => {
    expect(specHash({ a: 1, b: { c: 2, d: 3 } })).toBe(specHash({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it("drops image when a later layer sets build", () => {
    const repo = parseSpecText(`{ "build": { "dockerfile": "Dockerfile" } }`);
    const { spec } = resolveSpec({ defaults, repo });
    expect(spec.image).toBeUndefined();
    expect(spec.build).toEqual({ dockerfile: "Dockerfile" });
  });

  it("refuses changes to locked fields with the field path", () => {
    const repo = parseSpecText(`{ "customizations": { "hangar": { "network": "open" } } }`);
    expect(code(() => resolveSpec({ defaults, template, repo }))).toBe("locked_field:customizations.hangar.network");
    const resources = parseSpecText(`{ "hostRequirements": { "cpus": 64 } }`);
    expect(code(() => resolveSpec({ defaults, template, repo: resources }))).toBe("locked_field:hostRequirements");
  });

  it("locks secrets and network by default in every template", () => {
    const open = { name: "open", spec: parseSpecText(`{ "image": "x" }`) };
    const repo = parseSpecText(`{ "customizations": { "hangar": { "secrets": ["other"] } } }`);
    expect(code(() => resolveSpec({ defaults, template: open, repo }))).toBe("locked_field:customizations.hangar.secrets");
  });

  it("limits per-user overrides to mcp, skills and remoteEnv", () => {
    const user = parseSpecText(`{ "remoteEnv": { "EDITOR": "vim" }, "customizations": { "hangar": { "mcp": { "x": { "type": "http", "url": "https://mcp.internal/x" } } } } }`);
    expect(resolveSpec({ defaults, user }).spec.remoteEnv).toEqual({ EDITOR: "vim" });
    const bad = parseSpecText(`{ "image": "evil" }`);
    expect(code(() => resolveSpec({ defaults, user: bad }))).toBe("forbidden:image");
  });

  it("only allows secret refs in env maps and MCP env/headers, for declared secrets", () => {
    const declared = parseSpecText(`{ "containerEnv": { "K": "\${secret:llm-key}" } }`);
    expect(code(() => resolveSpec({ defaults, template, repo: declared }))).toBeUndefined();
    const undeclared = parseSpecText(`{ "containerEnv": { "K": "\${secret:nope}" } }`);
    expect(code(() => resolveSpec({ defaults, repo: undeclared }))).toBe("invalid_spec:containerEnv.K");
    const misplaced = parseSpecText(`{ "postStartCommand": "echo \${secret:llm-key}", "customizations": { "hangar": { "secrets": ["llm-key"] } } }`);
    expect(code(() => resolveSpec({ defaults, repo: misplaced }))).toBe("invalid_spec:postStartCommand.1-repo");
  });

  it("refuses unknown keys under customizations.hangar loudly", () => {
    expect(code(() => parseSpecText(`{ "customizations": { "hangar": { "netwrok": "x" } } }`))).toBe(
      "invalid_spec:customizations.hangar.netwrok",
    );
  });

  it("keeps unknown top-level fields so providers can refuse them", () => {
    const repo = parseSpecText(`{ "dockerComposeFile": "compose.yml" }`);
    expect(resolveSpec({ defaults, repo }).spec.dockerComposeFile).toBe("compose.yml");
  });
});

describe("checkPolicy", () => {
  const policy = parsePolicyText(`
apiVersion: hangar/1
kind: Policy
images:
  allow: ["registry.internal/**"]
networkProfiles:
  restricted: { egress: ["llm.internal:4000"], default: true }
secrets:
  llm-key: { from: "env:LLM_KEY", allow: ["*"] }
  admin-key: { from: "env:ADMIN", allow: ["alice"] }
mcp:
  allowHttp: ["https://llm.internal:4000/**"]
  allowStdio: ["/opt/mcp/**", "uvx:mcp-postgres"]
skills:
  allow: ["oci://registry.internal/skills/**"]
limits:
  perEnv: { cpus: 8, memory: "16gb" }
`);
  const ctx = { user: "bob", runtimes: [] };

  it("fills the default network and clamps resources", () => {
    const { spec } = resolveSpec({ defaults, repo: parseSpecText(`{ "hostRequirements": { "cpus": 32, "memory": "64gb" } }`) });
    const checked = checkPolicy(spec, policy, ctx);
    expect(checked.customizations.hangar.network).toBe("restricted");
    expect(checked.hostRequirements).toEqual({ cpus: 8, memory: "16gb" });
  });

  it("denies by default with the matching path", () => {
    const deny = (repo: string, user = "bob") => code(() => checkPolicy(resolveSpec({ defaults, repo: parseSpecText(repo) }).spec, policy, { ...ctx, user }));
    expect(deny(`{ "image": "docker.io/evil" }`)).toBe("policy_denied:image");
    expect(deny(`{ "customizations": { "hangar": { "mcp": { "x": { "type": "http", "url": "https://evil.com/mcp" } } } } }`)).toBe(
      "policy_denied:customizations.hangar.mcp.x",
    );
    expect(deny(`{ "customizations": { "hangar": { "mcp": { "pg": { "type": "stdio", "command": "uvx", "args": ["mcp-postgres==0.3.1"] } } } } }`)).toBeUndefined();
    expect(deny(`{ "customizations": { "hangar": { "secrets": ["admin-key"] } } }`)).toBe("policy_denied:customizations.hangar.secrets");
    expect(deny(`{ "customizations": { "hangar": { "secrets": ["admin-key"] } } }`, "alice")).toBeUndefined();
    expect(deny(`{ "customizations": { "hangar": { "skills": ["oci://registry.internal/skills/a:1.0"] } } }`)).toBeUndefined();
    expect(deny(`{ "customizations": { "hangar": { "skills": ["git+https://gitlab.internal/s.git#main/x"] } } }`)).toBe(
      "policy_denied:skills",
    );
  });

  it("applies lifecycle defaults, clamps to the caps and rejects ttl <= idleTimeout", () => {
    const capped = parsePolicyText(`apiVersion: hangar/1
kind: Policy
images: { allow: ["**"] }
networkProfiles: { open: { egress: [], default: true } }
limits: { perEnv: { maxIdleTimeout: 8h, maxTtl: 30d } }
lifecycle: { defaultIdleTimeout: 2h, defaultTtl: 14d }
`);
    const lifecycle = (repo: string) => checkPolicy(resolveSpec({ defaults, repo: parseSpecText(repo) }).spec, capped, ctx).customizations.hangar.lifecycle;
    expect(lifecycle("{}")).toEqual({ idleTimeout: "2h", ttl: "14d" });
    expect(lifecycle(`{ "customizations": { "hangar": { "lifecycle": { "idleTimeout": "2d", "ttl": "90d" } } } }`)).toEqual({ idleTimeout: "8h", ttl: "30d" });
    expect(lifecycle(`{ "customizations": { "hangar": { "lifecycle": { "idleTimeout": "30m", "persistent": false } } } }`)).toEqual({ idleTimeout: "30m", ttl: "14d", persistent: false });
    expect(() => parseSpecText(`{ "customizations": { "hangar": { "lifecycle": { "idleTimeout": "2h", "ttl": "1h" } } } }`)).toThrow(
      expect.objectContaining({ code: "invalid_spec", path: "customizations.hangar.lifecycle.ttl" }),
    );
    const crossLayer = resolveSpec({
      defaults,
      template: { name: "t", spec: parseSpecText(`{ "customizations": { "hangar": { "lifecycle": { "ttl": "1h" } } } }`) },
      repo: parseSpecText(`{ "customizations": { "hangar": { "lifecycle": { "idleTimeout": "2h" } } } }`),
    }).spec;
    expect(code(() => checkPolicy(crossLayer, policy, ctx))).toBe("invalid_spec:customizations.hangar.lifecycle.ttl");
  });

  it("treats idleTimeout as shorthand for the first pause step, in every layer and in policy's defaults", () => {
    const steps = `[{ "idle": "4h" }, { "after": "3d", "level": "archive" }]`;
    const lifecycleOf = (layers: { template?: string; repo?: string }, policyText = "") => {
      const withDefaults = parsePolicyText(`apiVersion: hangar/1
kind: Policy
images: { allow: ["**"] }
networkProfiles: { open: { egress: [], default: true } }
limits: { perEnv: { maxIdleTimeout: 8h } }
${policyText}`);
      const spec = resolveSpec({
        defaults,
        ...(layers.template ? { template: { name: "t", spec: parseSpecText(`{ "customizations": { "hangar": { "lifecycle": ${layers.template} } } }`) } } : {}),
        ...(layers.repo ? { repo: parseSpecText(`{ "customizations": { "hangar": { "lifecycle": ${layers.repo} } } }`) } : {}),
      }).spec;
      return checkPolicy(spec, withDefaults, ctx).customizations.hangar.lifecycle;
    };
    // A later layer's steps replace an earlier one's idleTimeout; a later idleTimeout moves the first step.
    expect(lifecycleOf({ template: `{ "idleTimeout": "1h" }`, repo: `{ "pause": ${steps} }` })).toEqual({ idleTimeout: "4h", pause: [{ idle: "4h" }, { after: "3d", level: "archive" }] });
    expect(lifecycleOf({ template: `{ "pause": ${steps} }`, repo: `{ "idleTimeout": "30m" }` })).toEqual({ idleTimeout: "30m", pause: [{ idle: "30m" }, { after: "3d", level: "archive" }] });
    // The cap moves the first step with it.
    expect(lifecycleOf({ repo: `{ "pause": [{ "idle": "2d" }] }` })).toEqual({ idleTimeout: "8h", pause: [{ idle: "8h" }] });
    // Policy's default escalation applies only when the spec sets neither.
    expect(lifecycleOf({}, `lifecycle: { defaultPause: [{ idle: 2h }, { after: 7d, level: archive }] }`)).toEqual({ idleTimeout: "2h", pause: [{ idle: "2h" }, { after: "7d", level: "archive" }] });
    expect(lifecycleOf({ repo: `{ "idleTimeout": "1h" }` }, `lifecycle: { defaultPause: [{ idle: 2h }] }`)).toEqual({ idleTimeout: "1h" });
    // One layer may not say two things.
    expect(() => parseSpecText(`{ "customizations": { "hangar": { "lifecycle": { "idleTimeout": "1h", "pause": ${steps} } } } }`)).toThrow(expect.objectContaining({ code: "invalid_spec" }));
    expect(() => parseSpecText(`{ "customizations": { "hangar": { "lifecycle": { "pause": [{ "after": "1h" }] } } } }`)).toThrow(/first pause step has idle/);
  });

  it("requires stdio commands to be absolute or pinned", () => {
    expect(stdioIdentity("/opt/mcp/gitlab")).toBe("/opt/mcp/gitlab");
    expect(stdioIdentity("npx", ["-y", "@scope/server@1.2.3"])).toBe("npx:@scope/server");
    expect(() => stdioIdentity("npx", ["@scope/server"])).toThrow(/not pinned/);
    expect(() => stdioIdentity("node", ["x.js"])).toThrow(/absolute path/);
  });
});

describe("globMatch", () => {
  it("treats ** as crossing slashes and * as not", () => {
    expect(globMatch("registry.internal/**", "registry.internal/a/b:1")).toBe(true);
    expect(globMatch("registry.internal/*", "registry.internal/a/b:1")).toBe(false);
    expect(globMatch("uvx:mcp-postgres", "uvx:mcp-postgres")).toBe(true);
  });
});
