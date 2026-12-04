import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance, waitForState } from "@hangar/provider-kit";
import { awsProvider, TAG } from "./index.ts";

/**
 * Against a real AWS account: opt in with HANGAR_AWS_E2E=1 and the variables below, from the account the setup
 * template (deploy/terraform/hangar-aws, or the CloudFormation template) prepared. It launches real instances and
 * costs money (a few cents a run); everything it makes is tagged hangar-managed=true and hangar-provider=<prefix>,
 * and deleted at the end. Never part of `bun run check`: without the variables it is skipped.
 *
 *   HANGAR_AWS_E2E=1
 *   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (AWS_SESSION_TOKEN)   the base credentials
 *   HANGAR_AWS_E2E_REGION, HANGAR_AWS_E2E_ROLE_ARN, HANGAR_AWS_E2E_EXTERNAL_ID
 *   HANGAR_AWS_E2E_BUNDLE_IMAGE                                     a bundle image the instances can pull
 *   HANGAR_AWS_E2E_INSTANCE_PROFILE (default hangar-instance), HANGAR_AWS_E2E_SUBNETS, HANGAR_AWS_E2E_SECURITY_GROUPS
 */
const env = process.env;
const needed = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "HANGAR_AWS_E2E_REGION", "HANGAR_AWS_E2E_ROLE_ARN", "HANGAR_AWS_E2E_EXTERNAL_ID", "HANGAR_AWS_E2E_BUNDLE_IMAGE"];
const missing = env.HANGAR_AWS_E2E === "1" ? needed.filter((name) => !env[name]) : ["HANGAR_AWS_E2E=1"];
if (missing.length) console.warn(`skipping the real AWS e2e test: set ${missing.join(", ")} (it launches real instances in your account)`);

describe.skipIf(missing.length > 0)("aws provider on a real AWS account", () => {
  const prefix = `e2e-${Date.now().toString(36)}`;
  const provider = () =>
    awsProvider(
      {
        region: env.HANGAR_AWS_E2E_REGION!,
        roleArn: env.HANGAR_AWS_E2E_ROLE_ARN!,
        externalId: env.HANGAR_AWS_E2E_EXTERNAL_ID!,
        instanceProfile: env.HANGAR_AWS_E2E_INSTANCE_PROFILE ?? "hangar-instance",
        subnetIds: (env.HANGAR_AWS_E2E_SUBNETS ?? "").split(",").filter(Boolean),
        securityGroupIds: (env.HANGAR_AWS_E2E_SECURITY_GROUPS ?? "").split(",").filter(Boolean),
        bundleImage: env.HANGAR_AWS_E2E_BUNDLE_IMAGE!,
        namePrefix: prefix,
        pollMs: 3000,
      },
      { credentials: () => ({ accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY!, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) }) },
    );
  const aws = missing.length ? undefined : provider();
  afterAll(async () => {
    // Whatever a failed run left: the reaper removes every resource of this prefix whose environment is gone.
    if (aws) await aws.reap().catch(() => undefined);
  });

  it("probes the account", async () => {
    const probe = await inProcessClient(aws!).call("probe", { scope: {} });
    expect(probe.results["instance-types"]?.available).toBe(true);
  }, 120_000);

  it("passes provider-kit conformance on a real instance", async () => {
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 2, memory: "4gb" } } });
    const results = await runConformance(inProcessClient(aws!), { spec, runtimes: [{ name: "echo" }], timeoutMs: 20 * 60_000, log: (line) => console.log(line) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  }, 40 * 60_000);

  it("hibernates and resumes an on-demand environment, then leaves nothing behind", async () => {
    const client = inProcessClient(aws!);
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 2, memory: "4gb" } } });
    const { envId } = await client.call("create", { requestId: `e2e-${Date.now()}`, owner: "e2e", spec, specHash: "e2e", labels: {}, runtimes: [], secrets: {} } as never);
    await waitForState(client, envId, ["ready"], { timeoutMs: 20 * 60_000, intervalMs: 5000 });
    await client.call("pause", { envId, level: "suspend" });
    await waitForState(client, envId, ["paused"], { timeoutMs: 15 * 60_000, intervalMs: 5000 });
    await client.call("resume", { envId });
    await waitForState(client, envId, ["ready"], { timeoutMs: 20 * 60_000, intervalMs: 5000 });
    await client.call("delete", { envId });
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      await aws!.reap();
      const left = [...(await aws!.api.instances({ [TAG.provider]: prefix }, ["pending", "running", "stopping", "stopped"])), ...(await aws!.api.volumes({ [TAG.provider]: prefix }))];
      if (!left.length) break;
      if (Date.now() > deadline) throw new Error(`left behind: ${left.map((r) => ("instanceId" in r ? r.instanceId : r.volumeId)).join(", ")}`);
      await Bun.sleep(10_000);
    }
  }, 60 * 60_000);
});
