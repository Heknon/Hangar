import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * A snapshot the broker asks for while the environment runs (a named one, or one a fork starts from), handed
 * from the control runtime, which the broker reaches, to init, which takes snapshots. Both run in the
 * environment; they meet in a directory of the control runtime's (`<run>/control/snapshots`):
 *
 * - the control runtime writes `<id>.request`;
 * - init renames it to `<id>.taking`, takes and uploads the snapshot, writes `<id>.done` (`{ id }` or
 *   `{ error }`) and removes `<id>.taking`;
 * - the control runtime reads `<id>.done`, removes it, and answers the broker.
 *
 * Nothing in these files is personal: the broker keeps a snapshot's name to itself.
 */

export type SnapshotAnswer = { id: string } | { error: string };

const REQUEST = ".request";
const TAKING = ".taking";
const DONE = ".done";

/** The control runtime's side: ask for a snapshot and wait for init's answer. */
export async function requestSnapshot(dir: string, options: { timeoutMs: number; pollMs?: number }): Promise<SnapshotAnswer> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomBytes(8).toString("hex");
  const tmp = join(dir, `${id}.tmp`);
  writeFileSync(tmp, "{}\n", { mode: 0o600 });
  renameSync(tmp, join(dir, `${id}${REQUEST}`));
  const deadline = Date.now() + options.timeoutMs;
  const done = join(dir, `${id}${DONE}`);
  for (;;) {
    if (existsSync(done)) {
      try {
        const answer = JSON.parse(readFileSync(done, "utf8")) as SnapshotAnswer;
        return answer;
      } catch {
        // Still being written: read it again.
      } finally {
        rmSync(done, { force: true });
      }
    }
    if (Date.now() > deadline) {
      // A request init never took is withdrawn; one it is taking finishes on its own and is cleaned up below.
      rmSync(join(dir, `${id}${REQUEST}`), { force: true });
      return { error: `the environment did not take the snapshot within ${Math.ceil(options.timeoutMs / 1000)} s` };
    }
    await sleep(options.pollMs ?? 200);
  }
}

/**
 * Init's side: look for requests every `intervalMs` and take each with `take` (which serializes with the
 * environment's other snapshots) and say how each went through `report`. Answers nobody collected (the control runtime gave up) are removed after a
 * while. Returns a stop function.
 */
export function serveSnapshotRequests(dir: string, take: () => Promise<{ id?: string | undefined }>, options: { intervalMs?: number; report?: (event: "uploaded" | "failed" | "unreadable", error?: unknown) => void } = {}): () => void {
  let busy = false;
  const tick = async () => {
    if (busy || !existsSync(dir)) return;
    busy = true;
    try {
      for (const file of readdirSync(dir)) {
        if (file.endsWith(DONE)) {
          // An answer older than ten minutes nobody read.
          const path = join(dir, file);
          try {
            const { mtimeMs } = statSync(path);
            if (Date.now() - mtimeMs > 10 * 60_000) rmSync(path, { force: true });
          } catch {
            // Gone already.
          }
          continue;
        }
        if (!file.endsWith(REQUEST)) continue;
        const id = file.slice(0, -REQUEST.length);
        if (!/^[0-9a-f]{16}$/.test(id)) continue;
        const taking = join(dir, `${id}${TAKING}`);
        try {
          renameSync(join(dir, file), taking);
        } catch {
          continue;
        }
        let answer: SnapshotAnswer;
        try {
          const taken = await take();
          answer = taken.id ? { id: taken.id } : { error: "the broker did not say which snapshot it stored" };
        } catch (error) {
          answer = { error: error instanceof Error ? error.message : String(error) };
        }
        const tmp = join(dir, `${id}.answer`);
        writeFileSync(tmp, `${JSON.stringify(answer)}\n`, { mode: 0o644 });
        renameSync(tmp, join(dir, `${id}${DONE}`));
        rmSync(taking, { force: true });
        options.report?.("error" in answer ? "failed" : "uploaded", "error" in answer ? answer.error : undefined);
      }
    } catch (error) {
      options.report?.("unreadable", error);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? 500);
  timer.unref();
  return () => clearInterval(timer);
}
