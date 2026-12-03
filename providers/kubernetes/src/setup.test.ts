import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "bun:test";
import { PERMISSIONS, rbacResource } from "./access.ts";
import { setupFiles, staleSetupFiles } from "./setup.ts";

const escape = (text: string) => text.replace(/[[\]/]/g, "\\$&");

describe("setup artifacts (the Terraform module and Helm chart in deploy/)", () => {
  it("are what the permission list generates: run `bun run generate` after changing it", () => {
    expect(staleSetupFiles(), "stale or missing generated files; run `bun run generate`").toEqual([]);
  });

  it("grant every permission in the list, each once, in both the chart and the module", () => {
    const files = setupFiles();
    const chart = `${files["deploy/helm/hangar-kubernetes/templates/role.yaml"]}${files["deploy/helm/hangar-kubernetes/templates/clusterrole.yaml"]}`;
    const module = files["deploy/terraform/hangar-kubernetes/main.tf"]!;
    for (const p of PERMISSIONS) {
      const resource = `["${rbacResource(p)}"]`;
      const verbs = `[${p.verbs.map((v) => `"${v}"`).join(", ")}]`;
      expect(chart.split(`resources: ${resource}\n    verbs: ${verbs}`).length - 1, `${p.name} in the chart`).toBe(1);
      expect(module.split(new RegExp(`resources\\s+= ${escape(resource)}\\n\\s+verbs\\s+= ${escape(verbs)}`)).length - 1, `${p.name} in the module`).toBe(1);
    }
  });

  it("finds a hand edit: a generated file that no longer matches is stale", () => {
    const path = "deploy/helm/hangar-kubernetes/templates/role.yaml";
    const copy = mkdtempSync(join(tmpdir(), "hangar-setup-"));
    for (const [name, text] of Object.entries(setupFiles())) {
      mkdirSync(dirname(join(copy, name)), { recursive: true });
      // One rule granted a verb more than the provider uses.
      writeFileSync(join(copy, name), name === path ? text.replace('verbs: ["create", "get", "list", "patch", "delete"]', 'verbs: ["create", "get", "list", "patch", "delete", "deletecollection"]') : text);
    }
    expect(staleSetupFiles(copy)).toEqual([path]);
  });

  it("finds a file added by hand next to the generated ones (review 6a S10)", () => {
    const copy = mkdtempSync(join(tmpdir(), "hangar-setup-"));
    for (const [name, text] of Object.entries(setupFiles())) {
      mkdirSync(dirname(join(copy, name)), { recursive: true });
      writeFileSync(join(copy, name), text);
    }
    expect(staleSetupFiles(copy)).toEqual([]);
    // A template granting cluster-admin, and a Terraform file beside the module's: neither is generated.
    writeFileSync(join(copy, "deploy/helm/hangar-kubernetes/templates/admin.yaml"), "kind: ClusterRoleBinding\nroleRef: { kind: ClusterRole, name: cluster-admin }\n");
    mkdirSync(join(copy, "deploy/terraform/hangar-kubernetes/extra"), { recursive: true });
    writeFileSync(join(copy, "deploy/terraform/hangar-kubernetes/extra/admin.tf"), "# more\n");
    expect(staleSetupFiles(copy)).toEqual(["deploy/helm/hangar-kubernetes/templates/admin.yaml", "deploy/terraform/hangar-kubernetes/extra/admin.tf"]);
  });
});
