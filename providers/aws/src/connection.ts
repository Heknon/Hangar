import { awsClient, isAwsError, type AwsClientOptions } from "@hangar/aws";
import { isIP } from "node:net";
import { awsApi, roleCredentials, type CredentialSource, WEB_IDENTITY_AUDIENCE, webIdentityCredentials, webIdentitySubject } from "./api.ts";
import { checkBucket, createBucket, partitionOf } from "./bucket.ts";
import { MANAGED_TAG, simulationPlan, SPOT_ROLE, UNSCOPED_NOTE } from "./permissions.ts";

export interface ConnectionCheck {
  name: string;
  ok: boolean;
  message: string;
  warning?: boolean;
}

export interface ConnectionOptions {
  region: string;
  roleArn: string;
  externalId: string;
  /** The base credentials the role is assumed with (the user's access key, or the broker's own identity). */
  credentials?: CredentialSource;
  /** Keyless instead: the broker's identity issuer and a token from it for AWS (AssumeRoleWithWebIdentity). */
  webIdentity?: { issuer: string; token: () => Promise<string> };
  /** The transport (the broker's outbound guard) and endpoint overrides (a fake's). */
  client?: Pick<AwsClientOptions, "transport" | "endpoints">;
  snapshotBucket?: string | undefined;
  createBucket?: boolean;
  /** The provider's subnets and security groups; empty, the region's default subnets and their VPC's default group. */
  subnetIds?: readonly string[];
  securityGroupIds?: readonly string[];
  /** The provider's capacity uses spot: the test checks the account has EC2 Spot's service-linked role. */
  spot?: boolean;
  now?: () => number;
}

const code = (error: unknown) => (isAwsError(error) ? error.code : "unreachable");

/**
 * The connection test (next.md section 9, "AWS"): the base credentials sign in, the role can be assumed with the
 * provider's ExternalId, IAM's policy simulator finds every listed permission (or names the missing ones), and the
 * snapshot bucket works. Messages carry AWS's error code, never its text, an account id or an ARN.
 */
export async function testConnection(options: ConnectionOptions): Promise<ConnectionCheck[]> {
  const checks: ConnectionCheck[] = [];
  const now = options.now ?? Date.now;
  let credentials: CredentialSource;
  if (options.webIdentity) {
    const { issuer, token } = options.webIdentity;
    const unreachable = notPublic(issuer);
    if (unreachable) checks.push({ name: "identity issuer", ok: false, warning: true, message: `AWS fetches ${issuer}/.well-known/openid-configuration and its keys itself, so the issuer must be public https; ${unreachable}. Set the broker's identityIssuer (or publicUrl) to a public https URL, or sign in with an access key.` });
    try {
      await token();
      checks.push({ name: "signs in", ok: true, message: "Hangar's identity issuer gave a token for AWS: no AWS key is stored" });
    } catch {
      checks.push({ name: "signs in", ok: false, message: "Hangar's identity issuer could not sign a token" });
      return checks;
    }
    credentials = webIdentityCredentials({ token, region: options.region, roleArn: options.roleArn, sessionName: "hangar-test", client: options.client ?? {}, now });
  } else {
    if (!options.credentials) return [{ name: "signs in", ok: false, message: "no credentials to sign in with" }];
    const base = awsClient({ ...options.client, region: options.region, credentials: options.credentials, backoffMs: [] });
    try {
      await awsApi(base).callerIdentity();
      checks.push({ name: "signs in", ok: true, message: "AWS accepted the credentials" });
    } catch (error) {
      checks.push({ name: "signs in", ok: false, message: isAwsError(error) ? `AWS refused the credentials (${error.code})` : "AWS could not be reached" });
      return checks;
    }
    credentials = roleCredentials({ base: options.credentials, region: options.region, roleArn: options.roleArn, externalId: options.externalId, sessionName: "hangar-test", client: options.client ?? {}, now });
  }

  const role = awsApi(awsClient({ ...options.client, region: options.region, credentials, backoffMs: [] }));
  let account: string;
  try {
    account = (await role.callerIdentity()).account;
    checks.push({ name: "assumes the role", ok: true, message: options.webIdentity ? "Assumed the role with Hangar's identity token" : "Assumed the role with this provider's ExternalId" });
  } catch (error) {
    checks.push({ name: "assumes the role", ok: false, message: options.webIdentity ? webIdentityRefusal(error, options.webIdentity.issuer, options.externalId) : isAwsError(error, "AccessDenied") ? "AWS refused to let these credentials assume the role: its trust policy must name them and require this provider's ExternalId" : `the role could not be assumed (${code(error)})` });
    return checks;
  }

  try {
    const plan = simulationPlan({ partition: partitionOf(options.region), account, region: options.region, roleArn: options.roleArn, bucket: options.snapshotBucket, createBucket: options.createBucket ?? false });
    const missing = new Map<string, { need: string; actions: Set<string> }>();
    for (const question of plan) {
      const decisions = await role.simulate(options.roleArn, question.actions, question.context, question.resource);
      for (const action of question.actions) {
        if (decisions.get(action) === "allowed") continue;
        const entry = missing.get(question.permission.name) ?? { need: question.permission.need, actions: new Set<string>() };
        entry.actions.add(action);
        missing.set(question.permission.name, entry);
      }
    }
    const required = [...missing].filter(([, m]) => m.need === "required");
    const optional = [...missing].filter(([, m]) => m.need !== "required");
    const list = (entries: typeof required) => entries.map(([name, m]) => `${name} (${[...m.actions].join(", ")})`).join("; ");
    checks.push(required.length ? { name: "permissions", ok: false, message: `the role is missing: ${list(required)}` } : { name: "permissions", ok: true, message: "The role has every permission Hangar needs" });
    if (optional.length) checks.push({ name: "optional permissions", ok: false, warning: true, message: `without these, some features are off: ${list(optional)}` });
  } catch (error) {
    checks.push({ name: "permissions", ok: false, warning: true, message: isAwsError(error, "AccessDenied") ? "the role may not run IAM's policy simulator (iam:SimulatePrincipalPolicy), so its permissions were not checked" : `IAM's policy simulator did not answer (${code(error)})` });
  }
  checks.push({ name: "what cannot be scoped", ok: true, message: UNSCOPED_NOTE });
  checks.push(await networkCheck(role, options, account));

  if (options.spot) {
    const make = `set create_spot_role = true (CreateSpotRole=true) in the setup, or run once: aws iam create-service-linked-role --aws-service-name ${SPOT_ROLE.service}`;
    try {
      checks.push((await role.roleExists(SPOT_ROLE.name)) ? { name: "spot role", ok: true, message: `The account has EC2 Spot's service-linked role (${SPOT_ROLE.name})` } : { name: "spot role", ok: false, warning: true, message: `spot launches will fail until the account has EC2 Spot's service-linked role (${SPOT_ROLE.name}): ${make}` });
    } catch (error) {
      checks.push({ name: "spot role", ok: false, warning: true, message: `could not check for EC2 Spot's service-linked role (${code(error)}). Spot launches need ${SPOT_ROLE.name}; if the account has never run a spot instance, ${make}` });
    }
  }

  if (options.snapshotBucket) {
    const bucketOptions = { client: awsClient({ ...options.client, region: options.region, credentials, backoffMs: [] }), region: options.region, bucket: options.snapshotBucket, pathStyle: !!options.client?.endpoints?.s3 };
    const result = options.createBucket ? await createBucket(bucketOptions) : await checkBucket(bucketOptions);
    checks.push(result.ok ? { name: "snapshot bucket", ok: true, message: options.createBucket ? "Made the bucket (public access blocked, encrypted, TLS only) and wrote, read and deleted a test object" : "Wrote, read and deleted a test object" } : { name: "snapshot bucket", ok: false, message: `the bucket failed at ${result.step}: ${result.reason}` });
  }
  return checks;
}

/**
 * The subnets and security groups a launch uses (the default VPC's when none are set): the role launches only into
 * ones tagged hangar-managed=true or listed in the setup (permissions.ts, LaunchInto*). An untagged one is asked of
 * the policy simulator on its own ARN; one the role may not use fails the test, since every launch would.
 */
async function networkCheck(role: ReturnType<typeof awsApi>, options: ConnectionOptions, account: string): Promise<ConnectionCheck> {
  const named = !!(options.subnetIds?.length || options.securityGroupIds?.length);
  const whose = named ? "" : " (the default VPC's, since no subnets or security groups are set)";
  const fix = `List them in the setup (subnet_ids and security_group_ids in Terraform, SubnetIds and SecurityGroupIds in CloudFormation), or tag them ${MANAGED_TAG}=true`;
  let network: Awaited<ReturnType<typeof role.network>>;
  try {
    network = await role.network(options.subnetIds ?? [], options.securityGroupIds ?? []);
  } catch (error) {
    return { name: "network", ok: false, warning: true, message: `the subnets and security groups could not be read (${code(error)}), so whether the role may launch into them was not checked` };
  }
  if (!network.subnets.length) return { name: "network", ok: false, message: named ? "none of the subnets set was found in this region" : "this region has no default VPC: set the provider's Subnets and Security groups" };
  const all = [...network.subnets.map((s) => ({ kind: "subnet", id: s.id, tags: s.tags })), ...network.groups.map((g) => ({ kind: "security-group", id: g.id, tags: g.tags }))];
  const untagged = all.filter((r) => r.tags[MANAGED_TAG] !== "true");
  const refused: string[] = [];
  const unchecked: string[] = [];
  for (const r of untagged) {
    try {
      const decision = (await role.simulate(options.roleArn, ["ec2:RunInstances"], {}, `arn:${partitionOf(options.region)}:ec2:${options.region}:${account}:${r.kind}/${r.id}`)).get("ec2:RunInstances");
      if (decision !== "allowed") refused.push(r.id);
    } catch {
      unchecked.push(r.id);
    }
  }
  if (refused.length) return { name: "network", ok: false, message: `the role may not launch into ${refused.join(", ")}${whose}: not tagged ${MANAGED_TAG}=true and not listed in the setup, so every launch would be refused. ${fix}` };
  if (unchecked.length) return { name: "network", ok: false, warning: true, message: `${unchecked.join(", ")}${whose} are not tagged ${MANAGED_TAG}=true; unless the setup lists them, every launch will be refused. ${fix}` };
  return { name: "network", ok: true, message: `Launches go into ${network.subnets.length} subnet(s) and ${network.groups.length} security group(s)${whose}, each tagged ${MANAGED_TAG}=true or listed in the setup` };
}

/** Why AWS could not fetch the issuer's keys, or undefined when it is public https. */
export function notPublic(issuer: string): string | undefined {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return "it is not a URL";
  }
  if (url.protocol !== "https:") return `it is served over ${url.protocol.replace(":", "")}`;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // Names that never resolve on the internet: single labels, mDNS, and the TLDs RFC 6761 and ICANN reserve.
  if (host === "localhost" || !host.includes(".") || /\.(localhost|local|internal|test|invalid|example|home\.arpa)$/.test(host)) return "its host is not a public name";
  const v = isIP(host);
  if (v === 4 && /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(host)) return "its address is private";
  if (v === 6 && /^(::1$|f[cd]|fe[89ab])/.test(host)) return "its address is private";
  return undefined;
}

/** AWS's refusal of a keyless sign-in, in words that say what to fix (never AWS's own text). */
function webIdentityRefusal(error: unknown, issuer: string, externalId: string): string {
  const host = issuer.replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (isAwsError(error, "InvalidIdentityToken")) {
    const unreachable = notPublic(issuer);
    return unreachable
      ? `AWS could not check Hangar's token: it fetches the issuer's keys from ${issuer}, but ${unreachable} (InvalidIdentityToken)`
      : `AWS did not accept Hangar's token (InvalidIdentityToken): the account needs an IAM OIDC provider for ${host} with the audience ${WEB_IDENTITY_AUDIENCE}, and AWS must be able to fetch ${issuer}/.well-known/openid-configuration`;
  }
  if (isAwsError(error, "ExpiredTokenException")) return "AWS found Hangar's token expired (ExpiredTokenException): check the broker's clock";
  if (isAwsError(error, "AccessDenied")) return `AWS refused to let Hangar's token assume the role: its trust policy must trust the OIDC provider ${host} and require the audience ${WEB_IDENTITY_AUDIENCE} and the subject ${webIdentitySubject(externalId)}`;
  return `the role could not be assumed (${code(error)})`;
}
