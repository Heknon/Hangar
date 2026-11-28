import { HangarError, type ParsedRequest, type VerbResponseInput, type ZoneCredentials } from "@hangar/protocol";
import { defineZoneProvider, type Provider } from "@hangar/provider-kit";
import type { Lab, Lease, MachineKind } from "./lab.ts";

export * from "./lab.ts";

/** Each kind's unit: the size an agent asks for is how many machines. */
const UNIT: Record<MachineKind, string> = { vm: "vms", "android-device": "devices" };

/**
 * Hangar zones from a lab: `vm` (SSH into leased VMs) and `android-device` (ADB to leased devices). A zone is
 * a lease; releasing the zone returns every machine in it. The plugin keeps no state: the lab is the record.
 */
export function deviceLabZones(lab: Lab, options: { name?: string; maxPerZone?: number } = {}): Provider {
  const name = options.name ?? "device-lab";
  const maxPerZone = options.maxPerZone ?? 4;
  const mustLease = async (zoneId: string): Promise<Lease> => {
    const lease = await lab.get(zoneId);
    if (!lease || lease.state === "released") throw new HangarError("not_found", `zone ${zoneId} has no lease in the lab`);
    return lease;
  };
  return defineZoneProvider({
    name,
    version: "0.1.0",
    kinds: {
      vm: {
        description: "Linux VMs leased from the lab, reached over SSH",
        units: ["vms"],
        options: { image: "the VM image to boot, e.g. ubuntu-24.04", flavor: "the lab's machine size, e.g. m.large" },
      },
      "android-device": {
        description: "Android devices leased from the lab, reached over ADB",
        units: ["devices"],
        options: { android: "Android version, e.g. 14", model: "a device model, e.g. pixel-8" },
      },
    },

    async zoneCreate({ zoneId, envId, owner, kind, size, options: asked }: ParsedRequest<"zoneCreate">): Promise<VerbResponseInput<"zoneCreate">> {
      const machineKind = kind as MachineKind;
      const count = size.units?.[UNIT[machineKind]] ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > maxPerZone) throw new HangarError("invalid_spec", `a ${kind} zone holds 1 to ${maxPerZone} ${UNIT[machineKind]}, not ${count}`, { path: "size.units" });
      const lease = await lab.lease({ key: zoneId, kind: machineKind, count, options: asked, owner, envId });
      if (lease.state === "failed") throw new HangarError("backend_unavailable", lease.message ?? "the lab could not lease the machines");
      return { zoneId, handle: `${name}/${zoneId}`, state: lease.state === "ready" ? "ready" : "provisioning", warnings: lease.expiresAt ? [`the lab takes the lease back at ${lease.expiresAt}`] : [] };
    },

    async zoneStatus({ zoneId }: ParsedRequest<"zoneStatus">): Promise<VerbResponseInput<"zoneStatus">> {
      const lease = await lab.get(zoneId);
      if (!lease || lease.state === "released") return { zoneId, state: "deleted" };
      return {
        zoneId,
        state: lease.state === "pending" ? "provisioning" : lease.state,
        handle: `${name}/${zoneId}`,
        used: { units: { [UNIT[lease.kind]]: lease.machines.length } },
        ...(lease.message ? { message: lease.message } : {}),
      };
    },

    async zoneCredentials({ zoneId }: ParsedRequest<"zoneCredentials">): Promise<VerbResponseInput<"zoneCredentials">> {
      const lease = await mustLease(zoneId);
      if (lease.state !== "ready") throw new HangarError("conflict", `zone ${zoneId} is not ready yet (${lease.state})`);
      return lease.kind === "vm" ? vmCredentials(lease) : deviceCredentials(lease);
    },

    async zoneDelete({ zoneId }: ParsedRequest<"zoneDelete">): Promise<VerbResponseInput<"zoneDelete">> {
      await lab.release(zoneId);
      return { state: "deleted", removed: [] };
    },
  });
}

/** SSH: one key file per VM, and an ssh_config naming them vm0, vm1, …, so `ssh -F $HANGAR_SSH_CONFIG vm0` works. */
export function vmCredentials(lease: Lease): ZoneCredentials {
  const files: { path: string; content: string; mode: number }[] = [];
  const hosts = lease.machines.map((m, i) => {
    if (!m.privateKey) throw new HangarError("backend_unavailable", `the lab gave VM ${m.id} no key`);
    files.push({ path: `keys/vm${i}`, content: m.privateKey.endsWith("\n") ? m.privateKey : `${m.privateKey}\n`, mode: 0o600 });
    return `Host vm${i}\n  HostName ${m.host}\n  Port ${m.port}\n  User ${m.user ?? "root"}\n  IdentityFile \${dir}/keys/vm${i}\n  IdentitiesOnly yes\n  StrictHostKeyChecking accept-new\n  UserKnownHostsFile \${dir}/known_hosts\n`;
  });
  // `hangar-zone connect` replaces ${dir} with the zone's directory, in files and variables alike.
  files.push({ path: "ssh_config", content: hosts.join("\n"), mode: 0o600 });
  return {
    kind: "env",
    env: { HANGAR_SSH_CONFIG: "${dir}/ssh_config", HANGAR_VMS: lease.machines.map((_, i) => `vm${i}`).join(" ") },
    files,
    message: `ssh -F "$HANGAR_SSH_CONFIG" vm0 (hosts: ${lease.machines.map((_, i) => `vm${i}`).join(", ")})`,
    ...(lease.expiresAt ? { expiresAt: lease.expiresAt } : {}),
  };
}

/** ADB: the addresses to `adb connect`, and ANDROID_SERIAL set to the first so adb commands pick it. */
export function deviceCredentials(lease: Lease): ZoneCredentials {
  const addresses = lease.machines.map((m) => `${m.host}:${m.port}`);
  const notes = lease.machines.flatMap((m) => Object.entries(m.notes ?? {}).map(([k, v]) => `${m.id} ${k}: ${v}`));
  return {
    kind: "env",
    env: { ADB_DEVICES: addresses.join(" "), ANDROID_SERIAL: lease.machines[0]?.serial ?? addresses[0] ?? "" },
    files: [{ path: "devices.txt", content: `${addresses.join("\n")}\n`, mode: 0o644 }],
    message: `for d in $ADB_DEVICES; do adb connect "$d"; done${notes.length ? `. ${notes.join("; ")}` : ""}`,
    ...(lease.expiresAt ? { expiresAt: lease.expiresAt } : {}),
  };
}
