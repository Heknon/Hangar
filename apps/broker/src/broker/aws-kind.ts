import { createHmac } from "node:crypto";
import { AwsAuth, AwsProviderSettings, HangarError, type ProviderKindView } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { AwsCredentials, Transport } from "@hangar/aws";
import { AWS_PERMISSIONS, type AwsConfigInput, awsProvider, BUCKET_NAME, roleCredentials, testConnection, UNSCOPED_NOTE } from "@hangar/provider-aws";
import { quickCreateLink } from "@hangar/provider-aws/setup";
import { allowList, checkedRequest } from "./outbound.ts";
import type { KindContext, KindDefinition, ProviderKindDefinition } from "./provider-kinds.ts";
import type { ProviderAuthRow, ProviderRow, ProviderSettingsRow } from "./store.ts";

/**
 * The `aws` kind (next.md section 9, "AWS"): environments on EC2 in the user's own account, reached through a role
 * the broker assumes with an ExternalId it mints for that user. The base credentials are the user's access key
 * (stored encrypted, like every provider credential) or the broker's own AWS identity where the operator set one
 * up; either is only ever used to assume the role. Every AWS call goes through the outbound guard.
 */

export interface AwsKindOptions {
  /** Service endpoints instead of AWS's (tests: a fake's); default broker.yaml's `userProviders.aws.endpoints`. */
  endpoints?: Record<string, string>;
  /** Non-public addresses the calls may reach (tests: the fake's loopback); default broker.yaml's. */
  allowPrivate?: string[];
  /** The broker's own AWS identity; default the variables broker.yaml names. */
  brokerCredentials?: () => AwsCredentials | undefined;
  /** How often providers poll and how long they wait (tests: a fake's milliseconds), and whether they read live prices. */
  tuning?: Partial<Pick<AwsConfigInput, "pollMs" | "bootTimeoutMs" | "commandTimeoutMs" | "detachTimeoutMs">> & { livePricing?: false };
}

type Settings = AwsProviderSettings;
const settingsOf = (row: Pick<KindDefinition, "settings">) => row.settings as unknown as Settings;

/** The ExternalId a user's role must require: the broker's, bound to that user, so no one else's provider can use the role. */
export function externalIdFor(owner: string, ctx: Pick<KindContext, "secret">): string {
  return `hangar-${createHmac("sha256", ctx.secret("aws-external-id")).update(owner).digest("hex").slice(0, 32)}`;
}

export function awsKind(options: AwsKindOptions = {}): ProviderKindDefinition {
  const { livePricing, ...tuning } = options.tuning ?? {};
  const config = (ctx: KindContext) => ctx.config.userProviders.aws;
  const endpoints = (ctx: KindContext) => options.endpoints ?? config(ctx).endpoints;
  /** The outbound guard as the AWS client's transport: the address checked is the one dialled, no redirects. */
  const transport = (ctx: KindContext): Transport => {
    const allow = allowList(options.allowPrivate ?? config(ctx).allowPrivate);
    return async (url, request) =>
      checkedRequest(url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}), allow, timeoutMs: request.timeoutMs, deadlineMs: request.timeoutMs * 2, maxBytes: 8 * 1024 * 1024 });
  };
  const client = (ctx: KindContext) => ({ transport: transport(ctx), endpoints: endpoints(ctx) });
  const brokerIdentity = (ctx: KindContext): AwsCredentials | undefined => {
    if (options.brokerCredentials) return options.brokerCredentials();
    const c = config(ctx);
    const accessKeyId = process.env[c.accessKeyIdEnv];
    const secretAccessKey = process.env[c.secretAccessKeyEnv];
    const sessionToken = process.env[c.sessionTokenEnv];
    return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } : undefined;
  };
  const base = (auth: ProviderAuthRow, ctx: KindContext) => {
    const a = auth as AwsAuth;
    if (a.method === "accessKey") return () => ({ accessKeyId: a.accessKeyId, secretAccessKey: a.secretAccessKey });
    return () => {
      const identity = brokerIdentity(ctx);
      if (!identity) throw new HangarError("backend_unavailable", "this broker's own AWS identity is no longer set up; give the provider an access key");
      return identity;
    };
  };
  /** Each provider's own name in the account (tags, the Parameter Store path), so two never touch each other's. */
  const prefixOf = (row: Partial<Pick<ProviderRow, "owner" | "name">>, ctx: KindContext) =>
    `h${createHmac("sha256", ctx.secret("aws-provider-prefix")).update(`${row.owner ?? ""}\0${row.name ?? ""}`).digest("hex").slice(0, 12)}`;

  const view = (ctx: KindContext | undefined, externalId: string | undefined): ProviderKindView => {
    const principal = (ctx && config(ctx).principalArn) || "arn:aws:iam::<your account>:user/hangar-broker";
    const templateUrl = ctx && config(ctx).templateUrl;
    return {
      kind: "aws",
      label: "AWS",
      description:
        "EC2 in your own AWS account: one instance per environment, with an encrypted data volume that survives pauses. Spot capacity, hibernation, disk snapshots and forks. Hangar assumes a role you create, limited to resources tagged hangar-managed=true.",
      fields: [
        {
          key: "auth.method",
          label: "Sign in with",
          type: "choice",
          default: "accessKey",
          options: [
            { value: "accessKey", label: "An access key", hint: "An IAM user whose only permission is to assume the role" },
            { value: "broker", label: "This broker's AWS identity", hint: "Where the operator gave the broker one; nothing to paste" },
          ],
        },
        { key: "auth.accessKeyId", label: "Access key ID", type: "text", required: true, code: true, when: { key: "auth.method", in: ["accessKey"] }, pattern: { regex: "^[A-Z0-9]{16,128}$", message: "An access key ID, like AKIA..." }, placeholder: "AKIA…" },
        { key: "auth.secretAccessKey", label: "Secret access key", type: "secret", required: true, code: true, when: { key: "auth.method", in: ["accessKey"] } },
        {
          key: "roleArn",
          label: "Role ARN",
          type: "text",
          required: true,
          code: true,
          pattern: { regex: "^arn:aws[a-z-]*:iam::\\d{12}:role/[\\w+=,.@/-]{1,512}$", message: "A role ARN, like arn:aws:iam::123456789012:role/hangar" },
          hint: "The setup's role_arn (RoleArn) output",
          placeholder: "arn:aws:iam::123456789012:role/hangar",
        },
        { key: "externalId", label: "External ID", type: "text", required: true, code: true, ...(externalId ? { default: externalId } : {}), hint: "Hangar's, for you: the role must require it. Filled in; leave it as it is." },
        { key: "region", label: "Region", type: "text", required: true, code: true, pattern: { regex: "^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\\d$", message: "An AWS region, like eu-central-1" }, placeholder: "eu-central-1" },
        {
          key: "capacity",
          label: "Capacity",
          type: "choice",
          default: "on-demand",
          options: [
            { value: "on-demand", label: "On demand" },
            { value: "spot", label: "Spot", hint: "Cheaper; AWS may reclaim the instance (the disk stays)" },
            { value: "spot-with-fallback", label: "Spot, else on demand" },
          ],
        },
        { key: "snapshotBucket", label: "Snapshot bucket", type: "text", code: true, pattern: { regex: BUCKET_NAME.source, message: "An S3 bucket name: lowercase letters, digits and dashes" }, hint: "Optional: snapshots of this provider's environments stay in your account", placeholder: "my-hangar-snapshots" },
        { key: "createBucket", label: "Make the bucket", type: "boolean", hint: "The connection test makes it: public access blocked, encrypted, TLS only" },
        { key: "instanceProfile", label: "Instance profile", type: "text", code: true, advanced: true, default: "hangar-instance", hint: "The setup's instance_profile output" },
        { key: "subnetIds", label: "Subnets", type: "list", code: true, advanced: true, hint: "Empty: the region's default VPC", placeholder: "subnet-0abc…, subnet-0def…" },
        { key: "securityGroupIds", label: "Security groups", type: "list", code: true, advanced: true, hint: "Empty: the VPC's default group. The broker must reach the instances' published ports." },
        {
          key: "address",
          label: "Address",
          type: "choice",
          default: "public",
          advanced: true,
          options: [
            { value: "public", label: "Public" },
            { value: "private", label: "Private", hint: "The broker reaches the VPC (a VPN, peering)" },
          ],
        },
        { key: "imageId", label: "AMI", type: "text", code: true, advanced: true, hint: "Empty: the current Ubuntu 24.04", placeholder: "ami-0abc…" },
      ],
      setup: {
        title: "Create a role for Hangar",
        defaults: { region: "eu-central-1", ...(externalId ? { externalId } : {}) },
        steps: [
          {
            text: "Hangar works in your account through a role it assumes, never your own sign-in. The role trusts one principal and requires your ExternalId, {{externalId}}, so no one else's Hangar provider can use it. Everything it may change is limited to resources tagged hangar-managed=true.",
          },
          templateUrl && externalId
            ? { text: "Quickest: open CloudFormation with everything filled in, and create the stack.", code: quickCreateLink({ region: "eu-central-1", templateUrl, externalId, ...(ctx && config(ctx).principalArn ? { trustedPrincipalArn: config(ctx).principalArn! } : {}) }), copy: "Copy link" }
            : { text: "With CloudFormation: create a stack from Hangar's template (deploy/cloudformation/hangar-aws/template.json), with ExternalId {{externalId}}." },
          {
            text: "Or with Terraform: the hangar-aws module makes the same role, the instances' profile and, optionally, the snapshot bucket and a network.",
            code: `module "hangar_aws" {\n  source                = "github.com/heknon/hangar//deploy/terraform/hangar-aws"\n  trusted_principal_arn = "${principal}"\n  external_id           = "{{externalId}}"\n  # snapshot_bucket     = "my-hangar-snapshots"\n  # create_bucket       = true\n}`,
            copy: "Copy Terraform",
          },
          {
            text: "Signing in with an access key: make an IAM user whose only permission is to assume the role, and an access key for it.",
            code: `aws iam create-user --user-name hangar-broker\naws iam put-user-policy --user-name hangar-broker --policy-name assume-hangar --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"arn:aws:iam::*:role/hangar"}]}'\naws iam create-access-key --user-name hangar-broker`,
            copy: "Copy commands",
          },
          { text: "Paste the role ARN here, choose the region environments run in, and test the connection: it assumes the role and checks every permission with IAM's policy simulator." },
        ],
        note: `${UNSCOPED_NOTE} Signing in through IAM Identity Center is not offered: its credentials last hours and a person would have to sign in again.`,
      },
      permissions: AWS_PERMISSIONS.map(({ creates: _creates, ...permission }) => permission),
    };
  };

  return {
    view: view(undefined, undefined),
    viewFor: (owner, ctx) => view(ctx, externalIdFor(owner, ctx)),
    define(input, given, ctx, owner) {
      const s = parseOrThrow(AwsProviderSettings, { instanceProfile: "hangar-instance", ...input }, "provider");
      if (!given) throw new HangarError("invalid_spec", "a provider needs credentials (auth)", { path: "auth" });
      const auth = parseOrThrow(AwsAuth, given, "auth");
      if (auth.method === "broker" && !brokerIdentity(ctx)) throw new HangarError("invalid_spec", "this broker has no AWS identity of its own; sign in with an access key", { path: "auth.method" });
      // The confused-deputy guard: a role made for one user's ExternalId serves only that user's providers.
      if (s.externalId !== externalIdFor(owner, ctx)) throw new HangarError("invalid_spec", "the External ID must be the one Hangar gave you (the setup steps show it); the role must require it", { path: "externalId" });
      if (s.snapshotBucket && !BUCKET_NAME.test(s.snapshotBucket)) throw new HangarError("invalid_spec", "the bucket name must be lowercase letters, digits and dashes", { path: "snapshotBucket" });
      if (s.createBucket && !s.snapshotBucket) throw new HangarError("invalid_spec", "name the bucket to make", { path: "snapshotBucket" });
      const settings: ProviderSettingsRow = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
      return { settings, auth: auth as unknown as ProviderAuthRow };
    },
    identity(row) {
      const s = settingsOf(row);
      const arn = /^arn:[^:]+:iam::(\d{12}):role\/(.+)$/.exec(s.roleArn ?? "");
      return [row.owner, row.name, s.roleArn, arn?.[1], arn?.[2], s.externalId, s.snapshotBucket, s.instanceProfile, ...(s.subnetIds ?? []), ...(s.securityGroupIds ?? [])].filter((v): v is string => typeof v === "string" && v.length > 0);
    },
    async test(definition, ctx) {
      const s = settingsOf(definition);
      const checks = await testConnection({ region: s.region, roleArn: s.roleArn, externalId: s.externalId, credentials: base(definition.auth, ctx), client: client(ctx), snapshotBucket: s.snapshotBucket, createBucket: s.createBucket, now: ctx.now });
      return { ok: checks.every((check) => check.ok || check.warning), testedAt: new Date(ctx.now()).toISOString(), checks };
    },
    provider(row, ctx) {
      const s = settingsOf(row);
      return awsProvider(
        {
          region: s.region,
          roleArn: s.roleArn,
          externalId: s.externalId,
          instanceProfile: s.instanceProfile,
          subnetIds: s.subnetIds ?? [],
          securityGroupIds: s.securityGroupIds ?? [],
          capacity: s.capacity,
          address: s.address,
          ...(s.imageId ? { imageId: s.imageId } : {}),
          namePrefix: prefixOf(row, ctx),
          bundleImage: ctx.config.userProviders.bundleImage,
          endpoints: endpoints(ctx),
          ...tuning,
        },
        { name: "aws", credentials: base(row.auth, ctx), transport: transport(ctx), tagKey: ctx.secret("aws-tags"), now: ctx.now, logger: ctx.logger, ...(livePricing === false ? { livePricing } : {}) },
      );
    },
    async snapshotBucket(row, ctx) {
      const s = settingsOf(row);
      if (!s.snapshotBucket) return undefined;
      const credentials = await roleCredentials({ base: base(row.auth, ctx), region: s.region, roleArn: s.roleArn, externalId: s.externalId, sessionName: "hangar-snapshots", client: client(ctx), now: ctx.now })();
      const s3 = endpoints(ctx).s3;
      return { endpoint: s3 ?? `https://s3.${s.region}.amazonaws.com`, region: s.region, bucket: s.snapshotBucket, prefix: "hangar/snapshots/", forcePathStyle: !!s3, credentials: () => credentials };
    },
  };
}
