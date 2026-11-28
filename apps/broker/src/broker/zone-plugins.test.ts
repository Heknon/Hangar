import { afterEach, describe, expect, it } from "vitest";
import { Policy, type Environment, type Template, type VerbRequest, type Zone } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { deviceLabZones, fakeLab } from "@hangar/zone-device-lab";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

type Items<T> = { items: T[] };

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

/**
 * Two environment providers: `ssh` builds no zones, `k8s` builds namespaces. A plugin, `lab`, builds VMs and
 * Android devices. An SSH environment may have any of them, as policy allows.
 */
async function setup() {
  let now = Date.parse("2026-11-01T10:00:00Z");
  const ssh = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, zones: false })));
  const k8s = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const lab = fakeLab({ readyAfterMs: 5 * 60_000, now: () => now, capacity: { "android-device": 3 } });
  const labClient = spyClient(inProcessClient(deviceLabZones(lab, { name: "sahara" })));
  const policy = Policy.parse({
    ...testPolicy({ running: 5, total: 20 }),
    zones: {
      rules: [
        {
          name: "mobile",
          match: { users: ["alice"] },
          targets: [
            { mode: "dynamic", kinds: ["android-device", "vm"], provider: "lab", maxPerEnv: 2, quota: { units: { devices: 2, vms: 1 } } },
            { mode: "dynamic", kinds: ["namespace"], provider: "k8s", quota: { cpus: 4, memory: "8gb" } },
          ],
          budget: { units: { devices: 3 } },
          approvers: ["bob"],
        },
      ],
    },
  });
  const templates = new Map<string, Template>([
    ...testTemplates(),
    ["mobile", { name: "mobile", spec: { image: "registry.internal/base:1", customizations: { hangar: { zones: { kinds: ["android-device", "vm", "namespace"], max: { units: { devices: 3, vms: 2 }, cpus: 8, memory: "16gb", count: 3 } } } } } }],
  ]);
  const broker = await startBroker(testConfig(tempDir()), {
    db: testDb(),
    providers: { ssh, k8s },
    zoneProviders: { lab: labClient },
    policy,
    templates,
    eventPollMs: 20,
    reaper: false,
    now: () => now,
  });
  running.push(broker);
  const alice = api(broker.url, TOKENS.alice);
  const created = (await alice<Environment>("POST", "/v1/environments", { template: "mobile", provider: "ssh" })).body;
  const token = (ssh.calls.filter((c) => c.verb === "create").at(-1)!.request as VerbRequest<"create">).hangar!.token;
  const agent = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${broker.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T & { error?: { code: string; message: string } } };
  };
  return { broker: broker.broker, envId: created.envId, alice, agent, ssh, k8s, labClient, lab, advance: (ms: number) => (now += ms) };
}

describe("zones from plugins, for any environment", () => {
  it("lists what the environment may ask for, from whichever provider builds it", async () => {
    const t = await setup();
    const kinds = (await t.agent<Items<{ kind: string; provider: string; info: { apps: boolean; units: string[] } }>>("GET", "/v1/environment/zones:kinds")).body.items;
    expect(kinds.map((k) => [k.kind, k.provider, k.info.apps, k.info.units])).toEqual([
      ["namespace", "k8s", true, []],
      ["vm", "lab", false, ["vms"]],
      ["android-device", "lab", false, ["devices"]],
    ]);
  });

  it("an SSH environment gets Android devices from the lab: provisioning, followed to ready, credentials, released back", async () => {
    const t = await setup();
    const asked = await t.agent<Zone>("POST", "/v1/environment/zones", { kind: "android-device", size: { units: { devices: 2 } }, options: { android: "14" }, reason: "UI tests on two phones" });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ kind: "android-device", provider: "lab", state: "provisioning", options: { android: "14" }, kindInfo: { apps: false, units: ["devices"] } });
    const zoneId = asked.body.zoneId;
    expect(t.labClient.calls.find((c) => c.verb === "zoneCreate")!.request).toMatchObject({ kind: "android-device", env: { local: false }, size: { units: { devices: 2 } } });
    // Neither environment provider was asked.
    expect(t.ssh.calls.some((c) => c.verb.startsWith("zone")) || t.k8s.calls.some((c) => c.verb.startsWith("zone"))).toBe(false);

    // Not ready yet: no credentials.
    expect((await t.agent("GET", `/v1/environment/zones/${zoneId}/credentials`)).status).toBe(409);
    t.advance(5 * 60_000);
    expect((await t.agent<Zone>("GET", `/v1/environment/zones/${zoneId}`)).body.state).toBe("ready");
    const credentials = (await t.agent<{ kind: string; env: Record<string, string> }>("GET", `/v1/environment/zones/${zoneId}/credentials`)).body;
    expect(credentials).toMatchObject({ kind: "env", env: { ADB_DEVICES: expect.stringContaining(":5555 ") } });

    // The owner sees the same, and releases it: the lease goes back to the lab.
    expect((await t.alice<Items<Zone>>("GET", `/v1/environments/${t.envId}/zones`)).body.items[0]).toMatchObject({ provider: "lab", state: "ready" });
    expect((await t.alice<Zone>("DELETE", `/v1/environments/${t.envId}/zones/${zoneId}`)).body.state).toBe("released");
    expect(await t.lab.get(zoneId)).toBeUndefined();
  });

  it("an SSH environment gets a namespace from the Kubernetes provider, without the environment egress it cannot use", async () => {
    const t = await setup();
    const zone = (await t.agent<Zone>("POST", "/v1/environment/zones", { kind: "namespace", size: { cpus: 2, memory: "4gb" }, reason: "integration tests" })).body;
    expect(zone).toMatchObject({ state: "ready", provider: "k8s", kind: "namespace" });
    expect(t.k8s.calls.find((c) => c.verb === "zoneCreate")!.request).toMatchObject({ env: { local: false } });
    expect((await t.agent<{ kind: string }>("GET", `/v1/environment/zones/${zone.zoneId}/credentials`)).body.kind).toBe("kubeconfig");
  });

  it("units count against quota, the rule's budget and the template, like CPUs do", async () => {
    const t = await setup();
    const phones = (n: number) => t.agent<Zone>("POST", "/v1/environment/zones", { kind: "android-device", size: { units: { devices: n } }, reason: "regression run" });
    // Past the 2 granted without asking: an approver decides.
    const three = (await phones(3)).body;
    expect(three).toMatchObject({ state: "pending", pending: [{ exceeds: "3 devices is over the 2 devices granted without approval" }] });
    await t.agent("DELETE", `/v1/environment/zones/${three.zoneId}`);
    expect((await phones(2)).body.state).toBe("provisioning");
    // Two held, a third fits the template's 3 devices; a fourth is past the template's ceiling, which no approver lifts.
    expect((await phones(1)).body.state).toBe("provisioning");
    const fourth = await phones(1);
    expect([fourth.status, fourth.body.error?.code, fourth.body.error?.message]).toEqual([429, "quota_exceeded", expect.stringContaining("4 devices")]);
    // Asking a kind for units it does not count, or an option it does not take, is refused before anyone approves.
    const wrong = await t.agent("POST", "/v1/environment/zones", { kind: "vm", size: { units: { vms: 1 } }, options: { colour: "red" }, reason: "x" });
    expect([wrong.status, wrong.body.error?.message]).toEqual([400, expect.stringContaining("take no option colour")]);
  });
});
