import { useId, useMemo, useState, type FormEvent } from "react";
import { sortStorage, State, type Org, type StorageItem, type StorageQuota, type StorageSort, type StoreInput, type StoreTestResult, type StoreUpdate, type StoreView } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { bytes } from "../components/Snapshots.tsx";
import { Badge, Button, Callout, Checkbox, cx, Dialog, Empty, ErrorState, Field, Loading, OverflowMenu, PageHeader, Select, StateBadge, TextInput, useConfirm, useToast } from "../components/ui.tsx";

/** The columns a person can sort by, and how each sorts first (size and last: largest and newest first). */
const COLUMNS: { sort: StorageSort; label: string; className?: string }[] = [
  { sort: "name", label: "Environment" },
  { sort: "snapshots", label: "Snapshots", className: "num hide-sm" },
  { sort: "size", label: "Size", className: "num" },
  { sort: "last", label: "Last snapshot", className: "hide-md" },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Who an owner is, as the page says it: you, or the org. */
const ownerLabel = (owner: string, me: string | undefined) => (owner === me ? "You" : owner.startsWith("org:") ? owner.slice(4) : owner);

/**
 * The Storage page (next.md section 6): what each environment's snapshots take (live, paused, archived, or deleted
 * with snapshots kept), sorted by size by default, with the hosted quota on top; from a row, delete the environment
 * or only its snapshots. Below, the buckets of your own (and your orgs') that snapshots go to instead.
 */
export function StoragePage() {
  const [sort, setSort] = useState<StorageSort>("size");
  // Every page of it: sorting happens here, over all of them.
  const usage = useResource(() => api.storage.all(), []);
  const me = useResource(() => api.me().then((m) => m.id).catch(() => undefined), []);
  const now = useNow(60_000);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [busy, setBusy] = useState<string>();
  const items = useMemo(() => sortStorage(usage.data?.items ?? [], sort), [usage.data, sort]);
  const showOwner = new Set(items.map((i) => i.owner)).size > 1;

  const deleteSnapshots = async (item: StorageItem) => {
    const count = item.snapshots + item.diskSnapshots;
    if (!(await confirm(`Delete ${item.name}'s snapshots?`, <p>All {count} of its snapshots go, named ones included ({bytes(item.bytes)}). {item.state === "deleted" ? "It can't be brought back after this." : "The environment itself keeps running as it is."}</p>, "Delete snapshots"))) return;
    setBusy(item.envId);
    try {
      const snapshots = await api.environments.snapshots(item.envId);
      // Each on its own: one whose store cannot be reached is kept (and marked), and the rest still go.
      let kept = 0;
      for (const snapshot of snapshots) await api.snapshots.remove(snapshot.id).catch(() => void kept++);
      const deleted = snapshots.length - kept;
      if (kept) toast.error(new Error(`Deleted ${plural(deleted, "snapshot")} of ${item.name}; ${kept} kept, since their store could not be reached. Fix the bucket's keys (Edit, below) and delete them again, or forget them.`));
      else toast.ok(`Deleted ${plural(deleted, "snapshot")} of ${item.name}`);
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
      usage.reload();
    }
  };
  const forgetUnreachable = async (item: StorageItem) => {
    const n = item.unreachable ?? 0;
    if (
      !(await confirm(
        `Forget ${plural(n, "unreachable snapshot")} of ${item.name}?`,
        <p>Hangar stops listing {n === 1 ? "it" : "them"} without reaching the store, so {n === 1 ? "its archive" : "their archives"} may remain in that bucket: delete {n === 1 ? "it" : "them"} there yourself if you need to. To delete them properly instead, fix the bucket's keys first.</p>,
        "Forget",
      ))
    )
      return;
    setBusy(item.envId);
    try {
      const snapshots = (await api.environments.snapshots(item.envId)).filter((s) => s.unreachable);
      for (const snapshot of snapshots) await api.snapshots.forget(snapshot.id);
      toast.ok(`Forgot ${plural(snapshots.length, "snapshot")} of ${item.name}; ${snapshots.length === 1 ? "its archive" : "their archives"} may remain in the bucket`);
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
      usage.reload();
    }
  };
  const deleteEnvironment = async (item: StorageItem) => {
    if (!(await confirm(`Delete ${item.name}?`, <p>The environment and all its snapshots go ({bytes(item.bytes)}). This can't be undone.</p>, "Delete environment"))) return;
    setBusy(item.envId);
    try {
      await api.environments.remove(item.envId);
      toast.ok(`Deleted ${item.name}`);
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
      usage.reload();
    }
  };

  return (
    <div className="page">
      <PageHeader title="Storage" description={<>What your snapshots take, per environment. {usage.data && <>New snapshots go to <strong>{usage.data.defaultStore}</strong>.</>}</>} />
      {usage.error !== undefined && !usage.data ? (
        <ErrorState error={usage.error} onRetry={usage.reload} />
      ) : !usage.data ? (
        <Loading />
      ) : (
        <>
          {usage.data.quotas.map((quota) => (
            <QuotaBar key={quota.owner} quota={quota} who={ownerLabel(quota.owner, me.data)} />
          ))}
          {items.length === 0 ? (
            <Empty title="No snapshots yet">
              <p>Environments take snapshots as they pause, and you can save named ones. What they take shows up here.</p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="table storage-table">
                <caption className="sr-only">Snapshot storage per environment, sorted by {COLUMNS.find((c) => c.sort === sort)?.label.toLowerCase()}</caption>
                <thead>
                  <tr>
                    {COLUMNS.map((column) => (
                      <th key={column.sort} scope="col" className={column.className} aria-sort={sort === column.sort ? (column.sort === "name" ? "ascending" : "descending") : undefined}>
                        <button type="button" className={cx("th-sort", sort === column.sort && "th-sort-active")} onClick={() => setSort(column.sort)}>
                          {column.label}
                          <Icon name="chevronDown" size={12} />
                        </button>
                      </th>
                    ))}
                    <th scope="col" className="hide-sm">
                      Store
                    </th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.envId} className={item.state === "deleted" ? "row-muted" : undefined}>
                      <td>
                        {item.state === "deleted" ? (
                          <span className="cell-main mono">{item.name}</span>
                        ) : (
                          <Link href={`/environments/${encodeURIComponent(item.envId)}`} className="cell-main mono">
                            {item.name}
                          </Link>
                        )}
                        <div className="cell-sub storage-sub">
                          {item.state === "deleted" ? <Badge tone="muted">Deleted · snapshots kept</Badge> : State.safeParse(item.state).success ? <StateBadge state={item.state as State} /> : item.state}
                          {showOwner && <span>{ownerLabel(item.owner, me.data)}</span>}
                          <span className="show-sm">{plural(item.snapshots + item.diskSnapshots, "snapshot")}</span>
                        </div>
                      </td>
                      <td className="num hide-sm">
                        {item.snapshots}
                        {item.diskSnapshots > 0 && <div className="cell-sub">+{item.diskSnapshots} disk</div>}
                        {(item.unreachable ?? 0) > 0 && (
                          <div className="cell-sub">
                            <Badge tone="warn" title="Kept: their store could not be reached to delete them. Fix the bucket's keys and delete them again, or forget them.">
                              {item.unreachable} unreachable
                            </Badge>
                          </div>
                        )}
                      </td>
                      <td className="num nowrap">
                        <span className={item.bytes ? "cell-main" : "muted"}>{bytes(item.bytes)}</span>
                        <SizeBar value={item.bytes} max={items[0] && sort === "size" ? items[0].bytes : Math.max(...items.map((i) => i.bytes))} />
                      </td>
                      <td className="hide-md nowrap" title={absoluteTime(item.lastSnapshotAt)}>
                        {item.lastSnapshotAt ? relativeTime(item.lastSnapshotAt, now) : <span className="muted">—</span>}
                      </td>
                      <td className="hide-sm small">{item.stores.length ? item.stores.join(", ") : <span className="muted">—</span>}</td>
                      <td className="row-actions">
                        <OverflowMenu
                          label={`Actions for ${item.name}`}
                          trigger={busy === item.envId ? { label: "Deleting", busy: true } : undefined}
                          actions={[
                            { label: "Delete snapshots", hint: item.state === "deleted" ? "It can't be brought back after" : "Keep the environment", onSelect: () => void deleteSnapshots(item), disabled: item.snapshots + item.diskSnapshots === 0, danger: true },
                            ...((item.unreachable ?? 0) > 0 ? [{ label: "Forget unreachable snapshots", hint: "Their archives may remain in the bucket", onSelect: () => void forgetUnreachable(item), danger: true }] : []),
                            ...(item.state === "deleted" ? [] : [{ label: "Delete environment", hint: "With all its snapshots", onSelect: () => void deleteEnvironment(item), danger: true }]),
                          ]}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">In all</th>
                    <td className="num hide-sm">{items.reduce((n, i) => n + i.snapshots + i.diskSnapshots, 0)}</td>
                    <td className="num nowrap">
                      <strong>{bytes(usage.data.totalBytes)}</strong>
                    </td>
                    <td className="hide-md" />
                    <td className="hide-sm" />
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          <Buckets me={me.data} onChanged={usage.reload} />
        </>
      )}
      {confirmDialog}
    </div>
  );
}

/** A thin bar under a size, against the largest on the page. */
function SizeBar({ value, max }: { value: number; max: number }) {
  if (!max || !value) return null;
  return (
    <span className="size-bar" aria-hidden="true">
      <span style={{ width: `${Math.max(2, Math.round((value / max) * 100))}%` }} />
    </span>
  );
}

/** Use of the hosted store against its quota, with what happens at 80% and 100%. */
export function QuotaBar({ quota, who }: { quota: StorageQuota; who: string }) {
  const percent = quota.limitBytes ? Math.min(100, Math.round((quota.usedBytes / quota.limitBytes) * 100)) : 0;
  const tone = quota.level === "full" ? "bad" : quota.level === "warning" ? "warn" : "ok";
  return (
    <section className={cx("quota", `quota-${tone}`)} aria-label={`Hosted snapshot storage${who === "You" ? "" : ` of ${who}`}`}>
      <div className="quota-head">
        <strong>Hosted snapshot storage{who === "You" ? "" : ` · ${who}`}</strong>
        <span className="num">
          {bytes(quota.usedBytes)} of {bytes(quota.limitBytes)} <span className="muted">({percent}%)</span>
        </span>
      </div>
      <div className="quota-track" role="meter" aria-valuemin={0} aria-valuemax={quota.limitBytes} aria-valuenow={quota.usedBytes} aria-valuetext={`${percent}% used`}>
        <span style={{ width: `${percent}%` }} />
        <i style={{ left: "80%" }} aria-hidden="true" />
      </div>
      {quota.level === "full" ? (
        <Callout tone="bad" title="Hosted storage is full">
          Nothing saved is deleted, but automatic snapshots now keep only the newest per environment, and saving a snapshot or archiving an environment is refused. Free at least {bytes(Math.max(0, quota.usedBytes - quota.limitBytes * 0.8))} below, or add a bucket of your own.
        </Callout>
      ) : quota.level === "warning" ? (
        <Callout tone="warn" title="Hosted storage is over 80%">
          At 100%, saving snapshots and archiving are refused. Delete snapshots you no longer need, or add a bucket of your own.
        </Callout>
      ) : null}
    </section>
  );
}

// ---- Buckets ----

const EMPTY_BUCKET = { name: "", endpoint: "", region: "us-east-1", bucket: "", prefix: "hangar/", forcePathStyle: true, accessKeyId: "", secretAccessKey: "", org: "" };

/** Buckets of your own, and your orgs' (which their admins add): snapshots go there instead of the hosted store. */
function Buckets({ me, onChanged }: { me: string | undefined; onChanged: () => void }) {
  const stores = useResource(() => api.stores.list(), []);
  const orgs = useResource(() => api.orgs.list().catch(() => [] as Org[]), []);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<StoreView>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const admin = (orgs.data ?? []).filter((o) => o.role !== "member");
  const remove = async (store: StoreView) => {
    if (!(await confirm(`Remove bucket ${store.name}?`, <p>Hangar forgets the bucket and its keys. Nothing in the bucket is deleted.</p>, "Remove"))) return;
    try {
      await api.stores.remove(store.name, store.owner.startsWith("org:") ? store.owner.slice(4) : undefined);
      stores.set((all = []) => all.filter((s) => s.ref !== store.ref));
      toast.ok(`Removed ${store.name}`);
      onChanged();
    } catch (error) {
      toast.error(error);
    }
  };
  return (
    <section className="stack-sm">
      <div className="section-head">
        <h2 className="section-title">Buckets</h2>
        <Button size="sm" icon="plus" onClick={() => setAdding(true)}>
          Add bucket
        </Button>
      </div>
      <p className="muted small">Any S3-compatible bucket: AWS S3, MinIO, Ceph, Cloudflare R2, Tigris and others. New snapshots of your environments go there instead of the hosted store; one bucket each for you and for each org.</p>
      {stores.error !== undefined && !stores.data ? (
        <ErrorState error={stores.error} onRetry={stores.reload} />
      ) : !stores.data ? (
        <Loading />
      ) : stores.data.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Bucket</th>
                <th scope="col" className="hide-sm">
                  Endpoint
                </th>
                <th scope="col" className="num">
                  Holds
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {stores.data.map((store) => (
                <tr key={store.ref}>
                  <td>
                    <span className="cell-main mono">{store.name}</span>
                    <div className="cell-sub">
                      {ownerLabel(store.owner, me)} · <span className="mono">{store.bucket}/{store.prefix}</span>
                    </div>
                  </td>
                  <td className="hide-sm mono small">{store.endpoint}</td>
                  <td className="num nowrap">
                    {bytes(store.bytes)}
                    <div className="cell-sub">{plural(store.snapshots, "snapshot")}</div>
                  </td>
                  <td className="row-actions nowrap">
                    <Button size="sm" variant="ghost" icon="edit" aria-label={`Edit ${store.name}`} title="New keys or settings" onClick={() => setEditing(store)} />
                    <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${store.name}`} title={store.snapshots ? "Delete its snapshots first" : "Remove"} disabled={store.snapshots > 0} onClick={() => remove(store)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <AddBucketDialog
        open={adding}
        orgs={admin}
        onClose={() => setAdding(false)}
        onAdded={(store) => {
          stores.set((all = []) => [...all, store]);
          toast.ok(`Added ${store.name}: new snapshots go there`);
          setAdding(false);
          onChanged();
        }}
      />
      {editing && (
        <EditBucketDialog
          store={editing}
          onClose={() => setEditing(undefined)}
          onSaved={(store) => {
            stores.set((all = []) => all.map((s) => (s.ref === store.ref ? store : s)));
            toast.ok(`Saved ${store.name}: it worked with the new settings`);
            setEditing(undefined);
            onChanged();
          }}
        />
      )}
      {confirmDialog}
    </section>
  );
}

/**
 * A bucket's new keys (rotated at the bucket) or settings (PATCH /v1/stores): Hangar tests it with them before it
 * saves anything. Keys left empty stay; the bucket and folder of one that holds snapshots cannot change.
 */
function EditBucketDialog({ store, onClose, onSaved }: { store: StoreView; onClose: () => void; onSaved: (store: StoreView) => void }) {
  const id = useId();
  const [form, setForm] = useState({ endpoint: store.endpoint, region: store.region, bucket: store.bucket, prefix: store.prefix, forcePathStyle: store.forcePathStyle, accessKeyId: "", secretAccessKey: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const holds = store.snapshots > 0;
  const update = (): StoreUpdate => ({
    ...(form.endpoint.trim() !== store.endpoint ? { endpoint: form.endpoint.trim() } : {}),
    ...(form.region.trim() !== store.region ? { region: form.region.trim() } : {}),
    ...(form.bucket.trim() !== store.bucket ? { bucket: form.bucket.trim() } : {}),
    ...(form.prefix.trim() !== store.prefix ? { prefix: form.prefix.trim() } : {}),
    ...(form.forcePathStyle !== store.forcePathStyle ? { forcePathStyle: form.forcePathStyle } : {}),
    ...(form.accessKeyId.trim() ? { accessKeyId: form.accessKeyId.trim(), secretAccessKey: form.secretAccessKey } : {}),
  });
  const keysHalf = !!form.accessKeyId.trim() !== !!form.secretAccessKey;
  const changed = Object.keys(update()).length > 0;
  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api.stores.update(store.name, update(), store.owner.startsWith("org:") ? store.owner.slice(4) : undefined));
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const err = (path: string) => (error?.path === path || error?.path === `store.${path}` ? error.message : undefined);
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit bucket ${store.name}`}
      description="Hangar writes, reads and deletes a small test object with the new settings before it saves them; if that fails, nothing changes. Snapshots kept while the bucket could not be reached can be deleted again once it works."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!changed || keysHalf || busy} onClick={() => save()}>
            Test and save
          </Button>
        </>
      }
    >
      <form onSubmit={save} className="stack-sm">
        <Field label="Endpoint" htmlFor={`${id}-endpoint`} error={err("endpoint")}>
          <TextInput id={`${id}-endpoint`} className="mono" type="url" value={form.endpoint} onChange={(e) => setForm({ ...form, endpoint: e.target.value })} spellCheck={false} />
        </Field>
        <div className="grid-2">
          <Field label="Bucket" htmlFor={`${id}-bucket`} error={err("bucket")} hint={holds ? "It holds snapshots: they stay where they are" : undefined}>
            <TextInput id={`${id}-bucket`} className="mono" value={form.bucket} disabled={holds} onChange={(e) => setForm({ ...form, bucket: e.target.value })} spellCheck={false} />
          </Field>
          <Field label="Region" htmlFor={`${id}-region`} error={err("region")}>
            <TextInput id={`${id}-region`} className="mono" value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} spellCheck={false} />
          </Field>
        </div>
        <Field label="Folder" htmlFor={`${id}-prefix`} error={err("prefix")} optional>
          <TextInput id={`${id}-prefix`} className="mono" value={form.prefix} disabled={holds} onChange={(e) => setForm({ ...form, prefix: e.target.value })} spellCheck={false} />
        </Field>
        <div className="grid-2">
          <Field label="New access key ID" htmlFor={`${id}-akid`} error={err("accessKeyId")} optional hint="Leave empty to keep the stored keys">
            <TextInput id={`${id}-akid`} className="mono" value={form.accessKeyId} onChange={(e) => setForm({ ...form, accessKeyId: e.target.value })} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="New secret access key" htmlFor={`${id}-secret`} error={err("secretAccessKey") ?? (keysHalf ? "Give both, or neither" : undefined)} optional>
            <TextInput id={`${id}-secret`} className="mono" type="password" value={form.secretAccessKey} onChange={(e) => setForm({ ...form, secretAccessKey: e.target.value })} autoComplete="new-password" />
          </Field>
        </div>
        <Checkbox label="Bucket in the path" hint="MinIO and Ceph need this" checked={form.forcePathStyle} onChange={(forcePathStyle) => setForm({ ...form, forcePathStyle })} />
        {error && !err(error.path?.replace(/^store\./, "") ?? "") && <p className="field-error">{error.message}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function AddBucketDialog({ open, orgs, onClose, onAdded }: { open: boolean; orgs: Org[]; onClose: () => void; onAdded: (store: StoreView) => void }) {
  const id = useId();
  const [form, setForm] = useState(EMPTY_BUCKET);
  const [busy, setBusy] = useState<"test" | "save">();
  const [error, setError] = useState<ApiError>();
  const [result, setResult] = useState<StoreTestResult>();
  const input = (): StoreInput => ({
    name: form.name.trim(),
    endpoint: form.endpoint.trim(),
    region: form.region.trim() || "us-east-1",
    bucket: form.bucket.trim(),
    prefix: form.prefix.trim(),
    forcePathStyle: form.forcePathStyle,
    accessKeyId: form.accessKeyId.trim(),
    secretAccessKey: form.secretAccessKey,
    ...(form.org ? { org: form.org } : {}),
  });
  const set = (patch: Partial<typeof EMPTY_BUCKET>) => {
    setForm({ ...form, ...patch });
    setResult(undefined);
  };
  const run = async (what: "test" | "save", e?: FormEvent) => {
    e?.preventDefault();
    setBusy(what);
    setError(undefined);
    try {
      if (what === "test") setResult(await api.stores.test(input()));
      else {
        const store = await api.stores.create(input());
        setForm(EMPTY_BUCKET);
        setResult(undefined);
        onAdded(store);
      }
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(undefined);
    }
  };
  const err = (path: string) => (error?.path === path || error?.path === `store.${path}` ? error.message : undefined);
  const ready = form.name.trim() && form.endpoint.trim() && form.bucket.trim() && form.accessKeyId.trim() && form.secretAccessKey;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add a bucket"
      description="Hangar writes, reads and deletes a small test object before it saves the bucket. The keys are stored encrypted and never shown again."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button busy={busy === "test"} disabled={!ready || !!busy} onClick={() => run("test")}>
            Test
          </Button>
          <Button variant="primary" busy={busy === "save"} disabled={!ready || !!busy} onClick={() => run("save")}>
            Test and save
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => run("save", e)} className="stack-sm">
        <div className="grid-2">
          <Field label="Name" htmlFor={`${id}-name`} error={err("name")} hint="How Hangar calls it">
            <TextInput id={`${id}-name`} className="mono" value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="team-archive" autoFocus spellCheck={false} />
          </Field>
          {orgs.length > 0 && (
            <Field label="For" htmlFor={`${id}-org`} hint="An org's bucket takes its environments' snapshots">
              <Select id={`${id}-org`} value={form.org} onChange={(e) => set({ org: e.target.value })}>
                <option value="">You</option>
                {orgs.map((o) => (
                  <option key={o.slug} value={o.slug}>
                    {o.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        <Field label="Endpoint" htmlFor={`${id}-endpoint`} error={err("endpoint")} hint="https://s3.eu-west-1.amazonaws.com, or your MinIO's address">
          <TextInput id={`${id}-endpoint`} className="mono" type="url" value={form.endpoint} onChange={(e) => set({ endpoint: e.target.value })} placeholder="https://s3.eu-west-1.amazonaws.com" spellCheck={false} />
        </Field>
        <div className="grid-2">
          <Field label="Bucket" htmlFor={`${id}-bucket`} error={err("bucket")}>
            <TextInput id={`${id}-bucket`} className="mono" value={form.bucket} onChange={(e) => set({ bucket: e.target.value })} placeholder="team-snapshots" spellCheck={false} />
          </Field>
          <Field label="Region" htmlFor={`${id}-region`} error={err("region")}>
            <TextInput id={`${id}-region`} className="mono" value={form.region} onChange={(e) => set({ region: e.target.value })} spellCheck={false} />
          </Field>
        </div>
        <Field label="Folder" htmlFor={`${id}-prefix`} error={err("prefix")} optional hint="Put before every key, ending in /">
          <TextInput id={`${id}-prefix`} className="mono" value={form.prefix} onChange={(e) => set({ prefix: e.target.value })} spellCheck={false} />
        </Field>
        <div className="grid-2">
          <Field label="Access key ID" htmlFor={`${id}-akid`} error={err("accessKeyId")}>
            <TextInput id={`${id}-akid`} className="mono" value={form.accessKeyId} onChange={(e) => set({ accessKeyId: e.target.value })} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="Secret access key" htmlFor={`${id}-secret`} error={err("secretAccessKey")}>
            <TextInput id={`${id}-secret`} className="mono" type="password" value={form.secretAccessKey} onChange={(e) => set({ secretAccessKey: e.target.value })} autoComplete="new-password" />
          </Field>
        </div>
        <Checkbox label="Bucket in the path" hint="MinIO and Ceph need this; AWS S3 works either way" checked={form.forcePathStyle} onChange={(forcePathStyle) => set({ forcePathStyle })} />
        {result && (
          <ul className="checklist" aria-label="Test results">
            {result.checks.map((c) => {
              const skipped = !c.ok && /^skipped/i.test(c.message);
              return (
                <li key={c.name} className={skipped ? "check-skip" : c.ok ? "check-ok" : "check-bad"}>
                  <span className="check-mark" aria-label={skipped ? "skipped" : c.ok ? "passed" : "failed"}>
                    <Icon name={skipped ? "dots" : c.ok ? "check" : "x"} size={12} />
                  </span>
                  <div>
                    <strong>{c.name}</strong>
                    <p>{c.message}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {error && !err(error.path?.replace(/^store\./, "") ?? "") && <p className="field-error">{error.message}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
