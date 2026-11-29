import { describe, expect, it } from "bun:test";
import type { Environment } from "@hangar/protocol";
import { applyEvent, filtersFrom, hasFilters, listQuery, matchesFilters } from "./envlist.ts";

const env = (envId: string, extra: Partial<Environment> = {}): Environment => ({
  envId,
  name: envId,
  owner: "alice",
  state: "ready",
  createdAt: "2026-05-01T09:00:00.000Z",
  lastActiveAt: "2026-05-01T09:00:00.000Z",
  specHash: "h",
  labels: {},
  runtimes: [],
  provider: "prod-k8s",
  pauseLevels: [],
  ...extra,
});

describe("environment list filters", () => {
  it("read from the URL and become the broker's query", () => {
    const f = filtersFrom(new URLSearchParams("state=paused&q=%20billing%20&template=default&label=repo%3Dweb&provider=prod-k8s"));
    expect(f).toEqual({ state: "paused", q: " billing ", template: "default", provider: "prod-k8s", label: "repo=web" });
    expect(listQuery(f)).toEqual({ state: ["paused", "pausing"], q: "billing", template: "default", provider: "prod-k8s", label: ["repo=web"] });
    expect(filtersFrom(new URLSearchParams("state=bogus")).state).toBe("");
    expect(listQuery(filtersFrom(new URLSearchParams("label=half")))).toEqual({});
    expect(hasFilters(filtersFrom(new URLSearchParams("")))).toBe(false);
  });

  it("match like the broker: state (gave-up recovery counts as failed), template, provider, label and search", () => {
    const f = filtersFrom(new URLSearchParams("state=failed"));
    expect(matchesFilters(env("a", { state: "failed" }), f)).toBe(true);
    expect(matchesFilters(env("a", { state: "paused", recovery: { attempt: 4, maxAttempts: 4, startedAt: "x", gaveUp: true, lastProblem: { code: "evicted", message: "m", retryable: true, since: "x" } } }), f)).toBe(true);
    expect(matchesFilters(env("a"), f)).toBe(false);
    const search = filtersFrom(new URLSearchParams("q=BILL&label=team%3Dcore"));
    expect(matchesFilters(env("a", { labels: { repo: "payments/billing", team: "core" } }), search)).toBe(true);
    expect(matchesFilters(env("a", { labels: { repo: "payments/billing" } }), search)).toBe(false);
  });
});

describe("applying live events", () => {
  const none = filtersFrom(new URLSearchParams(""));
  const page = { items: [env("b", { createdAt: "2026-05-02T00:00:00.000Z" }), env("a")], nextCursor: "c1" };

  it("updates rows in place and removes deleted ones", () => {
    expect(applyEvent(page, env("a", { state: "paused" }), none).items.map((e) => e.state)).toEqual(["ready", "paused"]);
    expect(applyEvent(page, env("a", { state: "deleted" }), none).items.map((e) => e.envId)).toEqual(["b"]);
    expect(applyEvent(page, env("zz", { state: "deleted" }), none)).toBe(page);
  });

  it("puts new matching environments at the top and leaves older unloaded ones for paging", () => {
    expect(applyEvent(page, env("c", { createdAt: "2026-05-03T00:00:00.000Z" }), none).items.map((e) => e.envId)).toEqual(["c", "b", "a"]);
    expect(applyEvent(page, env("old", { createdAt: "2026-04-01T00:00:00.000Z" }), none)).toBe(page);
    const pausedOnly = filtersFrom(new URLSearchParams("state=paused"));
    expect(applyEvent(page, env("c", { createdAt: "2026-05-03T00:00:00.000Z" }), pausedOnly)).toBe(page);
    expect(applyEvent({ items: [] }, env("c"), none).items).toHaveLength(1);
    expect(applyEvent({ items: [], nextCursor: "x" }, env("c"), none).items).toHaveLength(0);
  });
});
