import { type AwsClient, type AwsCredentials, awsClient, type AwsClientOptions, filters, isAwsError, items, numbered, tags, tagSpecifications, text, type XmlNode } from "@hangar/aws";

/**
 * The AWS calls the provider makes, typed: EC2 (query protocol), SSM, STS, IAM's policy simulator and Service
 * Quotas. Shapes and parameter names are AWS's documented ones (EC2 API 2016-11-15, SSM 2014-11-06, STS
 * 2011-06-15, IAM 2010-05-08); the fake (fake-aws.ts) answers in the same shapes.
 */

export interface Instance {
  instanceId: string;
  /** pending | running | stopping | stopped | shutting-down | terminated */
  state: string;
  az: string;
  instanceType: string;
  privateIp?: string | undefined;
  publicIp?: string | undefined;
  /** Why it stopped or ended, e.g. Server.SpotInstanceTermination. */
  stateReason?: string | undefined;
  spot: boolean;
  hibernation: boolean;
  launchTime?: string | undefined;
  tags: Record<string, string>;
}

export interface Volume {
  volumeId: string;
  /** creating | available | in-use | deleting | deleted | error */
  state: string;
  az: string;
  sizeGb: number;
  attachedTo?: string | undefined;
  tags: Record<string, string>;
}

export interface Snapshot {
  snapshotId: string;
  /** pending | completed | error | recoverable | recovering */
  state: string;
  sizeGb: number;
  message?: string | undefined;
  /** When EBS started it (ISO 8601): the oldest of a request's duplicates is the one kept. */
  startTime?: string | undefined;
  tags: Record<string, string>;
}

export interface LaunchInput {
  imageId: string;
  instanceType: string;
  instanceProfile: string;
  userData: string;
  az?: string | undefined;
  subnetId?: string | undefined;
  securityGroupIds: readonly string[];
  publicAddress: boolean;
  rootGb: number;
  hibernation: boolean;
  spot: boolean;
  tags: Record<string, string>;
  clientToken: string;
}

const instanceOf = (item: XmlNode): Instance => ({
  instanceId: text(item, "instanceId") ?? "",
  state: text(item, "instanceState.name") ?? "",
  az: text(item, "placement.availabilityZone") ?? "",
  instanceType: text(item, "instanceType") ?? "",
  privateIp: text(item, "privateIpAddress") || undefined,
  publicIp: text(item, "ipAddress") || undefined,
  stateReason: text(item, "stateReason.code") || undefined,
  spot: text(item, "instanceLifecycle") === "spot",
  hibernation: text(item, "hibernationOptions.configured") === "true",
  launchTime: text(item, "launchTime") || undefined,
  tags: tags(item),
});

const volumeOf = (item: XmlNode): Volume => ({
  volumeId: text(item, "volumeId") ?? "",
  state: text(item, "status") ?? "",
  az: text(item, "availabilityZone") ?? "",
  sizeGb: Number(text(item, "size") ?? 0),
  attachedTo: items(item, "attachmentSet").map((a) => text(a, "instanceId")).find(Boolean),
  tags: tags(item),
});

const snapshotOf = (item: XmlNode): Snapshot => ({
  snapshotId: text(item, "snapshotId") ?? "",
  state: text(item, "status") ?? "",
  sizeGb: Number(text(item, "volumeSize") ?? 0),
  message: text(item, "stateMessage") || undefined,
  startTime: text(item, "startTime") || undefined,
  tags: tags(item),
});

export interface CommandResult {
  /** Pending | InProgress | Delayed | Success | Cancelled | TimedOut | Failed | Cancelling */
  status: string;
  stdout: string;
  stderr: string;
}

export type CredentialSource = () => AwsCredentials | Promise<AwsCredentials>;

/** The audience Hangar's tokens carry for AWS: the client ID the role's IAM OIDC provider lists. */
export const WEB_IDENTITY_AUDIENCE = "sts.amazonaws.com";

/**
 * The subject of a provider's token, which the role's trust policy pins: bound to the user by their ExternalId (an
 * HMAC the broker derives), so one customer's token never assumes another's role. `provider:` keeps it apart from
 * environments' `env:<owner>/<envId>` subjects.
 */
export const webIdentitySubject = (externalId: string) => `provider:${externalId}`;

/**
 * Keyless credentials for the role: AssumeRoleWithWebIdentity with a token from the broker's workload identity
 * issuer (no AWS secret anywhere), kept until five minutes before they expire. The call is unsigned: the token
 * is the proof, and AWS checks it against the issuer's published keys and the role's trust policy.
 */
export function webIdentityCredentials(options: { token: () => Promise<string>; region: string; roleArn: string; sessionName?: string; client?: Omit<AwsClientOptions, "region" | "credentials">; now?: () => number }): CredentialSource {
  const now = options.now ?? Date.now;
  const sts = awsClient({
    ...options.client,
    region: options.region,
    credentials: () => {
      throw new Error("AssumeRoleWithWebIdentity is unsigned");
    },
  });
  let held: { credentials: AwsCredentials; until: number } | undefined;
  let asking: Promise<AwsCredentials> | undefined;
  return async () => {
    if (held && now() < held.until) return held.credentials;
    asking ??= (async () => {
      try {
        const answer = await sts.query("sts", "AssumeRoleWithWebIdentity", { RoleArn: options.roleArn, RoleSessionName: options.sessionName ?? "hangar", DurationSeconds: 3600, WebIdentityToken: await options.token() }, { unsigned: true });
        const at = "AssumeRoleWithWebIdentityResult.Credentials";
        const c = { accessKeyId: text(answer, `${at}.AccessKeyId`) ?? "", secretAccessKey: text(answer, `${at}.SecretAccessKey`) ?? "", sessionToken: text(answer, `${at}.SessionToken`) };
        const expires = Date.parse(text(answer, `${at}.Expiration`) ?? "") || now() + 3600_000;
        held = { credentials: c, until: expires - 5 * 60_000 };
        return c;
      } finally {
        asking = undefined;
      }
    })();
    return asking;
  };
}

/**
 * Credentials for the role: AssumeRole with the provider's ExternalId, from the base credentials, kept until
 * five minutes before they expire. Without a role, the base credentials are used as they are.
 */
export function roleCredentials(options: { base: CredentialSource; region: string; roleArn?: string | undefined; externalId?: string | undefined; sessionName?: string; client?: Omit<AwsClientOptions, "region" | "credentials">; now?: () => number }): CredentialSource {
  if (!options.roleArn) return options.base;
  const now = options.now ?? Date.now;
  const sts = awsClient({ ...options.client, region: options.region, credentials: options.base });
  let held: { credentials: AwsCredentials; until: number } | undefined;
  let asking: Promise<AwsCredentials> | undefined;
  return async () => {
    if (held && now() < held.until) return held.credentials;
    asking ??= (async () => {
      try {
        const answer = await sts.query("sts", "AssumeRole", {
          RoleArn: options.roleArn,
          RoleSessionName: options.sessionName ?? "hangar",
          DurationSeconds: 3600,
          ...(options.externalId ? { ExternalId: options.externalId } : {}),
        });
        const c = { accessKeyId: text(answer, "AssumeRoleResult.Credentials.AccessKeyId") ?? "", secretAccessKey: text(answer, "AssumeRoleResult.Credentials.SecretAccessKey") ?? "", sessionToken: text(answer, "AssumeRoleResult.Credentials.SessionToken") };
        const expires = Date.parse(text(answer, "AssumeRoleResult.Credentials.Expiration") ?? "") || now() + 3600_000;
        held = { credentials: c, until: expires - 5 * 60_000 };
        return c;
      } finally {
        asking = undefined;
      }
    })();
    return asking;
  };
}

export function awsApi(client: AwsClient) {
  const ec2 = (action: string, params: Record<string, string | number | boolean | undefined> = {}) => client.query("ec2", action, params);
  const ssm = <T>(action: string, payload: unknown) => client.json<T>("ssm", action, payload);

  return {
    client,

    // ---- EC2: instances ----
    async runInstance(input: LaunchInput): Promise<Instance> {
      const network = input.subnetId
        ? {
            "NetworkInterface.1.DeviceIndex": 0,
            "NetworkInterface.1.SubnetId": input.subnetId,
            "NetworkInterface.1.AssociatePublicIpAddress": input.publicAddress,
            "NetworkInterface.1.DeleteOnTermination": true,
            ...numbered("NetworkInterface.1.SecurityGroupId", input.securityGroupIds),
          }
        : { ...(input.az ? { "Placement.AvailabilityZone": input.az } : {}), ...numbered("SecurityGroupId", input.securityGroupIds) };
      const answer = await ec2("RunInstances", {
        ImageId: input.imageId,
        InstanceType: input.instanceType,
        MinCount: 1,
        MaxCount: 1,
        ClientToken: input.clientToken,
        "IamInstanceProfile.Name": input.instanceProfile,
        UserData: Buffer.from(input.userData).toString("base64"),
        // IMDSv2 only, and nothing for the environment in it: the agent uses it for the instance role alone.
        "MetadataOptions.HttpTokens": "required",
        "MetadataOptions.HttpEndpoint": "enabled",
        "MetadataOptions.HttpPutResponseHopLimit": 1,
        "BlockDeviceMapping.1.DeviceName": "/dev/sda1",
        "BlockDeviceMapping.1.Ebs.VolumeSize": input.rootGb,
        "BlockDeviceMapping.1.Ebs.VolumeType": "gp3",
        "BlockDeviceMapping.1.Ebs.Encrypted": true,
        "BlockDeviceMapping.1.Ebs.DeleteOnTermination": true,
        ...(input.hibernation ? { "HibernationOptions.Configured": true } : {}),
        ...(input.spot ? { "InstanceMarketOptions.MarketType": "spot", "InstanceMarketOptions.SpotOptions.SpotInstanceType": "one-time", "InstanceMarketOptions.SpotOptions.InstanceInterruptionBehavior": "terminate" } : {}),
        ...network,
        ...tagSpecifications(["instance", "volume", "network-interface"], input.tags),
      });
      const [item] = items(answer, "instancesSet");
      if (!item) throw new Error("RunInstances answered no instance");
      return instanceOf(item);
    },
    /** Instances with these tags, including ones that ended within the hour (EC2 keeps them that long). */
    async instances(byTag: Record<string, string>, states?: readonly string[]): Promise<Instance[]> {
      const out: Instance[] = [];
      let token: string | undefined;
      do {
        const answer = await ec2("DescribeInstances", {
          ...filters({ ...Object.fromEntries(Object.entries(byTag).map(([k, v]) => [`tag:${k}`, [v]])), ...(states ? { "instance-state-name": states } : {}) }),
          ...(token ? { NextToken: token } : {}),
        });
        for (const reservation of items(answer, "reservationSet")) out.push(...items(reservation, "instancesSet").map(instanceOf));
        token = text(answer, "nextToken") || undefined;
      } while (token);
      return out;
    },
    async startInstance(instanceId: string) {
      await ec2("StartInstances", { "InstanceId.1": instanceId });
    },
    async stopInstance(instanceId: string, hibernate: boolean) {
      await ec2("StopInstances", { "InstanceId.1": instanceId, ...(hibernate ? { Hibernate: true } : {}) });
    },
    async terminateInstances(instanceIds: readonly string[]) {
      if (instanceIds.length) await ec2("TerminateInstances", numbered("InstanceId", instanceIds));
    },

    // ---- EC2: volumes and snapshots ----
    async createVolume(input: { az: string; sizeGb: number; snapshotId?: string | undefined; tags: Record<string, string>; clientToken: string }): Promise<Volume> {
      const answer = await ec2("CreateVolume", {
        AvailabilityZone: input.az,
        VolumeType: "gp3",
        Encrypted: true,
        ClientToken: input.clientToken,
        ...(input.snapshotId ? { SnapshotId: input.snapshotId } : { Size: input.sizeGb }),
        ...(input.snapshotId && input.sizeGb ? { Size: input.sizeGb } : {}),
        ...tagSpecifications(["volume"], input.tags),
      });
      return volumeOf(answer);
    },
    async volume(volumeId: string): Promise<Volume | undefined> {
      try {
        const [item] = items(await ec2("DescribeVolumes", { "VolumeId.1": volumeId }), "volumeSet");
        return item ? volumeOf(item) : undefined;
      } catch (error) {
        if (isAwsError(error, "InvalidVolume.NotFound")) return undefined;
        throw error;
      }
    },
    async volumes(byTag: Record<string, string>): Promise<Volume[]> {
      const answer = await ec2("DescribeVolumes", filters(Object.fromEntries(Object.entries(byTag).map(([k, v]) => [`tag:${k}`, [v]]))));
      return items(answer, "volumeSet").map(volumeOf);
    },
    async attachVolume(volumeId: string, instanceId: string) {
      await ec2("AttachVolume", { VolumeId: volumeId, InstanceId: instanceId, Device: "/dev/sdf" });
    },
    async detachVolume(volumeId: string) {
      await ec2("DetachVolume", { VolumeId: volumeId });
    },
    async deleteVolume(volumeId: string) {
      try {
        await ec2("DeleteVolume", { VolumeId: volumeId });
      } catch (error) {
        if (!isAwsError(error, "InvalidVolume.NotFound")) throw error;
      }
    },
    /**
     * CreateSnapshot takes no idempotency token, so it is sent once, never retried: the caller tags it with its
     * request and looks for that tag before trying again (and the reaper removes a request's duplicates).
     */
    async createSnapshot(volumeId: string, tagsOn: Record<string, string>): Promise<Snapshot> {
      return snapshotOf(await client.query("ec2", "CreateSnapshot", { VolumeId: volumeId, Description: "hangar", ...tagSpecifications(["snapshot"], tagsOn) }, { once: true }));
    },
    async snapshot(snapshotId: string): Promise<Snapshot | undefined> {
      try {
        const [item] = items(await ec2("DescribeSnapshots", { "SnapshotId.1": snapshotId }), "snapshotSet");
        return item ? snapshotOf(item) : undefined;
      } catch (error) {
        if (isAwsError(error, "InvalidSnapshot.NotFound")) return undefined;
        throw error;
      }
    },
    async snapshots(byTag: Record<string, string>): Promise<Snapshot[]> {
      const answer = await ec2("DescribeSnapshots", { "Owner.1": "self", ...filters(Object.fromEntries(Object.entries(byTag).map(([k, v]) => [`tag:${k}`, [v]]))) });
      return items(answer, "snapshotSet").map(snapshotOf);
    },
    async deleteSnapshot(snapshotId: string) {
      try {
        await ec2("DeleteSnapshot", { SnapshotId: snapshotId });
      } catch (error) {
        if (!isAwsError(error, "InvalidSnapshot.NotFound")) throw error;
      }
    },

    // ---- EC2: what the region offers ----
    /** Which of `types` each zone offers (all the region's zones, or only `az`). */
    async offeredTypes(types: readonly string[], az?: string): Promise<{ type: string; az: string }[]> {
      const answer = await ec2("DescribeInstanceTypeOfferings", { LocationType: "availability-zone", ...filters({ "instance-type": types, ...(az ? { location: [az] } : {}) }) });
      return items(answer, "instanceTypeOfferingSet").map((item) => ({ type: text(item, "instanceType") ?? "", az: text(item, "location") ?? "" }));
    },
    async hibernationTypes(types: readonly string[]): Promise<Set<string>> {
      const answer = await ec2("DescribeInstanceTypes", numbered("InstanceType", types));
      return new Set(items(answer, "instanceTypeSet").filter((item) => text(item, "hibernationSupported") === "true").map((item) => text(item, "instanceType") ?? ""));
    },
    async subnets(subnetIds: readonly string[]): Promise<{ subnetId: string; az: string }[]> {
      if (!subnetIds.length) return [];
      const answer = await ec2("DescribeSubnets", numbered("SubnetId", subnetIds));
      return items(answer, "subnetSet").map((item) => ({ subnetId: text(item, "subnetId") ?? "", az: text(item, "availabilityZone") ?? "" }));
    },
    /**
     * The subnets and security groups a launch uses, with their tags: the ones named, or with none named the
     * region's default subnets (one per zone) and their VPC's default group, which a launch without them takes.
     */
    async network(subnetIds: readonly string[], groupIds: readonly string[]): Promise<{ subnets: { id: string; vpcId: string; tags: Record<string, string> }[]; groups: { id: string; tags: Record<string, string> }[] }> {
      const subnetAnswer = await ec2("DescribeSubnets", subnetIds.length ? numbered("SubnetId", subnetIds) : filters({ "default-for-az": ["true"] }));
      const subnets = items(subnetAnswer, "subnetSet").map((item) => ({ id: text(item, "subnetId") ?? "", vpcId: text(item, "vpcId") ?? "", tags: tags(item) }));
      const vpcs = [...new Set(subnets.map((s) => s.vpcId).filter(Boolean))];
      if (!groupIds.length && !vpcs.length) return { subnets, groups: [] };
      const groupAnswer = await ec2("DescribeSecurityGroups", groupIds.length ? numbered("GroupId", groupIds) : filters({ "group-name": ["default"], "vpc-id": vpcs }));
      const groups = items(groupAnswer, "securityGroupInfo").map((item) => ({ id: text(item, "groupId") ?? "", tags: tags(item) }));
      return { subnets, groups };
    },
    async zones(): Promise<string[]> {
      const answer = await ec2("DescribeAvailabilityZones", filters({ state: ["available"] }));
      return items(answer, "availabilityZoneInfo").map((item) => text(item, "zoneName") ?? "").filter(Boolean);
    },
    async spotPrices(types: readonly string[], since: Date): Promise<{ type: string; az: string; price: number; at: string }[]> {
      const out: { type: string; az: string; price: number; at: string }[] = [];
      let token: string | undefined;
      do {
        const answer = await ec2("DescribeSpotPriceHistory", { ...numbered("InstanceType", types), "ProductDescription.1": "Linux/UNIX", StartTime: since.toISOString(), ...(token ? { NextToken: token } : {}) });
        out.push(...items(answer, "spotPriceHistorySet").map((item) => ({ type: text(item, "instanceType") ?? "", az: text(item, "availabilityZone") ?? "", price: Number(text(item, "spotPrice") ?? NaN), at: text(item, "timestamp") ?? "" })));
        token = text(answer, "nextToken") || undefined;
      } while (token && out.length < 2000);
      return out;
    },

    // ---- SSM: commands ----
    /** Sent once, never retried (SendCommand has no token): a command must not run twice. */
    async sendCommand(instanceId: string, commands: readonly string[], timeoutSec: number): Promise<string> {
      const answer = await client.json<{ Command?: { CommandId?: string } }>(
        "ssm",
        "SendCommand",
        {
          InstanceIds: [instanceId],
          DocumentName: "AWS-RunShellScript",
          Parameters: { commands, executionTimeout: [String(timeoutSec)] },
          TimeoutSeconds: 60,
        },
        { once: true },
      );
      const id = answer.Command?.CommandId;
      if (!id) throw new Error("SendCommand answered no command id");
      return id;
    },
    async commandResult(commandId: string, instanceId: string): Promise<CommandResult | undefined> {
      try {
        const answer = await ssm<{ Status?: string; StandardOutputContent?: string; StandardErrorContent?: string }>("GetCommandInvocation", { CommandId: commandId, InstanceId: instanceId });
        return { status: answer.Status ?? "Pending", stdout: answer.StandardOutputContent ?? "", stderr: answer.StandardErrorContent ?? "" };
      } catch (error) {
        // Right after SendCommand the invocation may not exist yet (documented eventual consistency).
        if (isAwsError(error, "InvocationDoesNotExist")) return undefined;
        throw error;
      }
    },
    async ssmOnline(instanceId: string): Promise<boolean> {
      const answer = await ssm<{ InstanceInformationList?: { InstanceId?: string; PingStatus?: string }[] }>("DescribeInstanceInformation", { Filters: [{ Key: "InstanceIds", Values: [instanceId] }] });
      return (answer.InstanceInformationList ?? []).some((info) => info.InstanceId === instanceId && info.PingStatus === "Online");
    },

    // ---- SSM: Parameter Store ----
    async putParameter(name: string, value: string) {
      await ssm("PutParameter", { Name: name, Value: value, Type: "SecureString", Overwrite: true });
    },
    async getParameter(name: string, decrypt = true): Promise<string | undefined> {
      try {
        return (await ssm<{ Parameter?: { Value?: string } }>("GetParameter", { Name: name, WithDecryption: decrypt })).Parameter?.Value;
      } catch (error) {
        if (isAwsError(error, "ParameterNotFound")) return undefined;
        throw error;
      }
    },
    async parametersByPath(path: string): Promise<{ name: string; value: string }[]> {
      const out: { name: string; value: string }[] = [];
      let token: string | undefined;
      do {
        const answer = await ssm<{ Parameters?: { Name: string; Value: string }[]; NextToken?: string }>("GetParametersByPath", { Path: path, Recursive: true, WithDecryption: true, MaxResults: 10, ...(token ? { NextToken: token } : {}) });
        out.push(...(answer.Parameters ?? []).map((p) => ({ name: p.Name, value: p.Value })));
        token = answer.NextToken;
      } while (token);
      return out;
    },
    async deleteParameter(name: string) {
      try {
        await ssm("DeleteParameter", { Name: name });
      } catch (error) {
        if (!isAwsError(error, "ParameterNotFound")) throw error;
      }
    },

    // ---- STS, IAM and Service Quotas ----
    async callerIdentity(): Promise<{ account: string; arn: string }> {
      const answer = await client.query("sts", "GetCallerIdentity");
      return { account: text(answer, "GetCallerIdentityResult.Account") ?? "", arn: text(answer, "GetCallerIdentityResult.Arn") ?? "" };
    },
    /** iam:SimulatePrincipalPolicy for each action on `resource` (default `*`), with `context` (the hangar-managed tag). */
    async simulate(principalArn: string, actions: readonly string[], context: Record<string, string>, resource?: string): Promise<Map<string, string>> {
      const decisions = new Map<string, string>();
      for (let i = 0; i < actions.length; i += 100) {
        let marker: string | undefined;
        do {
          const answer = await client.query("iam", "SimulatePrincipalPolicy", {
            PolicySourceArn: principalArn,
            ...(resource ? { "ResourceArns.member.1": resource } : {}),
            ...Object.fromEntries(actions.slice(i, i + 100).map((action, j) => [`ActionNames.member.${j + 1}`, action])),
            ...Object.fromEntries(
              Object.entries(context).flatMap(([key, value], j) => [
                [`ContextEntries.member.${j + 1}.ContextKeyName`, key],
                [`ContextEntries.member.${j + 1}.ContextKeyValues.member.1`, value],
                [`ContextEntries.member.${j + 1}.ContextKeyType`, "string"],
              ]),
            ),
            ...(marker ? { Marker: marker } : {}),
          });
          for (const result of items(answer, "SimulatePrincipalPolicyResult.EvaluationResults")) decisions.set(text(result, "EvalActionName") ?? "", text(result, "EvalDecision") ?? "");
          marker = text(answer, "SimulatePrincipalPolicyResult.IsTruncated") === "true" ? text(answer, "SimulatePrincipalPolicyResult.Marker") : undefined;
        } while (marker);
      }
      return decisions;
    },
    /** Whether the account has the IAM role `name` (iam:GetRole); false on NoSuchEntity. */
    async roleExists(name: string): Promise<boolean> {
      try {
        await client.query("iam", "GetRole", { RoleName: name });
        return true;
      } catch (error) {
        if (isAwsError(error, "NoSuchEntity")) return false;
        throw error;
      }
    },
    async quota(quotaCode: string): Promise<number | undefined> {
      const answer = await client.json<{ Quota?: { Value?: number } }>("servicequotas", "GetServiceQuota", { ServiceCode: "ec2", QuotaCode: quotaCode });
      return answer.Quota?.Value;
    },
  };
}
export type AwsApi = ReturnType<typeof awsApi>;
