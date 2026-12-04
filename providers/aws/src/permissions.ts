import type { ProviderPermission } from "@hangar/protocol";

/**
 * What the role must allow (next.md section 18): one list that the connection test simulates, the docs page
 * lists and both setup artifacts (the hangar-aws Terraform module and the CloudFormation template) are
 * generated from, so they cannot drift.
 *
 * `scope: tagged` actions are granted only on resources tagged `hangar-managed=true`: creating actions need the
 * tag in the request (tag-on-create, `aws:RequestTag`), the others on the resource (`aws:ResourceTag`). `account`
 * actions cannot be scoped by tag (IAM has no resource-level permissions for Describe calls, Pricing or Cost
 * Explorer), and `resource`, when set, narrows one to an ARN pattern instead.
 */
export interface AwsPermission extends ProviderPermission {
  scope: "tagged" | "account";
  actions: string[];
  /** For `tagged`: whether the actions create the resource (the tag is in the request) or act on one (the tag is on it). */
  creates?: boolean;
}

/** The tag every resource the provider makes carries; the role's conditions key on it. */
export const MANAGED_TAG = "hangar-managed";

export const AWS_PERMISSIONS: AwsPermission[] = [
  {
    name: "launch instances, volumes and network interfaces",
    need: "required",
    scope: "tagged",
    creates: true,
    actions: ["ec2:RunInstances", "ec2:CreateVolume"],
    why: "Each environment is an instance with an encrypted data volume, tagged as Hangar's when they are made.",
  },
  {
    name: "launch from images, subnets and security groups",
    need: "required",
    scope: "account",
    resource: "image (Amazon's or Canonical's, or tagged hangar-managed), subnet and security-group (tagged hangar-managed, or listed in the setup)",
    actions: ["ec2:RunInstances"],
    why: "RunInstances also needs the AMI, the subnet and the security groups an instance uses. Only public images owned by Amazon or Canonical, or images tagged hangar-managed, and only subnets and security groups tagged hangar-managed or listed in the setup.",
  },
  {
    name: "tag what it makes",
    need: "required",
    scope: "account",
    resource: "only while creating (ec2:CreateAction)",
    actions: ["ec2:CreateTags"],
    why: "Tags go on with the create (instance, volume, network interface, snapshot), never on anything else.",
  },
  {
    name: "start, stop and remove its own instances and volumes",
    need: "required",
    scope: "tagged",
    actions: ["ec2:StartInstances", "ec2:StopInstances", "ec2:TerminateInstances", "ec2:AttachVolume", "ec2:DetachVolume", "ec2:DeleteVolume"],
    why: "Pause, resume and delete, and moving a data volume to a new instance after a spot interruption.",
  },
  {
    name: "describe EC2",
    need: "required",
    scope: "account",
    actions: ["ec2:DescribeInstances", "ec2:DescribeVolumes", "ec2:DescribeSnapshots", "ec2:DescribeSubnets", "ec2:DescribeSecurityGroups", "ec2:DescribeAvailabilityZones", "ec2:DescribeInstanceTypes", "ec2:DescribeInstanceTypeOfferings"],
    why: "Status, placement and the probe. Describe calls cannot be limited to tagged resources: the role can read every instance's and volume's description in the region.",
  },
  {
    name: "run commands on its own instances",
    need: "required",
    scope: "tagged",
    actions: ["ssm:SendCommand"],
    why: "Inputs and secrets reach the environment over SSM, sealed to the instance, never in user data or instance metadata. Also needs the AWS-RunShellScript document, which the setup grants.",
  },
  {
    name: "read command results",
    need: "required",
    scope: "account",
    actions: ["ssm:GetCommandInvocation", "ssm:DescribeInstanceInformation"],
    why: "To read what a command answered and whether an instance's agent is online. SSM has no resource-level permissions for these.",
  },
  {
    name: "keep environment definitions",
    need: "required",
    scope: "account",
    resource: "parameter/hangar/*",
    actions: ["ssm:PutParameter", "ssm:GetParameter", "ssm:GetParametersByPath", "ssm:DeleteParameter"],
    why: "Each environment's definition (owner id, labels, its volume) is a SecureString under /hangar/, so status survives a broker restart.",
  },
  {
    name: "read the Ubuntu AMI id",
    need: "required",
    scope: "account",
    resource: "parameter/aws/service/canonical/*",
    actions: ["ssm:GetParameter"],
    why: "The current Ubuntu 24.04 AMI is read from AWS's public parameter, unless the provider names an AMI.",
  },
  {
    name: "pass the instance role",
    need: "required",
    scope: "account",
    resource: "role/hangar-instance*",
    actions: ["iam:PassRole"],
    why: "Instances get the hangar-instance profile, whose only policy (INSTANCE_POLICY) lets their SSM agent register and take commands: no Parameter Store, no S3.",
  },
  {
    name: "disk snapshots",
    need: "disks",
    scope: "tagged",
    actions: ["ec2:CreateSnapshot", "ec2:DeleteSnapshot"],
    why: "Disk snapshots and forks (a snapshot of the volume, then a new volume from it). Without these, only light snapshots.",
  },
  {
    name: "snapshot bucket",
    need: "disks",
    scope: "account",
    resource: "the snapshot bucket",
    actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
    why: "Light snapshots in the provider's own bucket, when it has one. Without, they go to the broker's store.",
  },
  {
    name: "make the snapshot bucket",
    need: "disks",
    scope: "account",
    resource: "the snapshot bucket",
    actions: ["s3:CreateBucket", "s3:PutBucketTagging", "s3:GetBucketTagging", "s3:PutBucketPublicAccessBlock", "s3:PutEncryptionConfiguration", "s3:PutBucketPolicy", "s3:PutLifecycleConfiguration"],
    why: "Only when the provider makes its bucket on the connection test: blocks public access, encrypts, refuses plain HTTP and expires old snapshots.",
  },
  {
    name: "prices",
    need: "reads",
    scope: "account",
    actions: ["pricing:GetProducts", "ec2:DescribeSpotPriceHistory"],
    why: "Live prices for estimates. Without, estimates use the prices bundled with this release.",
  },
  {
    name: "quotas",
    need: "reads",
    scope: "account",
    actions: ["servicequotas:GetServiceQuota"],
    why: "The probe reports how many vCPUs the account may run on demand and as spot.",
  },
  {
    name: "billed cost",
    need: "reads",
    scope: "account",
    actions: ["ce:GetCostAndUsage"],
    why: "What AWS billed each environment, by its hangar-env tag. Cost Explorer has no resource-level permissions.",
  },
  {
    name: "check its own permissions",
    need: "diagnostics",
    scope: "account",
    resource: "the role itself",
    actions: ["iam:SimulatePrincipalPolicy"],
    why: "The connection test asks IAM's policy simulator which of these the role has.",
  },
  {
    name: "check the spot role",
    need: "diagnostics",
    scope: "account",
    resource: "the EC2 Spot service-linked role (AWSServiceRoleForEC2Spot)",
    actions: ["iam:GetRole"],
    why: "With spot capacity, the connection test checks that the account has EC2 Spot's service-linked role. AWS makes it on the first spot request only for a caller that may create it, and this role may not.",
  },
];

/** EC2 Spot's service-linked role, which a spot launch needs (the setup can make it: create_spot_role, CreateSpotRole). */
export const SPOT_ROLE = { name: "AWSServiceRoleForEC2Spot", service: "spot.amazonaws.com", path: "aws-service-role/spot.amazonaws.com/" };

/** The note the connection test and the docs carry about what cannot be scoped. */
export const UNSCOPED_NOTE =
  "Describe, Pricing and Cost Explorer actions cannot be scoped by tag: the role can read every EC2 resource's description and every price in the account. Everything it changes is limited to resources tagged hangar-managed=true.";

/** One SimulatePrincipalPolicy question: these actions on a resource like the provider's, in the context it acts in. */
export interface Simulation {
  permission: AwsPermission;
  actions: string[];
  resource: string;
  context: Record<string, string>;
}

/**
 * What the connection test asks IAM's policy simulator, per permission: each action on a resource shaped like the
 * ones the provider uses (a tagged instance, a parameter under /hangar/, the instance role), with the tag or the
 * create action in the context, so a statement scoped by ARN or by tag is matched as it would be for real. The
 * bucket's are asked only with a bucket, and making it only when the provider makes it.
 */
export function simulationPlan(ids: { partition: string; account: string; region: string; roleArn: string; bucket?: string | undefined; createBucket?: boolean }, permissions: readonly AwsPermission[] = AWS_PERMISSIONS): Simulation[] {
  const { partition: p, account, region } = ids;
  const ec2 = (resource: string, own = true) => `arn:${p}:ec2:${region}:${own ? account : ""}:${resource}`;
  const instance = ec2("instance/i-0123456789abcdef0");
  const volume = ec2("volume/vol-0123456789abcdef0");
  const tagged = { [`aws:ResourceTag/${MANAGED_TAG}`]: "true" };
  const tagging = { [`aws:RequestTag/${MANAGED_TAG}`]: "true" };
  const plan: Simulation[] = [];
  const ask = (permission: AwsPermission, actions: string[], resource: string, context: Record<string, string> = {}) => plan.push({ permission, actions, resource, context });
  for (const permission of permissions) {
    switch (permission.name) {
      case "launch instances, volumes and network interfaces":
        ask(permission, ["ec2:RunInstances"], instance, tagging);
        ask(permission, ["ec2:CreateVolume"], volume, tagging);
        break;
      case "launch from images, subnets and security groups":
        ask(permission, permission.actions, ec2("image/ami-0123456789abcdef0", false), { "ec2:Owner": CANONICAL });
        ask(permission, permission.actions, ec2("subnet/subnet-0123456789abcdef0"), tagged);
        break;
      case "tag what it makes":
        ask(permission, permission.actions, instance, { "ec2:CreateAction": "RunInstances" });
        break;
      case "start, stop and remove its own instances and volumes":
        ask(permission, permission.actions.filter((a) => a !== "ec2:DeleteVolume"), instance, tagged);
        ask(permission, ["ec2:DeleteVolume"], volume, tagged);
        break;
      case "run commands on its own instances":
        ask(permission, permission.actions, instance, { [`ssm:resourceTag/${MANAGED_TAG}`]: "true" });
        break;
      case "keep environment definitions":
        ask(permission, permission.actions, `arn:${p}:ssm:${region}:${account}:parameter/hangar/check`);
        break;
      case "read the Ubuntu AMI id":
        ask(permission, permission.actions, `arn:${p}:ssm:${region}::parameter/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id`);
        break;
      case "pass the instance role":
        ask(permission, permission.actions, `arn:${p}:iam::${account}:role/hangar-instance`, { "iam:PassedToService": "ec2.amazonaws.com" });
        break;
      case "disk snapshots":
        ask(permission, ["ec2:CreateSnapshot"], volume, { ...tagged, ...tagging });
        ask(permission, ["ec2:DeleteSnapshot"], ec2("snapshot/snap-0123456789abcdef0", false), tagged);
        break;
      case "snapshot bucket":
        if (!ids.bucket) break;
        ask(permission, permission.actions.filter((a) => a !== "s3:ListBucket"), `arn:${p}:s3:::${ids.bucket}/hangar-check`);
        ask(permission, ["s3:ListBucket"], `arn:${p}:s3:::${ids.bucket}`);
        break;
      case "make the snapshot bucket":
        if (ids.bucket && ids.createBucket) ask(permission, permission.actions, `arn:${p}:s3:::${ids.bucket}`);
        break;
      case "check its own permissions":
        ask(permission, permission.actions, ids.roleArn);
        break;
      case "check the spot role":
        ask(permission, permission.actions, `arn:${p}:iam::${account}:role/${SPOT_ROLE.path}${SPOT_ROLE.name}`);
        break;
      default:
        ask(permission, permission.actions, "*");
    }
  }
  return plan;
}

/** Every action the list grants, once. */
export const allActions = (permissions: readonly AwsPermission[] = AWS_PERMISSIONS) => [...new Set(permissions.flatMap((p) => p.actions))].sort();

export interface PolicyOptions {
  /** `${AWS::Partition}` in CloudFormation, `data.aws_partition.current.partition` in Terraform: written as given. */
  partition: string;
  account: string;
  /** The snapshot bucket's name, as given (a Terraform reference, a CloudFormation Ref); unset, no S3 statements. */
  bucket?: string;
  /**
   * The ARNs of the subnets and security groups the setup lists (the provider's own, untagged), as a placeholder
   * each template renders as its list; unset, only tagged ones.
   */
  launchInto?: string;
}

/** Canonical's account, which owns the Ubuntu AMIs (in the aws partition; the provider refuses the others). */
export const CANONICAL = "099720109477";

type Statement = { Sid: string; Effect: "Allow"; Action: string[]; Resource: string | string[]; Condition?: Record<string, Record<string, string | string[]>> };

/**
 * The role's policy, generated from the list. Strings like `${partition}` are left for the template to fill, so
 * the Terraform module and the CloudFormation template carry the same statements.
 */
export function rolePolicy(options: PolicyOptions, permissions: readonly AwsPermission[] = AWS_PERMISSIONS): { Version: string; Statement: Statement[] } {
  const p = options.partition;
  const arn = (service: string, resource: string, region = "*", account = options.account) => `arn:${p}:${service}:${region}:${account}:${resource}`;
  const statements: Statement[] = [];
  const add = (statement: Statement) => statements.push(statement);
  const of = (name: string) => permissions.find((x) => x.name === name)?.actions ?? [];
  const tagged = permissions.filter((x) => x.scope === "tagged");
  const creating = tagged.filter((x) => x.creates).flatMap((x) => x.actions);
  const acting = tagged.filter((x) => !x.creates && x.actions.some((a) => a.startsWith("ec2:"))).flatMap((x) => x.actions);
  const snapshots = of("disk snapshots");
  add({
    Sid: "CreateTagged",
    Effect: "Allow",
    Action: [...new Set([...creating, ...snapshots.filter((a) => a === "ec2:CreateSnapshot")])].sort(),
    Resource: [arn("ec2", "instance/*"), arn("ec2", "volume/*"), arn("ec2", "network-interface/*"), arn("ec2", "snapshot/*", "*", "")],
    Condition: { StringEquals: { [`aws:RequestTag/${MANAGED_TAG}`]: "true" } },
  });
  add({
    Sid: "ActOnTagged",
    Effect: "Allow",
    // CreateSnapshot reads the tagged volume; CreateVolume and RunInstances read a tagged snapshot (a fork).
    Action: [...new Set([...acting, ...snapshots, "ec2:CreateVolume", "ec2:RunInstances"])].sort(),
    Resource: "*",
    Condition: { StringEquals: { [`aws:ResourceTag/${MANAGED_TAG}`]: "true" } },
  });
  // RunInstances reads the image, subnet and security groups too: only public images Amazon or Canonical own, or
  // the user's own tagged hangar-managed (imageId); only tagged subnets and groups (the setup's network), or listed ones.
  const launch = of("launch from images, subnets and security groups");
  add({ Sid: "LaunchFromImages", Effect: "Allow", Action: launch, Resource: `arn:${p}:ec2:*::image/*`, Condition: { StringEquals: { "ec2:Owner": ["amazon", CANONICAL] } } });
  add({ Sid: "LaunchFromOwnImages", Effect: "Allow", Action: launch, Resource: `arn:${p}:ec2:*:*:image/*`, Condition: { StringEquals: { [`aws:ResourceTag/${MANAGED_TAG}`]: "true" } } });
  add({ Sid: "LaunchIntoTagged", Effect: "Allow", Action: launch, Resource: [arn("ec2", "subnet/*"), arn("ec2", "security-group/*")], Condition: { StringEquals: { [`aws:ResourceTag/${MANAGED_TAG}`]: "true" } } });
  if (options.launchInto) add({ Sid: "LaunchIntoListed", Effect: "Allow", Action: launch, Resource: options.launchInto });
  add({
    Sid: "TagOnCreate",
    Effect: "Allow",
    Action: of("tag what it makes"),
    Resource: "*",
    Condition: { StringEquals: { "ec2:CreateAction": ["RunInstances", "CreateVolume", "CreateSnapshot"] } },
  });
  add({ Sid: "Describe", Effect: "Allow", Action: of("describe EC2"), Resource: "*" });
  add({
    Sid: "CommandsOnTagged",
    Effect: "Allow",
    Action: of("run commands on its own instances"),
    Resource: arn("ec2", "instance/*"),
    Condition: { StringEquals: { [`ssm:resourceTag/${MANAGED_TAG}`]: "true" } },
  });
  add({ Sid: "CommandDocument", Effect: "Allow", Action: of("run commands on its own instances"), Resource: `arn:${p}:ssm:*::document/AWS-RunShellScript` });
  add({ Sid: "CommandResults", Effect: "Allow", Action: of("read command results"), Resource: "*" });
  add({ Sid: "Definitions", Effect: "Allow", Action: of("keep environment definitions"), Resource: arn("ssm", "parameter/hangar/*") });
  add({ Sid: "UbuntuAmi", Effect: "Allow", Action: of("read the Ubuntu AMI id"), Resource: `arn:${p}:ssm:*::parameter/aws/service/canonical/*` });
  add({
    Sid: "PassInstanceRole",
    Effect: "Allow",
    Action: of("pass the instance role"),
    Resource: `arn:${p}:iam::${options.account}:role/hangar-instance*`,
    Condition: { StringEquals: { "iam:PassedToService": "ec2.amazonaws.com" } },
  });
  if (options.bucket) {
    add({ Sid: "SnapshotObjects", Effect: "Allow", Action: of("snapshot bucket").filter((a) => a !== "s3:ListBucket"), Resource: `arn:${p}:s3:::${options.bucket}/*` });
    add({ Sid: "SnapshotBucket", Effect: "Allow", Action: [...of("snapshot bucket").filter((a) => a === "s3:ListBucket"), ...of("make the snapshot bucket")], Resource: `arn:${p}:s3:::${options.bucket}` });
  }
  add({ Sid: "Reads", Effect: "Allow", Action: [...of("prices"), ...of("quotas"), ...of("billed cost")], Resource: "*" });
  add({ Sid: "SimulateSelf", Effect: "Allow", Action: of("check its own permissions"), Resource: `arn:${p}:iam::${options.account}:role/hangar*` });
  add({ Sid: "SpotRoleRead", Effect: "Allow", Action: of("check the spot role"), Resource: `arn:${p}:iam::${options.account}:role/${SPOT_ROLE.path}${SPOT_ROLE.name}` });
  return { Version: "2012-10-17", Statement: statements };
}

/**
 * The instances' own role (the hangar-instance profile): what the SSM agent needs to register and to take Run
 * Commands (ec2messages), and Session Manager's channels (ssmmessages), and nothing else. Not AWS's
 * AmazonSSMManagedInstanceCore, which also reads any Parameter Store parameter (ssm:GetParameter*) and more: the
 * environment's own processes are kept from these credentials (scripts.ts, imdsRules), and a role that could
 * read /hangar/ definitions would be one leak away from every environment's.
 */
export const INSTANCE_POLICY = {
  Version: "2012-10-17",
  Statement: [
    { Sid: "AgentRegisters", Effect: "Allow", Action: ["ssm:UpdateInstanceInformation"], Resource: "*" },
    {
      Sid: "AgentCommands",
      Effect: "Allow",
      Action: ["ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage", "ec2messages:FailMessage", "ec2messages:GetEndpoint", "ec2messages:GetMessages", "ec2messages:SendReply"],
      Resource: "*",
    },
    { Sid: "AgentChannels", Effect: "Allow", Action: ["ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"], Resource: "*" },
  ],
} as const;
