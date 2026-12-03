import { StorageSort, StorageUsage, type StorageQuota } from "@hangar/protocol";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";

/** Bytes as people read them: 512 B, 3.4 MB, 1.2 GB. */
export const bytesText = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : bytes >= 1e3 ? `${(bytes / 1e3).toFixed(1)} KB` : `${bytes} B`;

/** One line per hosted quota: `alice: 820.0 MB of 1.0 GB (82%), warning`. */
export const quotaLine = (quota: StorageQuota) => {
  const percent = quota.limitBytes ? Math.round((quota.usedBytes / quota.limitBytes) * 100) : 0;
  const level = quota.level === "full" ? ": full; named saves and archives are refused, automatic snapshots keep only the newest" : quota.level === "warning" ? ": over 80%" : "";
  return `hosted storage of ${quota.owner}: ${bytesText(quota.usedBytes)} of ${bytesText(quota.limitBytes)} (${percent}%)${level}\n`;
};

const storageUsage = `usage: hangar storage [--sort size|name|snapshots|last] [--json]

What snapshots take, per environment you own or administer (live, paused,
archived, or deleted with snapshots kept): largest first, against your hosted
quota when the hosted store holds them.

  --sort <by>   size (default), name, snapshots or last (newest first)
  --json        print the API's answer
`;

async function storage(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { sort: { type: "string" }, json: { type: "boolean" } }, storageUsage);
  positionals(rest, [], storageUsage);
  const sort = StorageSort.safeParse(values.sort ?? "size");
  if (!sort.success) throw new UsageError(`--sort is one of ${StorageSort.options.join(", ")}`, storageUsage);
  const client = clientFor(ctx);
  // A page at a time: totals and quotas are on every page; the items are each page's.
  const usage = await client.json(StorageUsage, "GET", "/v1/storage", { query: { sort: sort.data } });
  for (let cursor = usage.nextCursor; cursor; ) {
    const page = await client.json(StorageUsage, "GET", "/v1/storage", { query: { sort: sort.data, cursor } });
    usage.items.push(...page.items);
    cursor = page.nextCursor;
  }
  delete usage.nextCursor;
  if (values.json) {
    ctx.out(json(usage));
    return 0;
  }
  for (const quota of usage.quotas) ctx.out(quotaLine(quota));
  if (!usage.items.length) {
    ctx.err(`no snapshots take storage yet\n${next("hangar snapshot save <env> <name>")}`);
    return 0;
  }
  const showOwner = new Set(usage.items.map((item) => item.owner)).size > 1;
  ctx.out(
    (usage.quotas.length ? "\n" : "") +
      table(
        ["environment", "state", "snapshots", "size", "store", "last snapshot"],
        usage.items.map((item) => [
          showOwner ? `${item.owner}/${item.name}` : item.name,
          item.state,
          String(item.snapshots) + (item.diskSnapshots ? ` (+${item.diskSnapshots} disk)` : "") + (item.unreachable ? ` (${item.unreachable} unreachable)` : ""),
          bytesText(item.bytes),
          item.stores.join(", ") || "-",
          item.lastSnapshotAt?.slice(0, 10) ?? "-",
        ]),
      ) +
      `\n${bytesText(usage.totalBytes)} in all; new snapshots go to ${usage.defaultStore}\n` +
      (usage.items.some((item) => item.unreachable) ? "unreachable: kept because their store could not be reached to delete them\n" : "") +
      next(
        usage.items.some((item) => item.unreachable)
          ? "hangar bucket update <bucket> with keys that work, then delete them again; or hangar snapshot delete <env> <snapshot> --forget"
          : usage.quotas.some((q) => q.level !== "ok")
            ? "hangar snapshot delete <env> <snapshot>, or hangar delete <env> (with its snapshots)"
            : undefined,
      ),
  );
  return 0;
}

export const storageCommand: Command = { path: ["storage"], section: "Cost and storage", summary: "what your snapshots take, largest first", usage: storageUsage, run: storage };
