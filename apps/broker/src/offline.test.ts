import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Self-hosted mode never phones home and never limits anything for billing (billing.md). Run offline in a process of
 * its own (so no other test has loaded billing), with payments configured, a broker never loads the billing module,
 * allows every feature, serves /docs (built in the same process), and makes no connection off the machine.
 */

describe("a self-hosted broker", () => {
  it("works fully offline: no billing loaded, every feature allowed, nothing leaves the machine", () => {
    const env = { ...process.env };
    delete env.HANGAR_MODE;
    const child = spawnSync(process.execPath, [join(import.meta.dir, "offline-fixture.ts")], { encoding: "utf8", timeout: 90_000, env });
    expect(child.status, child.stderr).toBe(0);
    const results = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
    expect(results).toEqual({
      org: 201,
      member: 200,
      share: 200,
      shared: 200,
      billingView: 404,
      checkout: 404,
      webhook: 404,
      wellKnown: null,
      entitlements: true,
      billing: true,
      syncJob: true,
      features: [true, true, true, true, true],
      limits: ["Infinity", "Infinity"],
      rows: 0,
      loaded: false,
      // The docs, built and served here with no network; / stays the console (the landing page is cloud mode's).
      docs: ["200 Hangar docs", "200 Getting started · Hangar docs", "200 API reference · Hangar docs", "200 application/json", "200 text/css; charset=utf-8", "404 No such page · Hangar docs", "200 console"],
      attempts: [],
      // fetch, DNS, a socket and TLS to Paddle, before the broker starts: the guard does refuse them.
      guard: ["refused", "refused", "refused", "refused"],
    });
  }, 90_000);

  it("imports billing/ only by import(), from createBroker in cloud mode", () => {
    const root = import.meta.dir;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== "billing" && name !== "node_modules") walk(path);
        } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          const text = readFileSync(path, "utf8");
          if (/^\s*(import|export)\s[^;]*from\s+["'][^"']*\/billing\//m.test(text) || /require\(["'][^"']*\/billing\//.test(text)) offenders.push(path.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
    const dynamic = readFileSync(join(root, "broker", "broker.ts"), "utf8").match(/import\(["'][^"']*\/billing\/[^"']*["']\)/g);
    expect(dynamic).toEqual(['import("../billing/index.ts")']);
  });
});
