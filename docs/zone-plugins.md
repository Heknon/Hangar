# Writing a zone plugin

A zone is something an agent is given for a while to deploy into, test against or debug on, and gives
back. Hangar has two kinds built in: a Kubernetes namespace and a Docker network for compose apps. A zone
plugin adds more: VMs, Android devices, a database from a pool, a GPU box, a slot on a hardware rig.

A plugin builds zones for any environment, whatever runs it. An environment on SSH, Docker or Kubernetes
can have a VM from your lab, a phone from your device farm and a namespace from your cluster, as far as
its template and policy allow.

This guide walks through one for a lab that leases VMs and Android devices. The last section maps it onto
Sahara.

## What Hangar does, and what the plugin does

| Hangar | The plugin |
| --- | --- |
| Decides: the template's ceiling, policy's quota and budget, approvals | Builds what was decided |
| Keeps the record of every zone, its owner, reason and lifetime | Keeps nothing; the backend is the record |
| Releases zones when their environment goes, goes idle, or misses its checkpoint | Gives a zone back when asked, every time |
| Hands credentials to the agent (`hangar zone connect`) | Says what reaches the zone |
| Follows a zone that is still provisioning | Says how it is doing |

So the plugin is small. It answers four verbs, all keyed by Hangar's zone id:

- `zoneCreate`: build it. Idempotent: called again with the same zone id, return the same zone. Answer
  `provisioning` when it takes a while; Hangar follows it with `zoneStatus`.
- `zoneStatus`: `provisioning`, `ready`, `failed` (with a message) or `deleted`.
- `zoneCredentials`: what reaches it, as environment variables and files.
- `zoneDelete`: give it back. Deleting a zone that is already gone succeeds.

Kinds whose zones hold apps deployed through Hangar (as namespaces and compose networks do) also answer
`zoneDeploy`, `zoneApps`, `zoneRemoveApp` and `zoneLogs`. Most plugins do not: for a VM or a device,
releasing the zone is the whole promise.

## Define the kinds

```ts
import { defineZoneProvider } from "@hangar/provider-kit";

export const plugin = defineZoneProvider({
  name: "sahara",
  kinds: {
    vm: {
      description: "Linux VMs leased from the lab, reached over SSH",
      units: ["vms"],
      options: { image: "the VM image to boot, e.g. ubuntu-24.04" },
    },
    "android-device": {
      description: "Android devices leased from the lab, reached over ADB",
      units: ["devices"],
      options: { android: "Android version, e.g. 14", model: "a device model, e.g. pixel-8" },
    },
  },
  zoneCreate, zoneStatus, zoneCredentials, zoneDelete,
});
```

- **Kind names** are lowercase letters, digits and dashes. Agents ask for them by name
  (`hangar zone request --kind android-device`), templates and policy rules list them.
- **Units** are what a size counts besides CPU and memory. An agent asks for
  `--unit devices=2`; templates cap units (`max: { units: { devices: 3 } }`), policy targets grant some
  without asking (`quota: { units: { devices: 1 } }`) and rules budget them across their zones. Hangar
  does the arithmetic; the plugin reads `size.units` to know how many to build.
- **Options** are free-form strings the agent passes as they are (`--option android=14`). The plugin
  lists the ones it takes; Hangar refuses others before anyone approves the request.

`defineZoneProvider` answers `capabilities` from this, refuses kinds, units and options it does not list,
and refuses the environment verbs (it builds zones, not environments).

## Credentials

Return `{ kind: "env", env, files, message }`. In the environment, `hangar zone connect <zone>` writes each
file under the zone's directory (`~/.hangar/zones/<zone>/` by default, owner-only), writes `env.sh` with the
variables, and prints how to use them. `${dir}` in a file or a value is that directory, so a file can
point at another:

```ts
return {
  kind: "env",
  env: { HANGAR_SSH_CONFIG: "${dir}/ssh_config", HANGAR_VMS: "vm0 vm1" },
  files: [
    { path: "keys/vm0", content: privateKey, mode: 0o600 },
    { path: "ssh_config", content: "Host vm0\n  HostName 10.20.0.10\n  IdentityFile ${dir}/keys/vm0\n" },
  ],
  message: 'ssh -F "$HANGAR_SSH_CONFIG" vm0',
  expiresAt: lease.expiresAt,
};
```

Make credentials the agent's own and short-lived where the backend allows: a key made for the lease, a
token that expires. `hangar zone connect` again fetches fresh ones.

## Keep no state

Run as a CLI, a plugin starts once per call, so it cannot remember anything between calls. Run over HTTP
it may restart at any time. Either way, key everything on Hangar's zone id and ask the backend: lease the
machines under the zone id as their name or tag, look them up by it, release by it. If the backend has no
such field, keep a small table (zone id to lease id) in a store that outlives the plugin, not in memory.

## Test it

The zone conformance suite checks what every zone provider must do, against any transport:

```ts
import { cliClient, runZoneConformance } from "@hangar/provider-kit";

const results = await runZoneConformance(cliClient(["node", "src/bin.ts"]), {
  kind: "android-device",
  size: { units: { devices: 1 } },
  options: { android: "14" },
  checkCredentials: async (credentials) => { /* e.g. adb connect, or ssh true */ },
});
```

It builds a zone, checks that a second create returns the same one, waits for ready, fetches credentials,
refuses a kind the plugin does not build, and deletes the zone twice. The zone is always deleted at the
end. Run it in process while you write the plugin, then against the CLI build the broker will run.

## Run it

Add it to `broker.yaml` as a CLI or an HTTP service:

```yaml
# broker.yaml
zoneProviders:
  sahara:
    cli: [node, /opt/hangar-zone-sahara/bin.js]     # its bin calls runCli(plugin) from @hangar/provider-kit
    env: { SAHARA_URL: https://sahara.internal, SAHARA_TOKEN_FILE: /etc/hangar/sahara-token }
  # or: sahara: { http: https://hangar-sahara.internal, token: ... }   # serveProvider(plugin, port)
```

The plugin's own credential to the backend lives here, with the broker; agents never see it.

Then let a template have the kinds, and policy grant them:

```jsonc
// templates/mobile.jsonc
{ "customizations": { "hangar": { "zones": {
  "kinds": ["android-device", "vm"],
  "max": { "units": { "devices": 2, "vms": 2 }, "count": 2 }
} } } }
```

```yaml
# policy.yaml
zones:
  rules:
    - name: mobile
      match: { templates: [mobile] }
      targets:
        - { mode: dynamic, kinds: [android-device, vm], provider: sahara, quota: { units: { devices: 1, vms: 1 } } }
      budget: { units: { devices: 6 } }    # across every mobile environment's live zones
      approvers: [mobile-leads]
      maxLifetime: 8h
```

`provider` on a target picks who builds those kinds when more than one provider could; without it, the
environment's own provider is asked first, then the zone providers in order. An agent sees what it may
ask for with `hangar zone kinds`.

A target without `kinds` covers every kind, so a rule written before plugins (a `dynamic` target with a
CPU quota) also covers device zones. List `kinds` on each target once several are offered.

## From the agent's side

```sh
hangar zone kinds
hangar zone request --kind android-device --unit devices=2 --option android=14 \
  --reason "run the checkout UI tests on two phones"
hangar zone wait z-1a2b3c                 # provisioning → ready
. "$(hangar zone connect z-1a2b3c | jq -r .dir)/env.sh"
for d in $ADB_DEVICES; do adb connect "$d"; done
./gradlew connectedAndroidTest
hangar zone release z-1a2b3c              # the devices go back to the lab
```

The console shows the zone on its environment with what it is, its units and options, and where it came
from, with a Release button. The same rules apply as for every zone: past the quota an approver decides,
the zone goes with its environment, and its lifetime checkpoint asks the agent, then an approver, for more
time.

## Sahara

Sahara provisions temporary VMs and Android devices on the air-gapped network, which is the shape of the
plugin above. Each verb is a Sahara call, keyed by Hangar's zone id:

```ts
export const plugin = defineZoneProvider({
  name: "sahara",
  kinds: { vm: { units: ["vms"], options: { image: "VM image" } }, "android-device": { units: ["devices"], options: { android: "Android version", model: "device model" } } },

  async zoneCreate({ zoneId, kind, size, options, owner }) {
    // Find a reservation tagged with the zone id first: create must be idempotent.
    const existing = await sahara.findReservation({ tag: zoneId });
    const reservation = existing ?? (await sahara.reserve({
      tag: zoneId, owner,
      type: kind === "vm" ? "vm" : "android",
      count: size.units?.[kind === "vm" ? "vms" : "devices"] ?? 1,
      image: options.image, androidVersion: options.android, model: options.model,
    }));
    return { zoneId, handle: `sahara/${reservation.id}`, state: reservation.ready ? "ready" : "provisioning" };
  },

  async zoneStatus({ zoneId }) {
    const reservation = await sahara.findReservation({ tag: zoneId });
    if (!reservation) return { zoneId, state: "deleted" };
    return { zoneId, state: reservation.failed ? "failed" : reservation.ready ? "ready" : "provisioning" };
  },

  async zoneCredentials({ zoneId }) {
    const reservation = await sahara.findReservation({ tag: zoneId });
    // VMs: a key file per machine and an ssh_config; devices: the addresses to `adb connect`.
    return toCredentials(reservation);
  },

  async zoneDelete({ zoneId }) {
    const reservation = await sahara.findReservation({ tag: zoneId });
    if (reservation) await sahara.cancel(reservation.id);   // gone already: nothing to do
    return { state: "deleted", removed: [] };
  },
});
```

`sahara` is whatever client Sahara offers; `toCredentials` turns a reservation into the `env` credentials
described above.

Questions to settle with Sahara before writing it:

- **A tag or name per reservation.** Hangar's zone id must find the reservation again after a restart.
  Without one, keep a zone id to reservation id table in a database the plugin can reach.
- **Its own expiry.** If Sahara reclaims machines after a fixed time, return it as `expiresAt`: agents
  see it, and Hangar's `maxLifetime` should be shorter so the checkpoint comes first.
- **Credentials per reservation.** Prefer a key or token Sahara makes for the reservation and revokes on
  release, over a shared lab key.
- **Reaching the machines.** The environment must reach the VMs' SSH and the devices' ADB ports. On
  Kubernetes, that is the environment's network profile; on SSH or Docker hosts, the host's routes.
- **Capacity.** When Sahara has nothing free, answer with `quota_exceeded` (409 or 429 in the REST shape):
  the agent hears that the lab is full, and can wait and ask again.
