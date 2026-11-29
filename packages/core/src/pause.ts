import type { PauseBilling, PauseDescriptor, PauseLevel } from "@hangar/protocol";

const BILLING_RANK: Record<PauseBilling, number> = { none: 0, storage: 1, compute: 2 };

/**
 * The level a pause goes to: the one asked for (which must be offered), else policy's default when it is
 * offered, else the provider's default, else the cheapest level that keeps memory or the disk, by billing
 * and then hourly cost. `archive` is never chosen unless asked for or set by policy. Undefined when no level
 * is offered at all.
 */
export function choosePauseLevel(
  levels: readonly (PauseDescriptor & { costHourly?: number | undefined })[],
  options: { requested?: PauseLevel | undefined; policyDefault?: PauseLevel | undefined } = {},
): PauseDescriptor | undefined {
  const find = (level: PauseLevel | undefined) => (level ? levels.find((descriptor) => descriptor.level === level) : undefined);
  if (options.requested) return find(options.requested);
  const chosen = find(options.policyDefault) ?? levels.find((descriptor) => descriptor.default && descriptor.level !== "archive");
  if (chosen) return chosen;
  return [...levels]
    .filter((descriptor) => descriptor.survives === "memory" || descriptor.survives === "disk")
    .sort((a, b) => BILLING_RANK[a.billing] - BILLING_RANK[b.billing] || (a.costHourly ?? Infinity) - (b.costHourly ?? Infinity))[0];
}
