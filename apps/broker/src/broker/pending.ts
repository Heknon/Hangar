import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Pending operations: a user's create, pause, resume, delete or move that an agent is still running when the
 * request has waited as long as it may (`agents.inlineWaitSeconds`, set by the hosted profile, well under the
 * function's maximum duration). The request answers 202 with the operation pending instead of riding the call to
 * the limit; the caller sends the same request again to take the answer (a create with the same requestId), and
 * if nobody comes back, the `agent-calls` job finishes it from the agent's answer (Broker.adoptPending).
 */
export class Pending extends Error {
  /** The agent call still running, when one is: what the job waits for before finishing the operation. */
  readonly callId: string | undefined;

  constructor(callId: string | undefined, message: string) {
    super(message);
    this.name = "Pending";
    this.callId = callId;
  }
}

interface Inline {
  /** When the request stops waiting, in Date.now() terms. */
  deadline: number;
}

const inline = new AsyncLocalStorage<Inline>();

/** Runs `fn` as a request that waits on agents for at most `ms`; a wait past that throws Pending. */
export const withInlineWait = <T>(ms: number, fn: () => Promise<T>): Promise<T> => inline.run({ deadline: Date.now() + ms }, fn);

/** How much longer the request in progress may wait, in ms; undefined outside one that is bounded. */
export const inlineRemaining = (): number | undefined => {
  const store = inline.getStore();
  return store ? Math.max(0, store.deadline - Date.now()) : undefined;
};

/** A wait loop's check: past the request's bound, throws Pending (no call id: broker-side work, a move's step). */
export function stopWaitingIfDue(what: string): void {
  const left = inlineRemaining();
  if (left !== undefined && left <= 0) throw new Pending(undefined, `${what} is still under way`);
}

interface Adopting {
  callId: string;
  verb: string;
}

const adopting = new AsyncLocalStorage<Adopting>();

/**
 * Runs `fn` as the job finishing a pending operation: its call to the agent for `verb` must attach to `callId`,
 * the call that operation started, never queue a new one (another operation since may have voided that answer).
 */
export const whileAdopting = <T>(callId: string, verb: string, fn: () => Promise<T>): Promise<T> => adopting.run({ callId, verb }, fn);

export const adoptingCall = (): Adopting | undefined => adopting.getStore();
