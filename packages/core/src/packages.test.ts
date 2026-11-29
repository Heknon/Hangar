import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { HangarError, type ResolvedSpec } from "@hangar/protocol";
import { DEFAULT_OPERATOR_INSTRUCTIONS, fillPlaceholders, joinInstructions } from "./instructions.ts";
import { checkPolicy, loadPolicy, parsePolicyText } from "./policy.ts";
import { checkUserLayer, resolveSpec } from "./resolve.ts";

const policy = parsePolicyText(`
apiVersion: hangar/1
kind: Policy
images: { allow: ["**"] }
networkProfiles: { restricted: { default: true } }
osPackages: allow
artifactory:
  url: https://artifactory.corp/artifactory/
  allowRepos: ["pypi-*", "debian-*"]
  ecosystems:
    pypi: { default: pypi-official }
    npm: { default: npm-official }
    apt: { default: { debian-12: debian-bookworm, ubuntu-24.04: ubuntu-noble } }
`);

const check = (spec: ResolvedSpec, p = policy) => checkPolicy(spec, p, { user: "alice", runtimes: [] });
const resolved = (template: object, user?: object) =>
  resolveSpec({
    defaults: { image: "img", customizations: { hangar: { instructions: "Use the shared build cache." } } },
    template: { name: "t", spec: { customizations: { hangar: template } } },
    ...(user ? { user: { customizations: { hangar: user } } } : {}),
  }).spec;

describe("package sources and environment instructions", () => {
  it("stamps the effective Artifactory config, with a template's override merged per ecosystem and release", () => {
    const spec = check(resolved({ packages: { pypi: { default: "pypi-team" }, apt: { default: { "debian-12": "debian-team" } } } }));
    expect(spec.customizations.hangar.packages).toBeUndefined();
    expect(spec.customizations.hangar.operator).toEqual({
      artifactory: {
        url: "https://artifactory.corp/artifactory",
        ecosystems: {
          pypi: { default: "pypi-team" },
          npm: { default: "npm-official" },
          apt: { default: { "debian-12": "debian-team", "ubuntu-24.04": "ubuntu-noble" } },
        },
      },
      osPackages: "allow",
    });
  });

  it("refuses repositories outside allowRepos, and overrides without Artifactory", () => {
    const deny = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return error instanceof HangarError ? `${error.code}:${error.path}` : String(error);
      }
    };
    expect(deny(() => check(resolved({ packages: { npm: { default: "npm-remote-public" } } })))).toBe("policy_denied:customizations.hangar.packages.npm.default");
    const bare = parsePolicyText("apiVersion: hangar/1\nkind: Policy\nimages: { allow: ['**'] }\nnetworkProfiles: { open: {} }\n");
    expect(deny(() => check(resolved({ packages: { pypi: { default: "pypi-team" } } }), bare))).toBe("policy_denied:customizations.hangar.packages");
    expect(check(resolved({}), bare).customizations.hangar.operator).toBeUndefined();
  });

  it("joins instructions: the operator's block first, then template and user layers under headings", () => {
    const spec = check(resolved({ instructions: "Run tests with `make test`." }, { instructions: "Answer in French." }));
    const text = spec.customizations.hangar.instructions as string;
    expect(text.indexOf("## From your operator")).toBe(0);
    expect(text).toContain(DEFAULT_OPERATOR_INSTRUCTIONS.split("\n")[0]!);
    expect(text).toContain("## From the template\n\nUse the shared build cache.\n\nRun tests with `make test`.");
    expect(text.endsWith("## Your own instructions\n\nAnswer in French.")).toBe(true);
    expect(() => checkUserLayer({ customizations: { hangar: { instructions: "x" } } })).not.toThrow();

    const own = parsePolicyText("apiVersion: hangar/1\nkind: Policy\nimages: { allow: ['**'] }\nnetworkProfiles: { open: {} }\ninstructions: Never push to main.\n");
    expect(check(resolved({}), own).customizations.hangar.instructions).toBe("## From your operator\n\nNever push to main.\n\n## From the template\n\nUse the shared build cache.");
  });

  it("a template that locks instructions keeps users from adding theirs", () => {
    expect(() => resolved({ instructions: "x", locked: ["instructions"] }, { instructions: "y" })).toThrow(/locked/);
  });

  it("fills known placeholders and leaves unknown ones visible", () => {
    expect(fillPlaceholders("{{artifactory.url}} {{ workspace }} {{nope}}", { "artifactory.url": "https://a", workspace: "/w" })).toBe("https://a /w {{nope}}");
    expect(joinInstructions(undefined, undefined)).toBeUndefined();
  });

  it("reads CA and key paths relative to policy.yaml", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-policy-"));
    writeFileSync(join(dir, "ca.pem"), "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n");
    writeFileSync(join(dir, "policy.yaml"), "apiVersion: hangar/1\nkind: Policy\nca: ca.pem\nartifactory:\n  url: https://a.corp/artifactory\n  ca: |\n    -----BEGIN CERTIFICATE-----\n    BBB\n    -----END CERTIFICATE-----\n");
    const loaded = loadPolicy(join(dir, "policy.yaml"));
    expect(loaded.ca).toContain("AAA");
    const spec = check({ image: "x", customizations: { hangar: {} } } as ResolvedSpec, { ...loaded, images: { allow: ["**"] }, networkProfiles: { open: { egress: [] } } });
    expect(spec.customizations.hangar.operator?.ca).toMatch(/AAA[\s\S]*BBB/);
  });
});
