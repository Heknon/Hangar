import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUCKET_LIFECYCLE_DAYS, bucketPolicy } from "./bucket.ts";
import { WEB_IDENTITY_AUDIENCE, webIdentitySubject } from "./api.ts";
import { AWS_PERMISSIONS, INSTANCE_POLICY, MANAGED_TAG, rolePolicy, UNSCOPED_NOTE } from "./permissions.ts";

/**
 * The setup artifacts for an AWS account (next.md section 9, "AWS"), generated from AWS_PERMISSIONS: the Terraform
 * module `hangar-aws` and a CloudFormation template of the same resources, in deploy/. Both make:
 *
 * - the role Hangar assumes, with exactly the listed actions, every change scoped to resources tagged
 *   hangar-managed=true. Keyless (recommended): it trusts the broker's workload identity issuer as an IAM OIDC
 *   provider (made here unless the account has one for that URL), pinning the audience and the subject
 *   `provider:<ExternalId>`. Otherwise it trusts one principal and requires the ExternalId;
 * - the instance role and profile (SSM's managed policy only), so an instance's agent registers;
 * - optionally the snapshot bucket (Block Public Access, SSE-S3, TLS only, the lifecycle rule in bucket.ts);
 * - optionally a network: a VPC with one public subnet per listed zone and a security group open to the broker.
 *
 * `bun run generate` writes them; setup.test.ts fails (and so `bun run check`) when the files on disk differ.
 */

const SOURCE = "providers/aws/src/permissions.ts";
const NOTICE = `Generated from ${SOURCE} by \`bun run generate\`. Do not edit: change the permission list instead.`;
/** The ports the broker dials on an instance: the container engine publishes each runtime on one in this range. */
export const PUBLISHED_PORTS = { from: 32768, to: 60999 } as const;
export const ROLE_NAME = "hangar";
export const INSTANCE_PROFILE = "hangar-instance";

/** Where each template puts its list of the subnets' and security groups' ARNs it was given. */
const LAUNCH_INTO = "${launch_into}";
/** An ARN per listed subnet and security group (ids are unique, so any partition and account), plus one that matches none. */
const listedArn = (kind: "subnet" | "security-group") => `arn:*:ec2:*:*:${kind}/`;

const policyFor = (partition: string, account: string, bucket?: string) => {
  const all = rolePolicy({ partition, account, launchInto: LAUNCH_INTO, ...(bucket ? { bucket } : {}) });
  const bucketSids = new Set(["SnapshotObjects", "SnapshotBucket"]);
  return {
    role: { ...all, Statement: all.Statement.filter((s) => !bucketSids.has(s.Sid)) },
    bucket: { ...all, Statement: all.Statement.filter((s) => bucketSids.has(s.Sid)) },
  };
};

/** JSON as HCL: an object constructor with quoted keys, which `jsonencode` turns back into the same JSON. */
const hcl = (value: unknown, indent = "  ") => JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);

/**
 * The keyless trust policy: AssumeRoleWithWebIdentity for tokens of the broker's issuer (`host`, the issuer URL
 * without https://) whose audience is AWS's and whose subject is this user's. The Terraform module, the
 * CloudFormation template and the fake AWS's tests all use this one, with their own placeholders or values.
 */
export function webIdentityTrust(values: { federated: string; host: string; externalId: string }) {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow" as const,
        Principal: { Federated: values.federated },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: { StringEquals: { [`${values.host}:aud`]: WEB_IDENTITY_AUDIENCE, [`${values.host}:sub`]: webIdentitySubject(values.externalId) } },
      },
    ],
  };
}

// ---- Terraform ----

function terraformModule(): Record<string, string> {
  const tf = policyFor("${local.partition}", "${local.account}", "${local.bucket}");
  const files: Record<string, string> = {};
  files["versions.tf"] = `# ${NOTICE}
terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.81"
    }
  }
}
`;
  files["variables.tf"] = `# ${NOTICE}

variable "oidc_issuer" {
  description = "Keyless sign-in (recommended): Hangar's identity issuer URL (https, public). The role trusts it as an IAM OIDC provider, pinning the audience and the subject provider:<external_id>. Empty: trusted_principal_arn with the ExternalId instead."
  type        = string
  default     = ""
  validation {
    condition     = var.oidc_issuer == "" || can(regex("^https://[^/]+(/[^/]+)*$", var.oidc_issuer))
    error_message = "The issuer must be an https URL without a trailing slash."
  }
}

variable "create_oidc_provider" {
  description = "With oidc_issuer: make the account's IAM OIDC provider for it. False when the account already has one for that URL (an account holds one per URL); it must list the audience ${WEB_IDENTITY_AUDIENCE}."
  type        = bool
  default     = true
}

variable "trusted_principal_arn" {
  description = "Without oidc_issuer: the IAM user or role whose keys the Hangar broker holds, the only principal that may assume the role."
  type        = string
  default     = ""
}

variable "external_id" {
  description = "The External ID Hangar showed you. Keyless, the token's subject is provider:<external_id>; with a key, AssumeRole must carry it."
  type        = string
  validation {
    condition     = length(var.external_id) >= 16
    error_message = "Use the ExternalId Hangar gave you."
  }
}

variable "role_name" {
  description = "The role Hangar assumes. Its permission to check itself is limited to roles named hangar*."
  type        = string
  default     = "${ROLE_NAME}"
  validation {
    condition     = startswith(var.role_name, "hangar")
    error_message = "The role's name must start with hangar."
  }
}

variable "instance_profile_name" {
  description = "The instance role and profile environments' instances get. The role may pass only roles named hangar-instance*."
  type        = string
  default     = "${INSTANCE_PROFILE}"
  validation {
    condition     = startswith(var.instance_profile_name, "hangar-instance")
    error_message = "The name must start with hangar-instance."
  }
}

variable "snapshot_bucket" {
  description = "A bucket for snapshots (disks): empty for none. With create_bucket, made here; otherwise an existing one the role gets access to."
  type        = string
  default     = ""
}

variable "create_bucket" {
  description = "Make snapshot_bucket here, with public access blocked, default encryption, TLS only and the cleanup rule."
  type        = bool
  default     = false
}

variable "create_network" {
  description = "Make a VPC with a public subnet in each of zones and a security group, instead of using your own."
  type        = bool
  default     = false
}

variable "create_spot_role" {
  description = "Make EC2 Spot's service-linked role (AWSServiceRoleForEC2Spot), which spot launches need. Leave false when the account has it (one per account; making it twice fails)."
  type        = bool
  default     = false
}

variable "zones" {
  description = "With create_network: the availability zones to make a subnet in."
  type        = list(string)
  default     = []
}

variable "subnet_ids" {
  description = "Your own subnets Hangar may launch into (the provider's subnetIds). The ones create_network makes, and any tagged ${MANAGED_TAG}=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "security_group_ids" {
  description = "Your own security groups Hangar may launch with (the provider's securityGroupIds). The one create_network makes, and any tagged ${MANAGED_TAG}=true, need not be listed."
  type        = list(string)
  default     = []
}

variable "broker_cidrs" {
  description = "With create_network: the addresses the broker dials instances from (the security group opens ${PUBLISHED_PORTS.from}-${PUBLISHED_PORTS.to} to them)."
  type        = list(string)
  default     = []
}
`;
  files["main.tf"] = `# ${NOTICE}
#
# ${UNSCOPED_NOTE}

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  partition = data.aws_partition.current.partition
  account   = data.aws_caller_identity.current.account_id
  bucket    = var.snapshot_bucket
  keyless   = var.oidc_issuer != ""
  oidc_host = trimprefix(var.oidc_issuer, "https://")
  # The OIDC provider made here, or the account's own for that URL.
  oidc_provider_arn = try(aws_iam_openid_connect_provider.hangar[0].arn, "arn:\${local.partition}:iam::\${local.account}:oidc-provider/\${local.oidc_host}")
  # The subnets and security groups listed, as ARNs; the last matches none, so the list is never empty.
  launch_into = concat(
    [for id in var.subnet_ids : "${listedArn("subnet")}\${id}"],
    [for id in var.security_group_ids : "${listedArn("security-group")}\${id}"],
    ["${listedArn("subnet")}"],
  )
}

# ---- Keyless sign-in: the broker's identity issuer as an IAM OIDC provider ----

resource "aws_iam_openid_connect_provider" "hangar" {
  count          = local.keyless && var.create_oidc_provider ? 1 : 0
  url            = var.oidc_issuer
  client_id_list = ["${WEB_IDENTITY_AUDIENCE}"]
  tags           = { "${MANAGED_TAG}" = "true" }
}

# ---- The role Hangar assumes ----

resource "aws_iam_role" "hangar" {
  name = var.role_name
  assume_role_policy = local.keyless ? jsonencode(${hcl(webIdentityTrust({ federated: "${local.oidc_provider_arn}", host: "${local.oidc_host}", externalId: "${var.external_id}" }), "    ")}) : jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = var.trusted_principal_arn }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = var.external_id } }
    }]
  })
  tags = { "${MANAGED_TAG}" = "true" }
  lifecycle {
    precondition {
      condition     = local.keyless || var.trusted_principal_arn != ""
      error_message = "Set oidc_issuer (keyless, recommended) or trusted_principal_arn."
    }
  }
}

resource "aws_iam_role_policy" "hangar" {
  name = "hangar"
  role = aws_iam_role.hangar.id
  policy = jsonencode(${hcl(tf.role).replace(`"${LAUNCH_INTO}"`, "local.launch_into")})
}

resource "aws_iam_role_policy" "snapshot_bucket" {
  count = var.snapshot_bucket == "" ? 0 : 1
  name  = "hangar-snapshot-bucket"
  role  = aws_iam_role.hangar.id
  policy = jsonencode(${hcl(tf.bucket)})
}

# ---- The instances' role: the SSM agent registers, nothing else ----

resource "aws_iam_role" "instance" {
  name = var.instance_profile_name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
  tags = { "${MANAGED_TAG}" = "true" }
}

# Not AmazonSSMManagedInstanceCore: only what the SSM agent needs (no Parameter Store, no S3).
resource "aws_iam_role_policy" "instance" {
  name   = "hangar-instance"
  role   = aws_iam_role.instance.id
  policy = jsonencode(${hcl(INSTANCE_POLICY)})
}

resource "aws_iam_instance_profile" "instance" {
  name = var.instance_profile_name
  role = aws_iam_role.instance.name
}

# ---- The snapshot bucket ----

resource "aws_s3_bucket" "snapshots" {
  count  = var.create_bucket && var.snapshot_bucket != "" ? 1 : 0
  bucket = var.snapshot_bucket
  tags   = { "${MANAGED_TAG}" = "true" }
}

resource "aws_s3_bucket_public_access_block" "snapshots" {
  count                   = length(aws_s3_bucket.snapshots)
  bucket                  = aws_s3_bucket.snapshots[0].id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_policy" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  policy = jsonencode(${hcl(bucketPolicy("${aws_s3_bucket.snapshots[0].arn}"))})
  depends_on = [aws_s3_bucket_public_access_block.snapshots]
}

# Named snapshots share the key space with automatic ones, so no current object ever expires here: retention
# is the broker's. The rule clears only unfinished uploads and old versions.
resource "aws_s3_bucket_lifecycle_configuration" "snapshots" {
  count  = length(aws_s3_bucket.snapshots)
  bucket = aws_s3_bucket.snapshots[0].id
  rule {
    id     = "hangar-cleanup"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = ${BUCKET_LIFECYCLE_DAYS.abortMultipart}
    }
    noncurrent_version_expiration {
      noncurrent_days = ${BUCKET_LIFECYCLE_DAYS.noncurrent}
    }
  }
}

# ---- EC2 Spot's service-linked role, optional (one per account) ----

resource "aws_iam_service_linked_role" "spot" {
  count            = var.create_spot_role ? 1 : 0
  aws_service_name = "spot.amazonaws.com"
}

# ---- An optional network ----

resource "aws_vpc" "hangar" {
  count                = var.create_network ? 1 : 0
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  tags                 = { Name = "hangar", "${MANAGED_TAG}" = "true" }
}

resource "aws_internet_gateway" "hangar" {
  count  = length(aws_vpc.hangar)
  vpc_id = aws_vpc.hangar[0].id
  tags   = { Name = "hangar", "${MANAGED_TAG}" = "true" }
}

resource "aws_subnet" "hangar" {
  count                   = var.create_network ? length(var.zones) : 0
  vpc_id                  = aws_vpc.hangar[0].id
  availability_zone       = var.zones[count.index]
  cidr_block              = cidrsubnet("10.42.0.0/16", 4, count.index)
  map_public_ip_on_launch = true
  tags                    = { Name = "hangar-\${var.zones[count.index]}", "${MANAGED_TAG}" = "true" }
}

resource "aws_route_table" "hangar" {
  count  = length(aws_vpc.hangar)
  vpc_id = aws_vpc.hangar[0].id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.hangar[0].id
  }
  tags = { Name = "hangar", "${MANAGED_TAG}" = "true" }
}

resource "aws_route_table_association" "hangar" {
  count          = length(aws_subnet.hangar)
  subnet_id      = aws_subnet.hangar[count.index].id
  route_table_id = aws_route_table.hangar[0].id
}

resource "aws_security_group" "hangar" {
  count       = length(aws_vpc.hangar)
  name        = "hangar"
  description = "Hangar environments: the broker dials their published ports"
  vpc_id      = aws_vpc.hangar[0].id
  ingress {
    description = "published runtime ports, from the broker"
    from_port   = ${PUBLISHED_PORTS.from}
    to_port     = ${PUBLISHED_PORTS.to}
    protocol    = "tcp"
    cidr_blocks = var.broker_cidrs
  }
  ingress {
    description = "environments on the same network dial each other"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    self        = true
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = { Name = "hangar", "${MANAGED_TAG}" = "true" }
}
`;
  files["outputs.tf"] = `# ${NOTICE}

output "role_arn" {
  description = "The role Hangar assumes (roleArn)."
  value       = aws_iam_role.hangar.arn
}

output "external_id" {
  description = "The External ID the role is bound to (externalId)."
  value       = var.external_id
}

output "oidc_provider_arn" {
  description = "Keyless: the IAM OIDC provider the role trusts, or empty."
  value       = local.keyless ? local.oidc_provider_arn : ""
}

output "instance_profile" {
  description = "The instance profile environments' instances get (instanceProfile)."
  value       = aws_iam_instance_profile.instance.name
}

output "subnet_ids" {
  description = "With create_network: the subnets (subnetIds)."
  value       = aws_subnet.hangar[*].id
}

output "security_group_ids" {
  description = "With create_network: the security group (securityGroupIds)."
  value       = aws_security_group.hangar[*].id
}

output "snapshot_bucket" {
  description = "The snapshot bucket (snapshotBucket), or empty."
  value       = var.snapshot_bucket
}
`;
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [`deploy/terraform/hangar-aws/${name}`, text]));
}

// ---- CloudFormation ----

/** Every string with a `${...}` becomes an Fn::Sub, so the template fills in the partition, account and bucket. */
const sub = (value: unknown): unknown => {
  if (typeof value === "string") return value.includes("${") ? { "Fn::Sub": value } : value;
  if (Array.isArray(value)) return value.map(sub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sub(v)]));
  return value;
};

/** The listed subnets' and security groups' ARNs (with one that matches none), split from one joined string. */
const cloudFormationLaunchInto = {
  "Fn::Split": [
    ",",
    {
      "Fn::Join": [
        "",
        [listedArn("subnet"), { "Fn::Join": [`,${listedArn("subnet")}`, { Ref: "SubnetIds" }] }, `,${listedArn("security-group")}`, { "Fn::Join": [`,${listedArn("security-group")}`, { Ref: "SecurityGroupIds" }] }],
      ],
    },
  ],
};

const managedTags = (name?: string) => [...(name ? [{ Key: "Name", Value: name }] : []), { Key: MANAGED_TAG, Value: "true" }];

export function cloudFormationTemplate(): Record<string, unknown> {
  const cf = policyFor("${AWS::Partition}", "${AWS::AccountId}", "${SnapshotBucket}");
  const zones = [0, 1, 2];
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `Hangar on AWS: the role Hangar assumes, the instance profile, and optionally the snapshot bucket and a network. ${NOTICE}`,
    Metadata: { Note: UNSCOPED_NOTE },
    Parameters: {
      OidcIssuer: { Type: "String", Default: "", AllowedPattern: "^(https://[^/]+(/[^/]+)*)?$", Description: "Keyless sign-in (recommended): Hangar's identity issuer URL (public https). The role trusts it as an IAM OIDC provider, pinning the audience and the subject provider:<ExternalId>. Empty: TrustedPrincipalArn with the ExternalId." },
      CreateOidcProvider: { Type: "String", Default: "true", AllowedValues: ["true", "false"], Description: `With OidcIssuer: make the account's IAM OIDC provider for it; false when the account has one for that URL (it must list the audience ${WEB_IDENTITY_AUDIENCE}).` },
      TrustedPrincipalArn: { Type: "String", Default: "", Description: "Without OidcIssuer: the IAM user or role whose keys the Hangar broker holds, the only principal that may assume the role." },
      ExternalId: { Type: "String", MinLength: 16, Description: "The External ID Hangar showed you. Keyless, the token's subject is provider:<ExternalId>; with a key, AssumeRole must carry it." },
      RoleName: { Type: "String", Default: ROLE_NAME, AllowedPattern: "hangar[A-Za-z0-9+=,.@_-]*", Description: "The role Hangar assumes (must start with hangar)." },
      InstanceProfileName: { Type: "String", Default: INSTANCE_PROFILE, AllowedPattern: "hangar-instance[A-Za-z0-9+=,.@_-]*", Description: "The instances' role and profile (must start with hangar-instance)." },
      SnapshotBucket: { Type: "String", Default: "", Description: "A bucket for snapshots: empty for none." },
      CreateBucket: { Type: "String", Default: "false", AllowedValues: ["true", "false"], Description: "Make SnapshotBucket here (public access blocked, encrypted, TLS only)." },
      CreateNetwork: { Type: "String", Default: "false", AllowedValues: ["true", "false"], Description: "Make a VPC, public subnets in Zones and a security group." },
      CreateSpotRole: { Type: "String", Default: "false", AllowedValues: ["true", "false"], Description: "Make EC2 Spot's service-linked role (AWSServiceRoleForEC2Spot), which spot launches need. Leave false when the account has it." },
      SubnetIds: { Type: "CommaDelimitedList", Default: "", Description: `Your own subnets Hangar may launch into (subnetIds). The ones CreateNetwork makes, and any tagged ${MANAGED_TAG}=true, need not be listed.` },
      SecurityGroupIds: { Type: "CommaDelimitedList", Default: "", Description: `Your own security groups Hangar may launch with (securityGroupIds). The one CreateNetwork makes, and any tagged ${MANAGED_TAG}=true, need not be listed.` },
      Zones: { Type: "CommaDelimitedList", Default: "", Description: "With CreateNetwork: up to three availability zones." },
      BrokerCidr: { Type: "String", Default: "0.0.0.0/32", Description: `With CreateNetwork: where the broker dials from (ports ${PUBLISHED_PORTS.from}-${PUBLISHED_PORTS.to}).` },
    },
    Conditions: {
      Keyless: { "Fn::Not": [{ "Fn::Equals": [{ Ref: "OidcIssuer" }, ""] }] },
      MakeOidcProvider: { "Fn::And": [{ Condition: "Keyless" }, { "Fn::Equals": [{ Ref: "CreateOidcProvider" }, "true"] }] },
      HasBucket: { "Fn::Not": [{ "Fn::Equals": [{ Ref: "SnapshotBucket" }, ""] }] },
      MakeBucket: { "Fn::And": [{ Condition: "HasBucket" }, { "Fn::Equals": [{ Ref: "CreateBucket" }, "true"] }] },
      MakeNetwork: { "Fn::Equals": [{ Ref: "CreateNetwork" }, "true"] },
      MakeSpotRole: { "Fn::Equals": [{ Ref: "CreateSpotRole" }, "true"] },
      ...Object.fromEntries(zones.map((i) => [`MakeSubnet${i}`, { "Fn::And": [{ Condition: "MakeNetwork" }, { "Fn::Not": [{ "Fn::Equals": [{ "Fn::Select": [i, { "Fn::Split": [",", { "Fn::Join": [",", [{ "Fn::Join": [",", { Ref: "Zones" }] }, ",,"]] }] }] }, ""] }] }] }])),
    },
    Resources: {
      HangarRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: { Ref: "RoleName" },
          // Keyless: the policy is a string so the issuer's host can be its condition keys (a JSON key cannot be a
          // function); CloudFormation takes a JSON-typed property as a JSON string too.
          AssumeRolePolicyDocument: {
            "Fn::If": [
              "Keyless",
              {
                "Fn::Sub": [
                  JSON.stringify(webIdentityTrust({ federated: "${Federated}", host: "${Host}", externalId: "${ExternalId}" })),
                  {
                    Host: { "Fn::Select": [1, { "Fn::Split": ["https://", { Ref: "OidcIssuer" }] }] },
                    Federated: { "Fn::If": ["MakeOidcProvider", { Ref: "OidcProvider" }, { "Fn::Sub": ["arn:${AWS::Partition}:iam::${AWS::AccountId}:oidc-provider/${Host}", { Host: { "Fn::Select": [1, { "Fn::Split": ["https://", { Ref: "OidcIssuer" }] }] } }] }] },
                  },
                ],
              },
              { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: { Ref: "TrustedPrincipalArn" } }, Action: "sts:AssumeRole", Condition: { StringEquals: { "sts:ExternalId": { Ref: "ExternalId" } } } }] },
            ],
          },
          Policies: [{ PolicyName: "hangar", PolicyDocument: sub({ ...cf.role, Statement: cf.role.Statement.map((s) => (s.Resource === LAUNCH_INTO ? { ...s, Resource: cloudFormationLaunchInto } : s)) }) }],
          Tags: managedTags(),
        },
      },
      OidcProvider: { Type: "AWS::IAM::OIDCProvider", Condition: "MakeOidcProvider", Properties: { Url: { Ref: "OidcIssuer" }, ClientIdList: [WEB_IDENTITY_AUDIENCE], Tags: managedTags() } },
      SnapshotBucketAccess: { Type: "AWS::IAM::RolePolicy", Condition: "HasBucket", Properties: { RoleName: { Ref: "HangarRole" }, PolicyName: "hangar-snapshot-bucket", PolicyDocument: sub(cf.bucket) } },
      InstanceRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: { Ref: "InstanceProfileName" },
          AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }] },
          // Not AmazonSSMManagedInstanceCore: only what the SSM agent needs (no Parameter Store, no S3).
          Policies: [{ PolicyName: "hangar-instance", PolicyDocument: INSTANCE_POLICY }],
          Tags: managedTags(),
        },
      },
      InstanceProfile: { Type: "AWS::IAM::InstanceProfile", Properties: { InstanceProfileName: { Ref: "InstanceProfileName" }, Roles: [{ Ref: "InstanceRole" }] } },
      Snapshots: {
        Type: "AWS::S3::Bucket",
        Condition: "MakeBucket",
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: {
          BucketName: { Ref: "SnapshotBucket" },
          PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
          BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" }, BucketKeyEnabled: true }] },
          LifecycleConfiguration: { Rules: [{ Id: "hangar-cleanup", Status: "Enabled", AbortIncompleteMultipartUpload: { DaysAfterInitiation: BUCKET_LIFECYCLE_DAYS.abortMultipart }, NoncurrentVersionExpiration: { NoncurrentDays: BUCKET_LIFECYCLE_DAYS.noncurrent } }] },
          Tags: managedTags(),
        },
      },
      SnapshotsPolicy: { Type: "AWS::S3::BucketPolicy", Condition: "MakeBucket", Properties: { Bucket: { Ref: "Snapshots" }, PolicyDocument: sub(bucketPolicy("arn:${AWS::Partition}:s3:::${Snapshots}")) } },
      SpotRole: { Type: "AWS::IAM::ServiceLinkedRole", Condition: "MakeSpotRole", Properties: { AWSServiceName: "spot.amazonaws.com", Description: "EC2 Spot, for Hangar's spot launches" } },
      Vpc: { Type: "AWS::EC2::VPC", Condition: "MakeNetwork", Properties: { CidrBlock: "10.42.0.0/16", EnableDnsHostnames: true, EnableDnsSupport: true, Tags: managedTags("hangar") } },
      Gateway: { Type: "AWS::EC2::InternetGateway", Condition: "MakeNetwork", Properties: { Tags: managedTags("hangar") } },
      GatewayAttachment: { Type: "AWS::EC2::VPCGatewayAttachment", Condition: "MakeNetwork", Properties: { VpcId: { Ref: "Vpc" }, InternetGatewayId: { Ref: "Gateway" } } },
      Routes: { Type: "AWS::EC2::RouteTable", Condition: "MakeNetwork", Properties: { VpcId: { Ref: "Vpc" }, Tags: managedTags("hangar") } },
      DefaultRoute: { Type: "AWS::EC2::Route", Condition: "MakeNetwork", DependsOn: "GatewayAttachment", Properties: { RouteTableId: { Ref: "Routes" }, DestinationCidrBlock: "0.0.0.0/0", GatewayId: { Ref: "Gateway" } } },
      ...Object.fromEntries(
        zones.flatMap((i) => [
          [`Subnet${i}`, { Type: "AWS::EC2::Subnet", Condition: `MakeSubnet${i}`, Properties: { VpcId: { Ref: "Vpc" }, AvailabilityZone: { "Fn::Select": [i, { Ref: "Zones" }] }, CidrBlock: { "Fn::Select": [i, { "Fn::Cidr": ["10.42.0.0/16", 3, 12] }] }, MapPublicIpOnLaunch: true, Tags: managedTags("hangar") } }],
          [`Subnet${i}Routes`, { Type: "AWS::EC2::SubnetRouteTableAssociation", Condition: `MakeSubnet${i}`, Properties: { SubnetId: { Ref: `Subnet${i}` }, RouteTableId: { Ref: "Routes" } } }],
        ]),
      ),
      SecurityGroup: {
        Type: "AWS::EC2::SecurityGroup",
        Condition: "MakeNetwork",
        Properties: {
          GroupDescription: "Hangar environments: the broker dials their published ports",
          VpcId: { Ref: "Vpc" },
          SecurityGroupIngress: [{ IpProtocol: "tcp", FromPort: PUBLISHED_PORTS.from, ToPort: PUBLISHED_PORTS.to, CidrIp: { Ref: "BrokerCidr" }, Description: "published runtime ports, from the broker" }],
          Tags: managedTags("hangar"),
        },
      },
      SecurityGroupSelf: { Type: "AWS::EC2::SecurityGroupIngress", Condition: "MakeNetwork", Properties: { GroupId: { Ref: "SecurityGroup" }, IpProtocol: "-1", SourceSecurityGroupId: { Ref: "SecurityGroup" }, Description: "environments on the same network dial each other" } },
    },
    Outputs: {
      RoleArn: { Description: "The role Hangar assumes (roleArn).", Value: { "Fn::GetAtt": ["HangarRole", "Arn"] } },
      ExternalId: { Description: "The External ID the role is bound to (externalId).", Value: { Ref: "ExternalId" } },
      OidcProvider: { Condition: "MakeOidcProvider", Description: "Keyless: the IAM OIDC provider made for the issuer.", Value: { Ref: "OidcProvider" } },
      InstanceProfile: { Description: "The instance profile (instanceProfile).", Value: { Ref: "InstanceProfile" } },
      SnapshotBucket: { Description: "The snapshot bucket (snapshotBucket), or empty.", Value: { Ref: "SnapshotBucket" } },
      ...Object.fromEntries(zones.map((i) => [`Subnet${i}`, { Condition: `MakeSubnet${i}`, Description: `A subnet (subnetIds).`, Value: { Ref: `Subnet${i}` } }])),
      SecurityGroup: { Condition: "MakeNetwork", Description: "The security group (securityGroupIds).", Value: { Ref: "SecurityGroup" } },
    },
  };
}

export const CLOUDFORMATION_PATH = "deploy/cloudformation/hangar-aws/template.json";

/**
 * A CloudFormation Quick-Create link: the console opens the stack with the role's trust filled in. CloudFormation
 * reads `templateUrl` itself and takes only an S3 URL there (an assumption from its docs): the operator publishes
 * the generated template to a bucket and sets it as broker.yaml's `userProviders.aws.templateUrl`.
 */
export function quickCreateLink(options: { region: string; templateUrl: string; externalId: string; trustedPrincipalArn?: string; oidcIssuer?: string; stackName?: string }): string {
  const params = new URLSearchParams({
    templateURL: options.templateUrl,
    stackName: options.stackName ?? "hangar",
    param_ExternalId: options.externalId,
    ...(options.oidcIssuer ? { param_OidcIssuer: options.oidcIssuer } : {}),
    ...(options.trustedPrincipalArn ? { param_TrustedPrincipalArn: options.trustedPrincipalArn } : {}),
  });
  return `https://${options.region}.console.aws.amazon.com/cloudformation/home?region=${options.region}#/stacks/quickcreate?${params.toString()}`;
}

export const PERMISSIONS_DOC_PATH = "docs/providers/aws-permissions.md";

/** The permission list as the docs show it: what each grant is for, its IAM actions, and how it is scoped. */
export function permissionsDoc(): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const rows = AWS_PERMISSIONS.map((p) => {
    const scope = p.scope === "tagged" ? `resources tagged \`${MANAGED_TAG}=true\`${p.creates ? " (tagged when made)" : ""}` : `account-wide${p.resource ? ` (${p.resource})` : ""}`;
    return `| ${cell(p.name)} | ${p.need} | ${p.actions.map((a) => `\`${a}\``).join(", ")} | ${scope} | ${cell(p.why)} |`;
  });
  return [
    "# The AWS role's permissions",
    "",
    `<!-- ${NOTICE} -->`,
    "",
    "What the role Hangar assumes may do. The Terraform module and the CloudFormation template grant exactly this,",
    "and the connection test asks IAM's policy simulator about every action. See [aws.md](aws.md).",
    "",
    "| Permission | Need | Actions | Scope | Why |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    UNSCOPED_NOTE,
    "",
  ].join("\n");
}

/** Every generated file, by its path from the repository root. */
export function setupFiles(): Record<string, string> {
  return { ...terraformModule(), [CLOUDFORMATION_PATH]: `${JSON.stringify(cloudFormationTemplate(), null, 2)}\n`, [PERMISSIONS_DOC_PATH]: permissionsDoc() };
}

export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
/** The directories setupFiles generates whole: every file in them is generated. */
export const SETUP_DIRS = ["deploy/terraform/hangar-aws", "deploy/cloudformation/hangar-aws"];

/** Files under SETUP_DIRS that setupFiles does not render (a hand-added one would grant what the list does not). */
export function extraSetupFiles(root = REPO_ROOT): string[] {
  const generated = new Set(Object.keys(setupFiles()));
  const walk = (dir: string): string[] => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.flatMap((entry) => (entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
  };
  return SETUP_DIRS.flatMap(walk)
    .filter((path) => !generated.has(path))
    .sort();
}

/** Generated files whose text on disk differs from what setupFiles renders (missing ones included), and extra ones. */
export function staleSetupFiles(root = REPO_ROOT): string[] {
  const stale = Object.entries(setupFiles())
    .filter(([path, text]) => {
      try {
        return readFileSync(join(root, path), "utf8") !== text;
      } catch {
        return true;
      }
    })
    .map(([path]) => path);
  return [...stale, ...extraSetupFiles(root)];
}

/** The permissions as the template grants them, for tests: every action in the list. */
export const LISTED_ACTIONS = [...new Set(AWS_PERMISSIONS.flatMap((p) => p.actions))].sort();

if (import.meta.main) {
  for (const path of extraSetupFiles()) rmSync(join(REPO_ROOT, path));
  for (const [path, text] of Object.entries(setupFiles())) {
    mkdirSync(dirname(join(REPO_ROOT, path)), { recursive: true });
    writeFileSync(join(REPO_ROOT, path), text);
  }
  console.log(`wrote ${Object.keys(setupFiles()).length} files under deploy/ and docs/`);
}
