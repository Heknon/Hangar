import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance, waitForState } from "@hangar/provider-kit";
import { hetznerProvider, LABEL } from "./index.ts";

/**
 * Against a real Hetzner Cloud project: opt in with HANGAR_HETZNER_E2E=1 and the variables below. Use a project of
 * its own: the token reaches the whole project. It creates real servers and Volumes and costs money (a few cents a
 * run, billed by the hour); everything it makes is labelled hangar-managed=true and hangar-provider=<prefix>, and
 * deleted at the end. Never part of `bun run check`: without the variables it is skipped.
 *
 *   HANGAR_HETZNER_E2E=1
 *   HCLOUD_TOKEN                        a Read & Write API token of the project
 *   HANGAR_HETZNER_E2E_ALLOW_FROM       the CIDR this machine reaches the servers from (its public address, /32)
 *   HANGAR_HETZNER_E2E_BUNDLE_IMAGE     a bundle image the servers can pull
 *   HANGAR_HETZNER_E2E_LOCATIONS        default fsn1,nbg1,hel1
 *   HANGAR_HETZNER_E2E_ADDRESS          ipv4 (default), ipv6 or private
 */
const env = process.env;
const needed = ["HCLOUD_TOKEN", "HANGAR_HETZNER_E2E_ALLOW_FROM", "HANGAR_HETZNER_E2E_BUNDLE_IMAGE"];
const missing = env.HANGAR_HETZNER_E2E === "1" ? needed.filter((name) => !env[name]) : ["HANGAR_HETZNER_E2E=1"];
if (missing.length) console.warn(`skipping the real Hetzner e2e test: set ${missing.join(", ")} (it creates real servers in your project)`);

describe.skipIf(missing.length > 0)("hetzner provider on a real Hetzner Cloud project", () => {
  const prefix = `e2e-${Date.now().toString(36)}`;
  const hz = missing.length
    ? undefined
    : hetznerProvider(
        {
          allowFrom: [env.HANGAR_HETZNER_E2E_ALLOW_FROM!],
          locations: (env.HANGAR_HETZNER_E2E_LOCATIONS ?? "fsn1,nbg1,hel1").split(",").filter(Boolean) as never,
          address: (env.HANGAR_HETZNER_E2E_ADDRESS ?? "ipv4") as "ipv4" | "ipv6" | "private",
          bundleImage: env.HANGAR_HETZNER_E2E_BUNDLE_IMAGE!,
          namePrefix: prefix,
          stateDir: mkdtempSync(join(tmpdir(), "hangar-hetzner-e2e-")),
          pollMs: 3000,
        },
        // The labels' key: any value of 16 characters or more, the same for every process of one deployment.
        { token: env.HCLOUD_TOKEN!, key: `e2e-key-${prefix}-0123456789` },
      );
  afterAll(async () => {
    // Whatever a failed run left: the reaper removes every resource of this prefix whose environment is gone.
    if (hz) await hz.reap().catch(() => undefined);
  });

  it("probes the project: locations, server types and what it already holds", async () => {
    const probe = await inProcessClient(hz!).call("probe", { scope: {} });
    expect(probe.results.locations?.available).toBe(true);
    expect(probe.results["instance-types"]?.available).toBe(true);
  }, 120_000);

  it("passes provider-kit conformance on a real server", async () => {
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 2, memory: "4gb" } } });
    const results = await runConformance(inProcessClient(hz!), { spec, runtimes: [{ name: "echo" }], timeoutMs: 20 * 60_000, log: (line) => console.log(line) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  }, 40 * 60_000);

  it("parks and resumes (the server replaced, the Volume kept), stops, and leaves nothing behind", async () => {
    const client = inProcessClient(hz!);
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 2, memory: "4gb" } } });
    const { envId } = await client.call("create", { requestId: `e2e-${Date.now()}`, owner: "e2e", spec, specHash: "e2e", labels: {}, runtimes: [], secrets: {} } as never);
    await waitForState(client, envId, ["ready"], { timeoutMs: 20 * 60_000, intervalMs: 5000 });
    for (const level of ["park", "stop"] as const) {
      await client.call("pause", { envId, level });
      await waitForState(client, envId, ["paused"], { timeoutMs: 15 * 60_000, intervalMs: 5000 });
      await client.call("resume", { envId });
      await waitForState(client, envId, ["ready"], { timeoutMs: 20 * 60_000, intervalMs: 5000 });
    }
    await client.call("delete", { envId });
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      await hz!.reap();
      const mine = { [LABEL.provider]: hz!.config.namePrefix };
      const left = [...(await hz!.api.servers(mine)).map((s) => `server ${s.id}`), ...(await hz!.api.volumes(mine)).map((v) => `volume ${v.id}`)];
      if (!left.length) break;
      if (Date.now() > deadline) throw new Error(`left behind: ${left.join(", ")}`);
      await Bun.sleep(10_000);
    }
  }, 60 * 60_000);
});
