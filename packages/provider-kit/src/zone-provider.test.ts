import { describe, expect, it } from "bun:test";
import { inProcessClient } from "./client.ts";
import { runZoneConformance } from "./zone-conformance.ts";
import { defineZoneProvider } from "./zone-provider.ts";

/** The smallest zone plugin: VMs held in a map, ready after `readyPolls` status checks. */
function mapPlugin(readyPolls = 2) {
  const zones = new Map<string, { polls: number }>();
  return defineZoneProvider({
    name: "map",
    kinds: { vm: { units: ["vms"], options: { image: "the VM image" } } },
    zoneCreate: ({ zoneId }) => {
      if (!zones.has(zoneId)) zones.set(zoneId, { polls: 0 });
      return { zoneId, handle: `map/${zoneId}`, state: "provisioning" };
    },
    zoneStatus: ({ zoneId }) => {
      const zone = zones.get(zoneId);
      if (!zone) return { zoneId, state: "deleted" };
      zone.polls++;
      return { zoneId, state: zone.polls >= readyPolls ? "ready" : "provisioning" };
    },
    zoneCredentials: () => ({ kind: "env", env: { HANGAR_VMS: "vm0" }, files: [{ path: "keys/vm0", content: "key", mode: 0o600 }] }),
    zoneDelete: ({ zoneId }) => (zones.delete(zoneId), { state: "deleted", removed: [] }),
  });
}

describe("defineZoneProvider", () => {
  it("passes zone conformance: kinds advertised, idempotent create, followed to ready, credentials, deleted twice", async () => {
    const results = await runZoneConformance(inProcessClient(mapPlugin()), { size: { units: { vms: 1 } }, options: { image: "ubuntu" }, pollMs: 1 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("answers capabilities from its kinds, refuses what they do not take, and builds no environments", async () => {
    const client = inProcessClient(mapPlugin());
    expect(await client.call("capabilities", {})).toMatchObject({
      provider: { name: "map" },
      zoneKinds: ["vm"],
      zoneTargets: ["dynamic"],
      zoneKindInfo: { vm: { apps: false, units: ["vms"], options: { image: "the VM image" } } },
    });
    const ask = (over: object) => client.call("zoneCreate", { zoneId: "z-aaaaaaaaaaaa", envId: "e", owner: "o", kind: "vm", target: { mode: "dynamic" }, size: { units: { vms: 1 } }, options: {}, ...over });
    await expect(ask({ kind: "phone" })).rejects.toMatchObject({ code: "unsupported_field" });
    await expect(ask({ options: { colour: "red" } })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("no option colour") });
    await expect(ask({ size: { units: { gpus: 1 } } })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("count vms, not gpus") });
    await expect(ask({ target: { mode: "fixed", namespace: "x" } })).rejects.toMatchObject({ code: "unsupported_field" });
    await expect(client.call("status", { envId: "x" })).rejects.toMatchObject({ code: "unsupported_field" });
  });
});
