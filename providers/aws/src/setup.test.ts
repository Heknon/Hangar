import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { allActions, INSTANCE_POLICY } from "./permissions.ts";
import { CLOUDFORMATION_PATH, cloudFormationTemplate, quickCreateLink, setupFiles, staleSetupFiles, webIdentityTrust } from "./setup.ts";

/**
 * Neither `terraform validate` nor cfn-lint is available offline here, so this checks the templates' structure
 * itself: every reference resolves, braces balance, and both grant exactly the listed actions.
 */
const copies: string[] = [];
afterAll(() => {
  for (const copy of copies.splice(0)) rmSync(copy, { recursive: true, force: true });
});
const copyOf = (edit?: (path: string, text: string) => string) => {
  const copy = mkdtempSync(join(tmpdir(), "hangar-aws-setup-"));
  copies.push(copy);
  for (const [name, text] of Object.entries(setupFiles())) {
    mkdirSync(dirname(join(copy, name)), { recursive: true });
    writeFileSync(join(copy, name), edit ? edit(name, text) : text);
  }
  return copy;
};

describe("AWS setup artifacts (deploy/terraform/hangar-aws and the CloudFormation template)", () => {
  it("are what the permission list generates: run `bun run generate` after changing it", () => {
    expect(staleSetupFiles(), "stale or missing generated files; run `bun run generate`").toEqual([]);
  });

  it("find a hand edit and a hand-added file", () => {
    const main = "deploy/terraform/hangar-aws/main.tf";
    const edited = copyOf((path, text) => (path === main ? text.replace('"ec2:TerminateInstances"', '"ec2:TerminateInstances",\n          "iam:CreateUser"') : text));
    expect(staleSetupFiles(edited)).toEqual([main]);
    const added = copyOf();
    writeFileSync(join(added, "deploy/cloudformation/hangar-aws/admin.json"), "{}");
    expect(staleSetupFiles(added)).toEqual(["deploy/cloudformation/hangar-aws/admin.json"]);
  });

  it("the module and the template each grant every listed action, and nothing else", () => {
    const files = setupFiles();
    const granted = (text: string) => new Set([...text.matchAll(/"((?:ec2|ssm|iam|sts|s3|pricing|servicequotas|ce):[A-Za-z0-9]+)"(?!\s*[:=])/g)].map((m) => m[1]!));
    const listed = new Set(allActions());
    const module = granted(files["deploy/terraform/hangar-aws/main.tf"]!);
    const template = granted(files[CLOUDFORMATION_PATH]!);
    // The trust policy's sts:AssumeRole and the instance role's policy are the setup's own, not the role's grants.
    const instance = INSTANCE_POLICY.Statement.flatMap((s) => s.Action);
    for (const set of [module, template]) for (const own of ["sts:AssumeRole", "sts:AssumeRoleWithWebIdentity", ...instance]) set.delete(own);
    expect([...module].filter((a) => !listed.has(a))).toEqual([]);
    expect([...listed].filter((a) => !module.has(a))).toEqual([]);
    expect([...template].filter((a) => !listed.has(a))).toEqual([]);
    expect([...listed].filter((a) => !template.has(a))).toEqual([]);
  });

  it("the instances' role is the SSM agent's minimum: no AWS managed policy, no Parameter Store, no S3", () => {
    const files = setupFiles();
    for (const text of [files["deploy/terraform/hangar-aws/main.tf"]!, files[CLOUDFORMATION_PATH]!]) {
      expect(text).not.toContain("policy/AmazonSSMManagedInstanceCore");
      expect(text).toContain('"ec2messages:GetMessages"');
    }
    const actions = INSTANCE_POLICY.Statement.flatMap((s) => s.Action) as string[];
    expect(actions.filter((a) => !/^(ec2messages|ssmmessages):/.test(a))).toEqual(["ssm:UpdateInstanceInformation"]);
    const template = cloudFormationTemplate() as { Resources: { InstanceRole: { Properties: { Policies: { PolicyDocument: unknown }[]; ManagedPolicyArns?: unknown } } } };
    expect(template.Resources.InstanceRole.Properties.ManagedPolicyArns).toBeUndefined();
    expect(template.Resources.InstanceRole.Properties.Policies[0]!.PolicyDocument).toEqual(INSTANCE_POLICY);
  });

  it("launches only from Amazon's, Canonical's or tagged images, into tagged or listed subnets and security groups", () => {
    const statements = (cloudFormationTemplate() as { Resources: { HangarRole: { Properties: { Policies: { PolicyDocument: { Statement: { Sid: string; Action: string[]; Resource: unknown; Condition?: unknown }[] } }[] } } } }).Resources.HangarRole.Properties.Policies[0]!.PolicyDocument.Statement;
    const launching = statements.filter((s) => s.Action.includes("ec2:RunInstances") && JSON.stringify(s.Resource).match(/image|subnet|security-group|key-pair/));
    expect(launching.map((s) => s.Sid)).toEqual(["LaunchFromImages", "LaunchFromOwnImages", "LaunchIntoTagged", "LaunchIntoListed"]);
    // Every one is conditioned, or names the listed ids: none takes any image, subnet or group.
    for (const s of launching.filter((x) => x.Sid !== "LaunchIntoListed")) expect(s.Condition).toBeDefined();
    expect(launching[0]!.Condition).toEqual({ StringEquals: { "ec2:Owner": ["amazon", "099720109477"] } });
    expect(JSON.stringify(launching[3]!.Resource)).toContain('"Ref":"SubnetIds"');
    expect(JSON.stringify(launching[3]!.Resource)).toContain('"Ref":"SecurityGroupIds"');
    const tf = setupFiles()["deploy/terraform/hangar-aws/main.tf"]!;
    expect(tf).toContain('"Resource": local.launch_into');
    expect(tf).not.toContain("key-pair");
  });

  it("can make EC2 Spot's service-linked role, off by default", () => {
    const tf = setupFiles()["deploy/terraform/hangar-aws/main.tf"]!;
    expect(tf).toContain('resource "aws_iam_service_linked_role" "spot"');
    expect(tf).toContain('aws_service_name = "spot.amazonaws.com"');
    const cf = cloudFormationTemplate() as { Parameters: Record<string, { Default?: string }>; Resources: Record<string, { Type: string; Condition?: string }> };
    expect(cf.Parameters.CreateSpotRole!.Default).toBe("false");
    expect(cf.Resources.SpotRole).toMatchObject({ Type: "AWS::IAM::ServiceLinkedRole", Condition: "MakeSpotRole" });
  });

  it("the CloudFormation template's references all resolve", () => {
    const template = cloudFormationTemplate() as { Parameters: Record<string, unknown>; Conditions: Record<string, unknown>; Resources: Record<string, { Type: string; Condition?: string; DependsOn?: string }>; Outputs: Record<string, { Condition?: string }> };
    const names = new Set([...Object.keys(template.Parameters), ...Object.keys(template.Resources), "AWS::Partition", "AWS::AccountId", "AWS::Region", "AWS::StackName"]);
    const problems: string[] = [];
    const walk = (value: unknown, where: string) => {
      if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${where}[${i}]`));
      if (!value || typeof value !== "object") return;
      for (const [key, inner] of Object.entries(value)) {
        if (key === "Ref" && !names.has(inner as string)) problems.push(`${where}: Ref ${String(inner)}`);
        if (key === "Fn::GetAtt" && !(String((inner as string[])[0]) in template.Resources)) problems.push(`${where}: GetAtt ${String(inner)}`);
        if (key === "Condition" && typeof inner === "string" && !(inner in template.Conditions)) problems.push(`${where}: Condition ${inner}`);
        if (key === "Fn::Sub") {
          const [text, vars] = Array.isArray(inner) ? (inner as [string, Record<string, unknown>]) : [inner as string, {}];
          for (const [, name] of text.matchAll(/\$\{([^}!]+)\}/g)) if (!names.has(name!) && !(name! in vars)) problems.push(`${where}: Sub \${${name}}`);
        }
        walk(inner, `${where}.${key}`);
      }
    };
    walk(template, "template");
    expect(problems).toEqual([]);
    for (const [name, resource] of Object.entries(template.Resources)) {
      expect(resource.Type, name).toMatch(/^AWS::(IAM|S3|EC2)::[A-Za-z]+$/);
      if (resource.Condition) expect(template.Conditions, name).toHaveProperty(resource.Condition);
      if (resource.DependsOn) expect(template.Resources, name).toHaveProperty(resource.DependsOn);
    }
    // A Ref to a resource that may not exist is only in an output under the same condition.
    for (const [name, output] of Object.entries(template.Outputs)) if (output.Condition) expect(template.Conditions, name).toHaveProperty(output.Condition);
  });

  it("the Terraform module's braces and brackets balance, and every resource it refers to is declared", () => {
    for (const [path, text] of Object.entries(setupFiles())) {
      if (!path.endsWith(".tf")) continue;
      const stripped = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/#.*$/gm, "");
      expect([...stripped.matchAll(/\{/g)].length, path).toBe([...stripped.matchAll(/\}/g)].length);
      expect([...stripped.matchAll(/\[/g)].length, path).toBe([...stripped.matchAll(/\]/g)].length);
    }
    const all = Object.entries(setupFiles())
      .filter(([p]) => p.endsWith(".tf"))
      .map(([, t]) => t)
      .join("\n");
    const declared = new Set([...all.matchAll(/^(?:resource|data) "([a-z0-9_]+)" "([a-z0-9_]+)"/gm)].map((m) => `${m[1]}.${m[2]}`));
    const variables = new Set([...all.matchAll(/^variable "([a-z0-9_]+)"/gm)].map((m) => m[1]!));
    for (const [, type, name] of all.matchAll(/\b(aws_[a-z0-9_]+)\.([a-z0-9_]+)\b/g)) expect(declared.has(`${type}.${name}`), `${type}.${name}`).toBe(true);
    for (const [, type, name] of all.matchAll(/\bdata\.([a-z0-9_]+)\.([a-z0-9_]+)\b/g)) expect(declared.has(`${type}.${name}`), `data.${type}.${name}`).toBe(true);
    for (const [, name] of all.matchAll(/\bvar\.([a-z0-9_]+)/g)) expect(variables.has(name!), `var.${name}`).toBe(true);
  });

  it("keyless: both trust the issuer as an OIDC provider, pinning the audience and the user's subject, and nothing else", () => {
    const template = cloudFormationTemplate() as { Resources: { HangarRole: { Properties: { AssumeRolePolicyDocument: { "Fn::If": [string, { "Fn::Sub": [string, unknown] }, unknown] } } }; OidcProvider: { Properties: { ClientIdList: string[] } } } };
    const [condition, keyless] = template.Resources.HangarRole.Properties.AssumeRolePolicyDocument["Fn::If"];
    expect(condition).toBe("Keyless");
    const filled = keyless["Fn::Sub"][0].replaceAll("${Federated}", "arn:aws:iam::1:oidc-provider/hangar.example.com").replaceAll("${Host}", "hangar.example.com").replaceAll("${ExternalId}", "hangar-0123456789abcdef");
    const expected = webIdentityTrust({ federated: "arn:aws:iam::1:oidc-provider/hangar.example.com", host: "hangar.example.com", externalId: "hangar-0123456789abcdef" });
    expect(JSON.parse(filled)).toEqual(expected);
    expect(expected.Statement[0]!.Condition.StringEquals).toEqual({ "hangar.example.com:aud": "sts.amazonaws.com", "hangar.example.com:sub": "provider:hangar-0123456789abcdef" });
    expect(template.Resources.OidcProvider.Properties.ClientIdList).toEqual(["sts.amazonaws.com"]);
    const main = setupFiles()["deploy/terraform/hangar-aws/main.tf"]!;
    expect(main).toContain('"${local.oidc_host}:sub": "provider:${var.external_id}"');
    expect(main).toContain('"${local.oidc_host}:aud": "sts.amazonaws.com"');
    expect(main).toContain('client_id_list = ["sts.amazonaws.com"]');
    const link = new URL(quickCreateLink({ region: "eu-central-1", templateUrl: "https://bucket.s3.amazonaws.com/hangar-aws.json", externalId: "hangar-0123456789abcdef", oidcIssuer: "https://hangar.example.com" }));
    expect(new URLSearchParams(link.hash.slice(link.hash.indexOf("?") + 1)).get("param_OidcIssuer")).toBe("https://hangar.example.com");
  });

  it("a Quick-Create link fills in the ExternalId and the trusted principal", () => {
    const link = new URL(quickCreateLink({ region: "eu-central-1", templateUrl: "https://bucket.s3.amazonaws.com/hangar-aws.json", externalId: "hx-0123456789abcdef", trustedPrincipalArn: "arn:aws:iam::111122223333:user/hangar-broker" }));
    expect(link.host).toBe("eu-central-1.console.aws.amazon.com");
    const params = new URLSearchParams(link.hash.slice(link.hash.indexOf("?") + 1));
    expect(link.hash.startsWith("#/stacks/quickcreate?")).toBe(true);
    expect(Object.fromEntries(params)).toEqual({ templateURL: "https://bucket.s3.amazonaws.com/hangar-aws.json", stackName: "hangar", param_ExternalId: "hx-0123456789abcdef", param_TrustedPrincipalArn: "arn:aws:iam::111122223333:user/hangar-broker" });
  });
});
