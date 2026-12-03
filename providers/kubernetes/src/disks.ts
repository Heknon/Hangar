import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { HangarError, type DiskSource, type ProbeCheck, type ProbeResult, type ProbeScope } from "@hangar/protocol";
import type { KubernetesConfig } from "./config.ts";
import type { KubeClient, KubeObject } from "./kube.ts";
import { LABEL, paths } from "./manifests.ts";

/**
 * Disks the kubernetes provider can copy (next.md section 6): a PersistentVolumeClaim cloned from another
 * (`volume-clone`, CSI drivers only) or made from a VolumeSnapshot (`volume-snapshot`, with the
 * external-snapshotter's CRDs and a VolumeSnapshotClass for the storage class's driver). Whether either works
 * depends on the cluster and on this identity's RBAC in this namespace, which `probe` checks for real.
 */

export const SNAPSHOT_GROUP = "snapshot.storage.k8s.io";
const SNAPSHOT_API = `/apis/${SNAPSHOT_GROUP}/v1`;
export const volumeSnapshots = (ns: string) => `${SNAPSHOT_API}/namespaces/${ns}/volumesnapshots`;
const STORAGE_API = "/apis/storage.k8s.io/v1";
const DEFAULT_CLASS = "storageclass.kubernetes.io/is-default-class";
const DEFAULT_SNAPSHOT_CLASS = "snapshot.storage.kubernetes.io/is-default-class";
/** Objects a probe creates to try a method for real, and deletes again. */
const PROBE_ROLE = "probe";

export interface DiskContext {
  kube: KubeClient;
  config: KubernetesConfig;
  now: () => number;
  /** How long a probe's test objects may take to bind or be ready, and a disk snapshot to restore from. */
  probeWaitMs?: number;
  pollMs?: number;
}

const is = (error: unknown, ...codes: string[]) => error instanceof HangarError && codes.includes(error.code);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether this identity may `verb` `resource` in the namespace (a SelfSubjectAccessReview). */
async function allowed(ctx: DiskContext, verb: string, group: string, resource: string): Promise<boolean> {
  const review = await ctx.kube.request<{ status?: { allowed?: boolean } }>("POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", {
    apiVersion: "authorization.k8s.io/v1",
    kind: "SelfSubjectAccessReview",
    spec: { resourceAttributes: { namespace: ctx.config.namespace, verb, group, resource } },
  });
  return review.status?.allowed === true;
}

interface StorageClass {
  name?: string | undefined;
  provisioner?: string | undefined;
  binding?: string | undefined;
  /** Why the class could not be read. */
  error?: string | undefined;
  /** This identity may not read StorageClasses: the class is unknown, not missing. */
  unreadable?: boolean | undefined;
}

/** The storage class a disk gets: the named one, else the cluster's default. */
async function storageClass(ctx: DiskContext, name: string | undefined): Promise<StorageClass> {
  const of = (object: KubeObject): StorageClass => ({ name: object.metadata.name, provisioner: object.provisioner as string | undefined, binding: object.volumeBindingMode as string | undefined });
  try {
    if (name) {
      const found = await ctx.kube.request<KubeObject | undefined>("GET", `${STORAGE_API}/storageclasses/${name}`, undefined, { allow404: true });
      return found ? of(found) : { name, error: `storage class ${name} does not exist` };
    }
    const list = await ctx.kube.request<{ items?: KubeObject[] }>("GET", `${STORAGE_API}/storageclasses`);
    const fallback = (list.items ?? []).find((sc) => sc.metadata.annotations?.[DEFAULT_CLASS] === "true");
    return fallback ? of(fallback) : { error: "the cluster has no default storage class, and the provider names none (storageClass)" };
  } catch (error) {
    if (is(error, "forbidden")) return { ...(name ? { name } : {}), unreadable: true };
    throw error;
  }
}

/** Whether the provisioner is a CSI driver (only CSI drivers clone volumes); undefined when that cannot be read. */
async function isCsi(ctx: DiskContext, provisioner: string): Promise<boolean | undefined> {
  try {
    return (await ctx.kube.request<KubeObject | undefined>("GET", `${STORAGE_API}/csidrivers/${provisioner}`, undefined, { allow404: true })) !== undefined;
  } catch (error) {
    if (is(error, "forbidden")) return undefined;
    throw error;
  }
}

/** Whether the cluster serves the VolumeSnapshot API (the external-snapshotter CRDs). */
async function hasSnapshotApi(ctx: DiskContext): Promise<boolean> {
  return (await ctx.kube.request<KubeObject | undefined>("GET", SNAPSHOT_API, undefined, { allow404: true })) !== undefined;
}

/** The VolumeSnapshotClass for a driver (its default one first); `forbidden` when the classes cannot be read. */
async function snapshotClassFor(ctx: DiskContext, driver: string): Promise<string | undefined | "forbidden"> {
  try {
    const list = await ctx.kube.request<{ items?: KubeObject[] }>("GET", `${SNAPSHOT_API}/volumesnapshotclasses`);
    const classes = (list.items ?? []).filter((c) => c.driver === driver);
    return (classes.find((c) => c.metadata.annotations?.[DEFAULT_SNAPSHOT_CLASS] === "true") ?? classes[0])?.metadata.name;
  } catch (error) {
    if (is(error, "forbidden")) return "forbidden";
    throw error;
  }
}

const NO_SNAPSHOT_API = `no VolumeSnapshot API on this cluster: the external-snapshotter CRDs (${SNAPSHOT_GROUP}) are not installed`;
const notCsi = (sc: StorageClass) => `storage class ${sc.name} uses provisioner ${sc.provisioner}, which is not a CSI driver; cloning a disk needs one`;

/** Waits until `check` says done (or fails), up to `ms`. */
async function until(ctx: DiskContext, ms: number, check: () => Promise<{ done: boolean; error?: string }>): Promise<{ done: boolean; error?: string }> {
  const deadline = ctx.now() + ms;
  for (;;) {
    const state = await check();
    if (state.done || state.error) return state;
    if (ctx.now() > deadline) return state;
    await sleep(ctx.pollMs ?? 1000);
  }
}

/** The warning events about an object, newest last: why a clone or snapshot did not happen. */
async function warnings(ctx: DiskContext, name: string): Promise<string | undefined> {
  const list = await ctx.kube
    .request<{ items?: { type?: string; message?: string; involvedObject?: { name?: string } }[] } | undefined>("GET", `/api/v1/namespaces/${ctx.config.namespace}/events?fieldSelector=${encodeURIComponent(`involvedObject.name=${name}`)}`, undefined, { allow404: true })
    .catch(() => undefined);
  return (list?.items ?? []).filter((e) => e.type === "Warning").at(-1)?.message;
}

/**
 * The probe: what works for this identity in its namespace and the storage class. Read-only checks first
 * (access reviews, the snapshot API, the classes); where those cannot prove a method works and the class binds
 * volumes at once, a 1 GiB test claim is cloned and snapshotted, then everything the probe made is deleted.
 */
export async function probeDisks(ctx: DiskContext, scope: ProbeScope): Promise<ProbeResult> {
  const ns = ctx.config.namespace;
  const sc = await storageClass(ctx, scope.storageClass ?? ctx.config.storageClass);
  const resolved: ProbeScope = { namespace: ns, ...(sc.name ? { storageClass: sc.name } : {}) };
  const results: Record<string, ProbeCheck> = {};

  // Cloning: PVCs may be created here, and the class's provisioner is a CSI driver.
  let clone: ProbeCheck | undefined;
  if (!(await allowed(ctx, "create", "", "persistentvolumeclaims"))) clone = { available: false, reason: `RBAC: cannot create persistentvolumeclaims in ${ns}` };
  else if (!sc.unreadable && (sc.error || !sc.provisioner)) clone = { available: false, reason: sc.error ?? "the storage class names no provisioner" };
  else if (sc.provisioner && (await isCsi(ctx, sc.provisioner)) === false) clone = { available: false, reason: notCsi(sc) };

  // Snapshots: the API, RBAC on volumesnapshots, and a class for the driver.
  let snapshot: ProbeCheck | undefined;
  if (!(await hasSnapshotApi(ctx))) snapshot = { available: false, reason: NO_SNAPSHOT_API };
  else if (!(await Promise.all(["create", "get", "delete"].map((verb) => allowed(ctx, verb, SNAPSHOT_GROUP, "volumesnapshots")))).every(Boolean)) {
    snapshot = { available: false, reason: `RBAC: cannot create, get and delete volumesnapshots in ${ns}` };
  } else if (!sc.unreadable && (sc.error || !sc.provisioner)) snapshot = { available: false, reason: sc.error ?? "the storage class names no provisioner" };
  else if (sc.provisioner && (await snapshotClassFor(ctx, sc.provisioner)) === undefined) snapshot = { available: false, reason: `no VolumeSnapshotClass for driver ${sc.provisioner}` };

  if (!clone || !snapshot) {
    const tried = await tryForReal(ctx, sc, { clone: !clone, snapshot: !snapshot });
    clone ??= tried.clone;
    snapshot ??= tried.snapshot;
  }
  results["fork.volume-clone"] = clone!;
  results["fork.volume-snapshot"] = snapshot!;
  results["snapshots.disk"] = snapshot!;
  return { checkedAt: new Date(ctx.now()).toISOString(), scope: resolved, results };
}

/**
 * The test objects: a 1 GiB claim, then a clone of it and a VolumeSnapshot of it, each waited for. A class that
 * binds only once a pod uses a volume cannot be tried without a pod, so the read-only checks stand, and say so.
 */
async function tryForReal(ctx: DiskContext, sc: StorageClass, want: { clone: boolean; snapshot: boolean }): Promise<{ clone: ProbeCheck; snapshot: ProbeCheck }> {
  const untried = { available: true, untried: "the storage class binds a volume only once a pod uses it, so this was checked but not tried" };
  // A class that binds only for a pod cannot be tried without one. One this identity cannot read is tried: a
  // claim that never binds then says so.
  if (!sc.unreadable && sc.binding !== "Immediate") return { clone: untried, snapshot: untried };
  const ns = ctx.config.namespace;
  // The time orders them for a reader; the random part keeps two probes started in the same millisecond apart.
  const id = `hangar-probe-${ctx.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const labels = { [LABEL.managed]: "true", [LABEL.role]: PROBE_ROLE };
  const claim = (name: string, dataSource?: Record<string, string>): KubeObject => ({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name, namespace: ns, labels },
    spec: { accessModes: ["ReadWriteOnce"], ...(sc.name ? { storageClassName: sc.name } : {}), resources: { requests: { storage: "1Gi" } }, ...(dataSource ? { dataSource } : {}) },
  });
  const bound = (name: string) => async () => {
    const pvc = await ctx.kube.request<KubeObject | undefined>("GET", `${paths.pvcs(ns)}/${name}`, undefined, { allow404: true });
    return (pvc?.status as { phase?: string } | undefined)?.phase === "Bound" ? { done: true } : { done: false };
  };
  const wait = ctx.probeWaitMs ?? 60_000;
  const made: string[] = [];
  let clone: ProbeCheck = { available: true };
  let snapshot: ProbeCheck = { available: true };
  try {
    await ctx.kube.request("POST", paths.pvcs(ns), claim(`${id}-source`));
    made.push(`${paths.pvcs(ns)}/${id}-source`);
    const source = await until(ctx, wait, bound(`${id}-source`));
    if (!source.done) {
      const why = (await warnings(ctx, `${id}-source`)) ?? `a test claim of storage class ${sc.name ?? "(the default)"} did not bind within ${Math.round(wait / 1000)} s${sc.unreadable ? "; this identity may not read StorageClasses to tell why (grant get and list on storageclasses to find out)" : ""}`;
      return { clone: { available: false, reason: why }, snapshot: { available: false, reason: why } };
    }
    if (want.clone) {
      await ctx.kube.request("POST", paths.pvcs(ns), claim(`${id}-clone`, { kind: "PersistentVolumeClaim", name: `${id}-source` }));
      made.push(`${paths.pvcs(ns)}/${id}-clone`);
      const cloned = await until(ctx, wait, bound(`${id}-clone`));
      if (!cloned.done) clone = { available: false, reason: (await warnings(ctx, `${id}-clone`)) ?? `cloning a test claim did not finish within ${Math.round(wait / 1000)} s` };
    }
    if (want.snapshot) {
      const snapshotClass = sc.provisioner ? await snapshotClassFor(ctx, sc.provisioner) : undefined;
      await ctx.kube.request("POST", volumeSnapshots(ns), {
        apiVersion: `${SNAPSHOT_GROUP}/v1`,
        kind: "VolumeSnapshot",
        metadata: { name: `${id}-snapshot`, namespace: ns, labels },
        spec: { source: { persistentVolumeClaimName: `${id}-source` }, ...(snapshotClass && snapshotClass !== "forbidden" ? { volumeSnapshotClassName: snapshotClass } : {}) },
      });
      made.push(`${volumeSnapshots(ns)}/${id}-snapshot`);
      const ready = await until(ctx, wait, async () => {
        const vs = await ctx.kube.request<KubeObject | undefined>("GET", `${volumeSnapshots(ns)}/${id}-snapshot`, undefined, { allow404: true });
        const status = vs?.status as { readyToUse?: boolean; error?: { message?: string } } | undefined;
        return status?.error?.message ? { done: false, error: status.error.message } : { done: status?.readyToUse === true };
      });
      if (!ready.done) snapshot = { available: false, reason: ready.error ?? `a test snapshot was not ready within ${Math.round(wait / 1000)} s` };
    }
  } catch (error) {
    const reason = is(error, "forbidden") ? `RBAC: ${message(error)}` : message(error);
    if (want.clone && clone.available) clone = { available: false, reason };
    if (want.snapshot && snapshot.available) snapshot = { available: false, reason };
  } finally {
    // Newest first: the snapshot and the clone before the claim they come from.
    for (const path of made.reverse()) await ctx.kube.request("DELETE", path, undefined, { allow404: true }).catch(() => undefined);
  }
  return { clone, snapshot };
}

/** What a new disk is made from, and the least it may be (a clone or a restore is never smaller than its source). */
export interface PreparedSource {
  dataSource: { apiGroup?: string; kind: string; name: string };
  storageClassName?: string | undefined;
  minStorage?: string | undefined;
}

const unsupported = (reason: string) => new HangarError("unsupported", reason, { retryable: false });

/** Turns an RBAC refusal or a missing API into `unsupported`, which the broker falls back from. */
async function asUnsupported<T>(fn: () => Promise<T>, what: string): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (is(error, "forbidden")) throw unsupported(`RBAC: cannot ${what} in the provider's namespace (${message(error)})`);
    throw error;
  }
}

/**
 * Checks a `create`'s source before anything is made, so a method that does not work fails with `unsupported`
 * having created nothing. A `volume-snapshot` from an environment snapshots its disk now (the one object made,
 * labelled with the new environment, so it goes with it).
 */
export async function prepareSource(ctx: DiskContext, source: DiskSource, newEnvId: string, sourceDisk: () => Promise<string | undefined>, newObjectName: string): Promise<PreparedSource> {
  const ns = ctx.config.namespace;
  if (source.method === "volume-clone") {
    const claimName = await sourceDisk();
    if (!claimName) throw unsupported("the source environment has no disk of its own to clone (it is on a shared volume, or not persistent)");
    const pvc = await ctx.kube.request<KubeObject | undefined>("GET", `${paths.pvcs(ns)}/${claimName}`, undefined, { allow404: true });
    if (!pvc) throw new HangarError("not_found", `the source environment's disk ${claimName} is gone`);
    const className = (pvc.spec as { storageClassName?: string } | undefined)?.storageClassName;
    const sc = await storageClass(ctx, className);
    if (sc.provisioner && (await isCsi(ctx, sc.provisioner)) === false) throw unsupported(notCsi(sc));
    if (!(await allowed(ctx, "create", "", "persistentvolumeclaims"))) throw unsupported(`RBAC: cannot create persistentvolumeclaims in ${ns}`);
    return { dataSource: { kind: "PersistentVolumeClaim", name: claimName }, storageClassName: sc.name ?? className, minStorage: (pvc.spec as { resources?: { requests?: { storage?: string } } }).resources?.requests?.storage };
  }
  if (!(await hasSnapshotApi(ctx))) throw unsupported(NO_SNAPSHOT_API);
  if (source.handle) {
    const read = () => asUnsupported(() => ctx.kube.request<KubeObject | undefined>("GET", `${volumeSnapshots(ns)}/${source.handle}`, undefined, { allow404: true }), "read volumesnapshots");
    let vs = await read();
    if (!vs) throw new HangarError("not_found", `disk snapshot ${source.handle} not found`);
    // A disk made from a snapshot the controller reports an error for, or one not ready yet, never binds: it is
    // refused, or waited for, before anything is made (so a restore's old disk stays until then).
    const wait = ctx.probeWaitMs ?? 300_000;
    const ready = await until(ctx, wait, async () => {
      vs = (await read()) ?? vs;
      const state = vs!.status as { readyToUse?: boolean; error?: { message?: string } } | undefined;
      return state?.readyToUse ? { done: true } : state?.error?.message ? { done: false, error: state.error.message } : { done: false };
    });
    if (ready.error) throw new HangarError("conflict", `disk snapshot ${source.handle} failed: ${ready.error.slice(0, 500)}; it cannot be restored or forked from`, { retryable: false });
    if (!ready.done) throw new HangarError("backend_unavailable", `disk snapshot ${source.handle} was not ready within ${Math.round(wait / 1000)} s; try again once it is`);
    const size = (vs.status as { restoreSize?: string } | undefined)?.restoreSize ?? vs.metadata.annotations?.["hangar.dev/size"];
    const className = vs.metadata.annotations?.["hangar.dev/storage-class"];
    return { dataSource: { apiGroup: SNAPSHOT_GROUP, kind: "VolumeSnapshot", name: source.handle }, ...(className ? { storageClassName: className } : {}), ...(size ? { minStorage: size } : {}) };
  }
  const claimName = await sourceDisk();
  if (!claimName) throw unsupported("the source environment has no disk of its own to snapshot (it is on a shared volume, or not persistent)");
  const snapshot = await snapshotOf(ctx, claimName, `${newObjectName}-source`, { [LABEL.managed]: "true", [LABEL.envId]: newEnvId, [LABEL.role]: "fork-source" });
  return { dataSource: { apiGroup: SNAPSHOT_GROUP, kind: "VolumeSnapshot", name: snapshot.name }, ...(snapshot.storageClassName ? { storageClassName: snapshot.storageClassName } : {}), ...(snapshot.size ? { minStorage: snapshot.size } : {}) };
}

/**
 * A VolumeSnapshot of a claim, by the class for its driver. `unsupported` when the API, RBAC or a class is
 * missing; the claim's storage class and size go on the snapshot, for the disks made from it.
 */
export async function snapshotOf(ctx: DiskContext, claimName: string, name: string, labels: Record<string, string>): Promise<{ name: string; storageClassName?: string | undefined; size?: string | undefined; ready: boolean }> {
  const ns = ctx.config.namespace;
  if (!(await hasSnapshotApi(ctx))) throw unsupported(NO_SNAPSHOT_API);
  const pvc = await ctx.kube.request<KubeObject | undefined>("GET", `${paths.pvcs(ns)}/${claimName}`, undefined, { allow404: true });
  if (!pvc) throw new HangarError("not_found", `disk ${claimName} is gone`);
  const className = (pvc.spec as { storageClassName?: string } | undefined)?.storageClassName;
  const size = (pvc.spec as { resources?: { requests?: { storage?: string } } }).resources?.requests?.storage;
  const sc = await storageClass(ctx, className);
  const snapshotClass = sc.provisioner ? await snapshotClassFor(ctx, sc.provisioner) : undefined;
  if (sc.provisioner && snapshotClass === undefined) throw unsupported(`no VolumeSnapshotClass for driver ${sc.provisioner}`);
  const created = await asUnsupported(
    () =>
      ctx.kube.request<KubeObject>("POST", volumeSnapshots(ns), {
        apiVersion: `${SNAPSHOT_GROUP}/v1`,
        kind: "VolumeSnapshot",
        metadata: { name, namespace: ns, labels, annotations: { ...(className ? { "hangar.dev/storage-class": className } : {}), ...(size ? { "hangar.dev/size": size } : {}) } },
        spec: { source: { persistentVolumeClaimName: claimName }, ...(snapshotClass && snapshotClass !== "forbidden" ? { volumeSnapshotClassName: snapshotClass } : {}) },
      }),
    "create volumesnapshots",
  );
  return { name, storageClassName: className, size, ready: (created.status as { readyToUse?: boolean } | undefined)?.readyToUse === true };
}

/** Waits a little for a snapshot to be ready, and says whether it is (and its error, if it failed). */
export async function snapshotReady(ctx: DiskContext, name: string, ms: number): Promise<{ ready: boolean; error?: string; size?: string }> {
  const ns = ctx.config.namespace;
  let size: string | undefined;
  const state = await until(ctx, ms, async () => {
    const vs = await ctx.kube.request<KubeObject | undefined>("GET", `${volumeSnapshots(ns)}/${name}`, undefined, { allow404: true });
    const status = vs?.status as { readyToUse?: boolean; restoreSize?: string; error?: { message?: string } } | undefined;
    size = status?.restoreSize;
    if (!vs) return { done: false, error: `disk snapshot ${name} is gone` };
    return status?.error?.message ? { done: false, error: status.error.message } : { done: status?.readyToUse === true };
  });
  return { ready: state.done, ...(state.error ? { error: state.error } : {}), ...(size ? { size } : {}) };
}
