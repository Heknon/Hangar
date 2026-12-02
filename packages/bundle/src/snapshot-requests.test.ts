import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { requestSnapshot, serveSnapshotRequests } from "./snapshot-requests.ts";

describe("snapshot requests", () => {
  it("serves requests one at a time, in turn", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "hangar-snapreq-")), "snapshots");
    let running = 0;
    let most = 0;
    let n = 0;
    const stop = serveSnapshotRequests(dir, async () => {
      most = Math.max(most, ++running);
      await Bun.sleep(30);
      running--;
      return { id: `snap-n${++n}` };
    }, { intervalMs: 10 });
    try {
      const answers = await Promise.all([1, 2, 3].map(() => requestSnapshot(dir, { timeoutMs: 5000, pollMs: 10 })));
      expect(answers.map((a) => ("id" in a ? a.id : a.error)).sort()).toEqual(["snap-n1", "snap-n2", "snap-n3"]);
      expect(most).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      stop();
    }
  });

  it("gives up when nothing takes the request, and withdraws it", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "hangar-snapreq-")), "snapshots");
    const answer = await requestSnapshot(dir, { timeoutMs: 100, pollMs: 10 });
    expect(answer).toEqual({ error: "the environment did not take the snapshot within 1 s" });
    expect(readdirSync(dir)).toEqual([]);
  });
});
