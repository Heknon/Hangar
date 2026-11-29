import { afterEach, describe, expect, it, jest } from "bun:test";
import { newestActivity, pollActivity, type ActivityFs } from "./activity.ts";

const fakeFs = (files: Record<string, number>): ActivityFs => ({
  readdir: (dir) => Object.keys(files).filter((path) => path.startsWith(`${dir}/`)).map((path) => path.slice(dir.length + 1)),
  mtimeMs: (path) => files[path],
});

afterEach(() => jest.useRealTimers());

describe("activity poller", () => {
  it("finds the newest mtime and nothing in an empty or missing directory", () => {
    expect(newestActivity("/a", fakeFs({ "/a/t3-server": 2000, "/a/other": 5000, "/b/x": 9000 }))).toBe(5000);
    expect(newestActivity("/a", fakeFs({}))).toBeUndefined();
  });

  it("reports each advance once, polling on the interval", () => {
    jest.useFakeTimers();
    const files: Record<string, number> = {};
    const seen: string[] = [];
    const stop = pollActivity({ dir: "/run/hangar/activity", onActive: (at) => seen.push(at), intervalMs: 30_000, fs: fakeFs(files) });
    expect(seen).toEqual([]);

    files["/run/hangar/activity/t3-server"] = Date.parse("2026-01-01T00:00:00Z");
    jest.advanceTimersByTime(29_999);
    expect(seen).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(seen).toEqual(["2026-01-01T00:00:00.000Z"]);

    jest.advanceTimersByTime(30_000);
    expect(seen).toHaveLength(1);
    files["/run/hangar/activity/t3-server"] = Date.parse("2026-01-01T00:01:00Z");
    jest.advanceTimersByTime(30_000);
    expect(seen.at(-1)).toBe("2026-01-01T00:01:00.000Z");

    stop();
    files["/run/hangar/activity/t3-server"] = Date.parse("2026-01-01T00:02:00Z");
    jest.advanceTimersByTime(60_000);
    expect(seen).toHaveLength(2);
  });
});
