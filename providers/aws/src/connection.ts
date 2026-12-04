import { awsClient, isAwsError, type AwsClientOptions } from "@hangar/aws";
import { awsApi, roleCredentials, type CredentialSource } from "./api.ts";
import { checkBucket, createBucket, partitionOf } from "./bucket.ts";
import { simulationPlan, UNSCOPED_NOTE } from "./permissions.ts";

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
  credentials: CredentialSource;
  /** The transport (the broker's outbound guard) and endpoint overrides (a fake's). */
  client?: Pick<AwsClientOptions, "transport" | "endpoints">;
  snapshotBucket?: string | undefined;
  createBucket?: boolean;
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
  const base = awsClient({ ...options.client, region: options.region, credentials: options.credentials, backoffMs: [] });
  try {
    await awsApi(base).callerIdentity();
    checks.push({ name: "signs in", ok: true, message: "AWS accepted the credentials" });
  } catch (error) {
    checks.push({ name: "signs in", ok: false, message: isAwsError(error) ? `AWS refused the credentials (${error.code})` : "AWS could not be reached" });
    return checks;
  }

  const credentials = roleCredentials({ base: options.credentials, region: options.region, roleArn: options.roleArn, externalId: options.externalId, sessionName: "hangar-test", client: options.client ?? {}, now });
  const role = awsApi(awsClient({ ...options.client, region: options.region, credentials, backoffMs: [] }));
  let account: string;
  try {
    account = (await role.callerIdentity()).account;
    checks.push({ name: "assumes the role", ok: true, message: "Assumed the role with this provider's ExternalId" });
  } catch (error) {
    const refused = isAwsError(error, "AccessDenied");
    checks.push({ name: "assumes the role", ok: false, message: refused ? "AWS refused to let these credentials assume the role: its trust policy must name them and require this provider's ExternalId" : `the role could not be assumed (${code(error)})` });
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

  if (options.snapshotBucket) {
    const bucketOptions = { client: awsClient({ ...options.client, region: options.region, credentials, backoffMs: [] }), region: options.region, bucket: options.snapshotBucket, pathStyle: !!options.client?.endpoints?.s3 };
    const result = options.createBucket ? await createBucket(bucketOptions) : await checkBucket(bucketOptions);
    checks.push(result.ok ? { name: "snapshot bucket", ok: true, message: options.createBucket ? "Made the bucket (public access blocked, encrypted, TLS only) and wrote, read and deleted a test object" : "Wrote, read and deleted a test object" } : { name: "snapshot bucket", ok: false, message: `the bucket failed at ${result.step}: ${result.reason}` });
  }
  return checks;
}
