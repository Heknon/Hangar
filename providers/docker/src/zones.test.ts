import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parse } from "yaml";
import { describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { dockerProvider } from "./index.ts";
import { prepareCompose } from "./zones.ts";
import { silentLogger } from "@hangar/telemetry";

const zone = { zoneId: "z-abc", envId: "env-1", network: "hangar-z-abc", cpus: 2, memory: "1gb" };

describe("compose files in a zone", () => {
  it("joins the zone's network, labels services and caps them at the zone's size", () => {
    const out = parse(prepareCompose("services:\n  api: { image: nginx, cpus: 8, mem_limit: 512m, volumes: [data:/var/lib] }\nvolumes: { data: {} }\n", zone, "web"));
    expect(out.services.api).toMatchObject({
      image: "nginx",
      cpus: 2,
      mem_limit: 512_000_000,
      networks: ["zone"],
      labels: { "dev.hangar.zone": "z-abc", "dev.hangar.zone-env": "env-1", "dev.hangar.app": "web" },
    });
    expect(out.networks).toEqual({ zone: { name: "hangar-z-abc", external: true } });
    expect(out.volumes.data.labels).toEqual({ "dev.hangar.zone": "z-abc", "dev.hangar.app": "web" });
  });

  it("refuses what would reach the host or leave the zone", () => {
    const refuse = (file: string) => expect(() => prepareCompose(file, zone, "web")).toThrow(expect.objectContaining({ code: "policy_denied" }));
    refuse("services:\n  a: { image: x, ports: ['80:80'] }\n");
    refuse("services:\n  a: { image: x, privileged: true }\n");
    refuse("services:\n  a: { image: x, network_mode: host }\n");
    refuse("services:\n  a: { image: x, volumes: ['/etc:/host-etc'] }\n");
    refuse("services:\n  a: { image: x, volumes: ['./src:/src'] }\n");
    refuse("services:\n  a: { image: x, volumes: [{ type: bind, source: /, target: /h }] }\n");
    refuse("services:\n  a: { image: x, cap_add: [SYS_ADMIN] }\n");
    refuse("services:\n  a: { image: x, devices: ['/dev/kvm'] }\n");
    refuse("services:\n  a: { image: x }\nvolumes: { v: { driver_opts: { type: none, o: bind, device: /etc } } }\n");
    refuse("services:\n  a: { image: x }\nnetworks: { other: {} }\n");
    refuse("services:\n  a: { build: . }\n");
    expect(() => prepareCompose("services:\n  a: { command: [sh] }\n", zone, "web")).toThrow(/needs an image/);
  });
});

const hasDocker = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasDocker)("compose zones on a real Docker daemon", () => {
  // Names of this run's own: another worktree may run this test against the same daemon at the same time.
  const run = randomBytes(3).toString("hex");
  const PREFIX = `hangar-zt${run}`;
  const ZONE = `z-dock${run}`;
  const client = inProcessClient(dockerProvider({ namePrefix: PREFIX, bundleDir: "/nonexistent" }, { logger: silentLogger }));
  const app = `
services:
  web:
    image: mirror.gcr.io/library/busybox:1.37
    command: ["sh", "-c", "mkdir -p /www && echo zone-ok > /www/index.html && httpd -f -p 8080 -h /www"]
    expose: ["8080"]
  probe:
    image: mirror.gcr.io/library/busybox:1.37
    command: ["sh", "-c", "sleep 2; wget -qO- http://web:8080/ && echo reached-web && sleep 3600"]
    depends_on: [web]
`;

  it("deploys, lists, logs and removes apps; releasing the zone removes everything it made", async () => {
    const size = { cpus: 1, memory: "1gb" };
    const created = await client.call("zoneCreate", { zoneId: ZONE, envId: "env-none", owner: "alice", kind: "compose", target: { mode: "dynamic" }, size });
    expect(created).toMatchObject({ handle: `${PREFIX}-${ZONE}`, state: "ready" });
    // No environment container in this test: the zone still comes up, and says so.
    expect(created.warnings[0]).toMatch(/not connected/);
    expect(await client.call("zoneCredentials", { zoneId: ZONE })).toMatchObject({ kind: "network", network: `${PREFIX}-${ZONE}` });

    const deployed = await client.call("zoneDeploy", { zoneId: ZONE, app: "site", manifest: app });
    expect(deployed.objects.map((o) => o.name).sort()).toEqual(["probe", "web"]);
    // Services reach each other by name on the zone's network.
    let lines: string[] = [];
    for (let i = 0; i < 20 && !lines.some((l) => l.includes("reached-web")); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      lines = (await client.call("zoneLogs", { zoneId: ZONE, app: "site", tail: 50 })).sources.flatMap((s) => s.lines);
    }
    expect(lines).toContain("zone-ok");
    expect(lines).toContain("reached-web");
    expect((await client.call("zoneApps", { zoneId: ZONE })).items).toMatchObject([{ name: "site", state: "ready" }]);
    // The services are capped at the zone's size.
    const cpus = execFileSync("docker", ["inspect", "-f", "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}", `${PREFIX}-${ZONE}-site-web-1`], { encoding: "utf8" }).trim();
    expect(cpus).toBe("250000000 256000000");
    // A deploy past the zone's size is refused before anything runs.
    await expect(client.call("zoneDeploy", { zoneId: ZONE, app: "big", manifest: "services:\n  hog: { image: mirror.gcr.io/library/busybox:1.37, cpus: 1, command: [sleep, '60'] }\n" })).rejects.toMatchObject({ code: "quota_exceeded" });

    await client.call("zoneDeploy", { zoneId: ZONE, app: "other", manifest: "services:\n  idle: { image: mirror.gcr.io/library/busybox:1.37, command: [sleep, '3600'] }\nvolumes: { scratch: {} }\n" });
    expect(await client.call("zoneRemoveApp", { zoneId: ZONE, app: "other" })).toEqual({ removed: ["Service/idle"] });
    expect(await client.call("zoneDelete", { zoneId: ZONE })).toEqual({ state: "deleted", removed: ["site"] });
    // Nothing of the zone is left: no containers, volumes or network carrying its label.
    for (const kind of ["ps -a", "volume ls", "network ls"]) {
      expect(execFileSync("docker", [...kind.split(" "), "-q", "--filter", `label=dev.hangar.zone=${ZONE}`], { encoding: "utf8" }).trim()).toBe("");
    }
  }, 180_000);
});
