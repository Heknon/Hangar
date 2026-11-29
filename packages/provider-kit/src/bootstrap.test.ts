import { describe, expect, it } from "bun:test";
import { boundDiagnostics, refuseSharedVolume } from "./bootstrap.ts";

describe("boundDiagnostics", () => {
  it("redacts the environment's short secrets and keeps long lines whole", () => {
    const long = `start ${"x".repeat(6000)} end`;
    const out = boundDiagnostics({ events: [{ at: "t", message: "pin 4821 rejected" }], logs: [{ source: "init", lines: ["pw is 4821", long] }] } as never, ["4821"]);
    expect(JSON.stringify(out)).not.toContain("4821");
    expect(out.logs?.[0]?.lines[1]).toBe(long);
  });
});

describe("refuseSharedVolume", () => {
  it("lets per-environment volumes through and refuses shared ones by name", () => {
    expect(() => refuseSharedVolume({}, "docker")).not.toThrow();
    expect(() => refuseSharedVolume({ customizations: { hangar: { volume: { name: "scratch", scope: "environment" } } } }, "docker")).not.toThrow();
    expect(() => refuseSharedVolume({ customizations: { hangar: { volume: { name: "user-home", scope: "user" } } } }, "docker")).toThrow(
      expect.objectContaining({ code: "unsupported_field", path: "customizations.hangar.storage", message: expect.stringContaining("user-home") }),
    );
  });
});
