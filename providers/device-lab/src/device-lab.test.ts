import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cliClient, inProcessClient, runZoneConformance } from "@hangar/provider-kit";
import { connect } from "../../../packages/bundle/src/zone-cli.ts";
import { deviceLabZones, fakeLab, httpLab, type Lab } from "./index.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve)))));

/** A lab's REST API, served from a fake lab: what httpLab expects Sahara (or an adapter in front of it) to answer. */
async function labServer(lab: Lab, token = "lab-token"): Promise<string> {
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const key = decodeURIComponent(req.url!.replace(/^\/v1\/leases\/?/, ""));
    const json = (status: number, body?: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
    try {
      if (req.method === "POST") return json(201, await lab.lease(JSON.parse(Buffer.concat(chunks).toString())));
      if (req.method === "GET") return (await lab.get(key)) ? json(200, await lab.get(key)) : json(404);
      if (req.method === "DELETE") return await lab.release(key), json(204);
    } catch (error) {
      return json(409, { error: (error as Error).message });
    }
    json(405);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const expectConformant = async (results: { name: string; ok: boolean; error?: string }[]) => {
  expect(results.filter((r) => !r.ok)).toEqual([]);
  expect(results.length).toBeGreaterThan(5);
};

describe("device-lab zone plugin", () => {
  it("passes zone conformance for both kinds, in process", async () => {
    const client = inProcessClient(deviceLabZones(fakeLab({ readyAfterMs: 50 })));
    await expectConformant(await runZoneConformance(client, { kind: "vm", size: { units: { vms: 2 } }, options: { image: "ubuntu-24.04" }, pollMs: 20 }));
    await expectConformant(await runZoneConformance(client, { kind: "android-device", size: { units: { devices: 1 } }, options: { android: "14" }, pollMs: 20 }));
  });

  it("passes as a CLI provider, the way broker.yaml runs it (state lives in the lab, not the process)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "device-lab-"));
    const client = cliClient([process.execPath, join(import.meta.dirname, "bin.ts")], { env: { ...process.env, DEVICE_LAB_FAKE_STATE: join(dir, "lab.json"), DEVICE_LAB_FAKE_READY_MS: "100" } });
    await expectConformant(await runZoneConformance(client, { kind: "android-device", size: { units: { devices: 2 } }, pollMs: 100 }));
  });

  it("passes against a lab over HTTP, and the lab's refusals become Hangar errors", async () => {
    const url = await labServer(fakeLab({ readyAfterMs: 0, capacity: { vm: 2 } }));
    const client = inProcessClient(deviceLabZones(httpLab(url, "lab-token")));
    await expectConformant(await runZoneConformance(client, { kind: "vm", size: { units: { vms: 2 } }, pollMs: 10 }));
    // Out of machines: the agent hears quota_exceeded, not a stack trace.
    await expect(client.call("zoneCreate", { zoneId: "z-aaaaaaaaaaaa", envId: "e", owner: "o", kind: "vm", target: { mode: "dynamic" }, size: { units: { vms: 3 } }, options: {} })).rejects.toMatchObject({ code: "quota_exceeded" });
    const wrongToken = inProcessClient(deviceLabZones(httpLab(url, "nope")));
    await expect(wrongToken.call("zoneStatus", { zoneId: "z-aaaaaaaaaaaa" })).rejects.toMatchObject({ code: "backend_unavailable", message: expect.stringContaining("refused the plugin's credential") });
  });

  it("checks requests against what each kind takes", async () => {
    const client = inProcessClient(deviceLabZones(fakeLab()));
    const ask = (over: object) => client.call("zoneCreate", { zoneId: "z-bbbbbbbbbbbb", envId: "e", owner: "o", kind: "android-device", target: { mode: "dynamic" }, size: { units: { devices: 1 } }, options: {}, ...over });
    await expect(ask({ options: { colour: "red" } })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("no option colour") });
    await expect(ask({ size: { units: { gpus: 1 } } })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("count devices, not gpus") });
    await expect(ask({ size: { units: { devices: 9 } } })).rejects.toMatchObject({ code: "invalid_spec", message: expect.stringContaining("1 to 4 devices") });
    await expect(ask({ target: { mode: "fixed", namespace: "x" } })).rejects.toMatchObject({ code: "unsupported_field" });
    const caps = await client.call("capabilities", {});
    expect(caps).toMatchObject({ zoneKinds: ["vm", "android-device"], zoneTargets: ["dynamic"], zoneKindInfo: { vm: { apps: false, units: ["vms"] }, "android-device": { units: ["devices"], options: { android: expect.any(String) } } } });
    // It builds zones only.
    await expect(client.call("status", { envId: "x" })).rejects.toMatchObject({ code: "unsupported_field" });
  });

  it("credentials land as files and variables an agent's tools use as they are", async () => {
    const client = inProcessClient(deviceLabZones(fakeLab()));
    const base = { envId: "e", owner: "o", target: { mode: "dynamic" as const }, options: {} };
    await client.call("zoneCreate", { ...base, zoneId: "z-cccccccccccc", kind: "vm", size: { units: { vms: 2 } } });
    await client.call("zoneCreate", { ...base, zoneId: "z-dddddddddddd", kind: "android-device", size: { units: { devices: 2 } } });

    const dir = mkdtempSync(join(tmpdir(), "zone-connect-"));
    const vm = connect("z-cccccccccccc", await client.call("zoneCredentials", { zoneId: "z-cccccccccccc" }), join(dir, "vm"));
    expect(vm).toMatchObject({ env: { HANGAR_SSH_CONFIG: join(dir, "vm", "ssh_config"), HANGAR_VMS: "vm0 vm1" }, use: `. ${join(dir, "vm", "env.sh")}` });
    const sshConfig = readFileSync(join(dir, "vm", "ssh_config"), "utf8");
    expect(sshConfig).toContain(`IdentityFile ${join(dir, "vm", "keys", "vm1")}`);
    expect(sshConfig).not.toContain("${dir}");
    expect(statSync(join(dir, "vm", "keys", "vm0")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "vm", "env.sh"), "utf8")).toBe(`export HANGAR_SSH_CONFIG='${join(dir, "vm", "ssh_config")}'\nexport HANGAR_VMS='vm0 vm1'\n`);

    const device = connect("z-dddddddddddd", await client.call("zoneCredentials", { zoneId: "z-dddddddddddd" }), join(dir, "dev"));
    expect(device).toMatchObject({ env: { ADB_DEVICES: "10.30.0.10:5555 10.30.0.11:5555", ANDROID_SERIAL: "10.30.0.10:5555" }, message: expect.stringContaining("adb connect") });
  });
});
