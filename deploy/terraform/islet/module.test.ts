import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";

/**
 * The deploy/terraform/islet module: `terraform validate`, and `terraform plan` against a real cluster. Opt-in, since
 * `terraform init` downloads the helm and kubernetes providers:
 *   ISLET_TERRAFORM=/path/to/terraform ISLET_K8S_E2E_KUBECONFIG=/etc/rancher/k3s/k3s.yaml bun test deploy/terraform/islet
 * TF_PLUGIN_CACHE_DIR is honoured. The plan never applies.
 */

const TERRAFORM = process.env.ISLET_TERRAFORM;
const KUBECONFIG = process.env.ISLET_K8S_E2E_KUBECONFIG;
const MODULE = import.meta.dir;
const CHART = resolve(MODULE, "../../helm/islet");
const run = TERRAFORM && existsSync(TERRAFORM) ? describe : describe.skip;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function root(inputs: string): string {
  const dir = mkdtempSync(join(tmpdir(), "islet-tf-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "main.tf"),
    `provider "kubernetes" {
  config_path = ${JSON.stringify(KUBECONFIG ?? "/dev/null")}
}
provider "helm" {
  kubernetes {
    config_path = ${JSON.stringify(KUBECONFIG ?? "/dev/null")}
  }
}
module "islet" {
  source      = ${JSON.stringify(MODULE)}
  chart       = ${JSON.stringify(CHART)}
  namespace   = "islet-tf-plan-${process.pid}"
  public_url  = "https://islet.example.com"
  gateway_url = "wss://gw.example.com"
  auth_providers = [{ kind = "password" }]
${inputs}
}
`,
  );
  return dir;
}

const tf = (dir: string, ...args: string[]) => spawnSync(TERRAFORM!, [`-chdir=${dir}`, ...args, "-no-color", ...(args[0] === "validate" ? [] : ["-input=false"])], { encoding: "utf8", env: { ...process.env, KUBECONFIG } });

run("the islet Terraform module", () => {
  it("validates", () => {
    const dir = root(`  database_url = "postgres://islet:pw@db:5432/islet"`);
    const init = tf(dir, "init", "-backend=false");
    expect(init.stderr).toBe("");
    const validate = tf(dir, "validate");
    expect(validate.stdout).toContain("The configuration is valid");
  }, 300_000);

  (KUBECONFIG ? it : it.skip)(
    "plans the release and its Secrets against the cluster",
    () => {
      const dir = root(`  database_url   = "postgres://islet:pw@db:5432/islet"
  encryption_key = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
  gateway_secret = "0123456789abcdef0123456789abcdef"`);
      expect(tf(dir, "init").status).toBe(0);
      const plan = tf(dir, "plan");
      expect(plan.stderr).toBe("");
      expect(plan.stdout).toContain("Plan: 4 to add, 0 to change, 0 to destroy.");
      expect(plan.stdout).toContain('module.islet.helm_release.islet will be created');
      // Secret values stay out of the plan output.
      expect(plan.stdout).not.toContain("0123456789abcdef0123456789abcdef");
      expect(plan.stdout).not.toContain("islet:pw@");

      // An existing keys Secret and database Secret: the module creates neither.
      const existing = root(`  keys_secret     = "islet-keys"
  database_secret = "islet-db"`);
      expect(tf(existing, "init").status).toBe(0);
      expect(tf(existing, "plan").stdout).toContain("Plan: 2 to add, 0 to change, 0 to destroy.");

      // Two database sources at once are refused before anything is planned.
      const both = root(`  database_url     = "postgres://islet:pw@db:5432/islet"
  bundled_postgres = true
  keys_secret      = "islet-keys"`);
      expect(tf(both, "init").status).toBe(0);
      expect(tf(both, "plan").stderr).toContain("exactly one of database_url");
    },
    600_000,
  );
});
