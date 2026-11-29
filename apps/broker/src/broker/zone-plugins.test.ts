import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Template, type VerbRequest, type Zone } from "@hangar/protocol";
import { defineZoneProvider, inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

type Items<T> = { items: T[] };

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

/**
 * A stand-in zone plugin: leases VMs and Android devices that become ready `readyAfterMs` after they are
 * asked for, on the test's clock. Enough to drive the broker through a plugin's whole lifecycle.
 */
function stubPlugin(now: () => number, readyAfterMs: number) {
  const leases = new Map<string, { kind: string; count: number; at: number }>();
  const unit = (kind: string) => (kind === "vm" ? "vms" : "devices");
  const provider = defineZoneProvider({
    name: "stub",
    kinds: {
      vm: { description: "Linux VMs, reached over SSH", units: ["vms"], options: { image: "the VM image" } },
      "android-device": { description: "Android devices, reached over ADB", units: ["devices"], options: { android: "Android version" } },
    },
    zoneCreate: ({ zoneId, kind, size }) => {
      if (!leases.has(zoneId)) leases.set(zoneId, { kind, count: size.units?.[unit(kind)] ?? 1, at: now() });
      return { zoneId, handle: `stub/${zoneId}`, state: "provisioning" };
    },
    zoneStatus: ({ zoneId }) => {
      const lease = leases.get(zoneId);
      if (!lease) return { zoneId, state: "deleted" };
      return { zoneId, state: now() - lease.at >= readyAfterMs ? "ready" : "provisioning" };
    },
    zoneCredentials: ({ zoneId }) => {
      const lease = leases.get(zoneId)!;
      const addresses = Array.from({ length: lease.count }, (_, i) => `10.30.0.${10 + i}:5555`);
      return { kind: "env", env: { ADB_DEVICES: addresses.join(" ") }, files: [] };
    },
    zoneDelete: ({ zoneId }) => {
      leases.delete(zoneId);
      return { state: "deleted", removed: [] };
    },
  });
  return { provider, leases };
}

/**
 * Two environment providers: `ssh` builds no zones, `k8s` builds namespaces. A plugin, `lab`, builds VMs and
 * Android devices (the stub above). An SSH environment may have any of them, as policy allows.
 */
async function setup() {
  let now = Date.parse("2026-11-01T10:00:00Z");
  const ssh = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, zones: false })));
  const k8s = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const lab = stubPlugin(() => now, 5 * 60_000);
  const labClient = spyClient(inProcessClient(lab.provider));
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
  const bob = api(broker.url, TOKENS.bob);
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
  return { broker: broker.broker, url: broker.url, envId: created.envId, alice, bob, agent, ssh, k8s, labClient, lab, advance: (ms: number) => (now += ms) };
}

/** Reads a server-sent event stream until `done` says the events so far are enough. */
async function readEvents(url: string, token: string, done: (events: { event: string; data: unknown }[]) => boolean): Promise<{ event: string; data: unknown }[]> {
  const abort = new AbortController();
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" }, signal: abort.signal });
  const reader = response.body!.getReader();
  const events: { event: string; data: unknown }[] = [];
  let buffer = "";
  try {
    while (!done(events)) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      buffer += new TextDecoder().decode(value);
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data) events.push({ event, data: JSON.parse(data) });
      }
    }
  } finally {
    abort.abort();
  }
  return events;
}

describe("zones from plugins, for any environment", () => {
  it("pushes zones on the environment's event stream, approvals to approvers, and answers a waiting agent when its zone changes", async () => {
    const t = await setup();
    // Harnesses follow an environment's stream: its status, then its zones whenever they change.
    const streamed = readEvents(`${t.url}/v1/environments/${t.envId}/events`, TOKENS.alice, (events) =>
      events.some((e) => e.event === "zones" && (e.data as { items: Zone[] }).items.some((z) => z.state === "pending")),
    );
    const asked = (await t.agent<Zone>("POST", "/v1/environment/zones", { kind: "android-device", size: { units: { devices: 3 } }, reason: "three phones for a matrix run" })).body;
    expect(asked.state).toBe("pending");
    const events = await streamed;
    expect(events[0]).toMatchObject({ event: "status", data: { envId: t.envId } });
    const zones = events.filter((e) => e.event === "zones").at(-1)!.data as { items: Zone[] };
    expect(zones.items[0]).toMatchObject({ zoneId: asked.zoneId, state: "pending", kind: "android-device", pending: [{ type: "create" }] });

    // An approver's harness follows the requests it may decide.
    const approvals = await readEvents(`${t.url}/v1/zone-requests/events`, TOKENS.bob, (e) => e.length > 0);
    expect(approvals[0]).toMatchObject({ event: "approvals", data: { approver: true, items: [{ zoneId: asked.zoneId, kind: "android-device", kindDescription: expect.stringContaining("Android") }] } });

    // The agent waits; the approval answers it at once, not on its next poll.
    const started = Date.now();
    const waiting = t.agent<Zone>("GET", `/v1/environment/zones/${asked.zoneId}?wait=20&state=pending`);
    const requestId = (approvals[0]!.data as { items: { id: string }[] }).items[0]!.id;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await t.bob("POST", `/v1/zone-requests/${requestId}:approve`, {})).status).toBe(200);
    const answered = await waiting;
    expect(answered.body.state).toBe("provisioning");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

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
    expect(t.lab.leases.has(zoneId)).toBe(false);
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
