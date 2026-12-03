import { AsyncLocalStorage } from "node:async_hooks";
import { HangarError } from "@hangar/protocol";

/**
 * The lifecycle lease a piece of work holds (next.md section 5; `Broker.#withLease`), carried with the work
 * so the store can fence its writes and provider calls can check it is still held, without every caller
 * passing a token along.
 */
export interface HeldLease {
  envId: string;
  token: string;
  /** Set when renewing failed (another holder took it over) or the deadline passed: the work must stop. */
  lost: boolean;
}

const storage = new AsyncLocalStorage<HeldLease>();

/** Run `fn` as the holder of `lease`. */
export function holding<T>(lease: HeldLease, fn: () => Promise<T>): Promise<T> {
  return storage.run(lease, fn);
}

/** The lease the current work holds on `envId`, if it holds that one. */
export function heldLease(envId?: string): HeldLease | undefined {
  const lease = storage.getStore();
  return lease && (envId === undefined || lease.envId === envId) ? lease : undefined;
}

/** What work that lost its lease gets: a retryable conflict, since the other holder is changing the environment. */
export function leaseLost(envId: string): HangarError {
  return new HangarError("conflict", `the change to environment ${envId} lost its lease to another one; try again`, { retryable: true });
}

/**
 * Stop here if the current work has lost its lease on `envId` (before a provider call for that environment).
 * A call for another environment, or for none (capabilities, a list), is not this lease's to stop.
 */
export function assertLeaseHeld(envId: string | undefined): void {
  const lease = envId === undefined ? undefined : heldLease(envId);
  if (lease?.lost) throw leaseLost(lease.envId);
}
