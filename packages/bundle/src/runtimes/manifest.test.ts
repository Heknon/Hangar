import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { CONTROL_PORT } from "@hangar/protocol";
import { loadRuntimes, resolveRuntimes } from "./manifest.ts";
import { satisfies } from "./semver.ts";
import { runtimeEnv } from "./supervisor.ts";

const shipped = join(import.meta.dirname, "..", "..", "runtimes");

describe("runtime manifests", () => {
  it("loads every shipped runtime.json", () => {
    const catalog = loadRuntimes(shipped);
    expect([...catalog.keys()].sort()).toEqual(["agents", "code-server", "control", "echo", "sshd", "t3-server"]);
    expect(catalog.get("control")!.manifest).toMatchObject({ kind: "ws", port: CONTROL_PORT, always: true, health: { http: "/healthz" }, start: { command: ["${HANGAR_HOME}/lib/hangar", "environment", "control"] } });
    expect(catalog.get("control")!.manifest.start?.root).toBe(false);
    expect(catalog.get("code-server")!.manifest).toMatchObject({ kind: "ws", port: 13337, health: { http: "/healthz" }, start: { command: ["${HANGAR_CODE_SERVER}", "--bind-addr", "${HOST}:${PORT}", "--auth", "none", "--disable-telemetry", "--disable-update-check", "--disable-workspace-trust", "."] } });
    expect(catalog.get("echo")!.manifest).toMatchObject({ kind: "ws", port: 8080, health: { http: "/healthz" } });
    expect(catalog.get("t3-server")!.manifest).toMatchObject({ kind: "ws", port: 3773, requires: ["agents"], health: { http: "/.well-known/t3/environment" } });
    expect(catalog.get("sshd")!.manifest).toMatchObject({ kind: "ssh", port: 2222, start: { root: true } });
    expect(catalog.get("agents")!.manifest.kind).toBe("none");
  });

  it("starts control first, then requires before what needs them, once each", () => {
    const catalog = loadRuntimes(shipped);
    const order = resolveRuntimes([{ name: "t3-server" }, { name: "agents" }, { name: "echo" }], catalog).map((entry) => entry.manifest.name);
    expect(order).toEqual(["control", "agents", "t3-server", "echo"]);
    expect(resolveRuntimes([], catalog).map((entry) => entry.manifest.name)).toEqual(["control"]);
    expect(resolveRuntimes([{ name: "echo" }, { name: "control" }], catalog).map((entry) => entry.manifest.name)).toEqual(["control", "echo"]);
  });

  it("fails clearly on an unknown runtime or a version mismatch", () => {
    const catalog = loadRuntimes(shipped);
    expect(() => resolveRuntimes([{ name: "jupyter" }], catalog)).toThrow("runtime jupyter is not in this bundle; available: agents, code-server, control, echo, sshd, t3-server");
    expect(() => resolveRuntimes([{ name: "echo", version: ">=9" }], catalog)).toThrow(/echo@>=9 was requested but the bundle has 0.1.0/);
  });

  it("rejects invalid manifests with the file path", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-rt-"));
    mkdirSync(join(dir, "bad"));
    writeFileSync(join(dir, "bad", "runtime.json"), JSON.stringify({ name: "bad", version: "1", kind: "http" }));
    expect(() => loadRuntimes(dir)).toThrow(/bad\/runtime.json/);
  });

  it("substitutes ${VAR} in start.env from the runtime env", () => {
    const entry = loadRuntimes(shipped).get("t3-server")!;
    const env = runtimeEnv(entry, { env: { HOME: "/home/dev", PATH: "/bin" }, bundleHome: "/opt/hangar", activityDir: "/run/hangar/activity" });
    expect(env).toMatchObject({ HANGAR_ACTIVITY_FILE: "/run/hangar/activity/t3-server", PORT: "3773", HOST: "0.0.0.0", HANGAR_HOME: "/opt/hangar", T3CODE_HOME: "/home/dev/.t3", T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0" });
    // `t3 serve` never bootstraps a project; the default command honors the variable, so the workspace is the thread's project.
    // Bootstrap points HANGAR_T3 at the image's t3 or the bundle's.
    expect(entry.manifest.start!.command).toEqual(["${HANGAR_T3}"]);
    expect(env).toMatchObject({ T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "1", T3CODE_NO_BROWSER: "1" });
  });
});

describe("satisfies", () => {
  it.each([
    ["0.0.41", ">=0.0.40", true],
    ["0.0.39", ">=0.0.40", false],
    ["1.4.0", "^1.2", true],
    ["2.0.0", "^1.2", false],
    ["0.3.5", "^0.3.1", true],
    ["0.4.0", "^0.3.1", false],
    ["1.2.9", "~1.2.0", true],
    ["1.3.0", "~1.2.0", false],
    ["1.5.0", ">=1 <2", true],
    ["1.0.0", "1.0.0", true],
    ["1.0.0", undefined, true],
    ["1.0.0", "*", true],
  ])("%s %p → %p", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });
});
