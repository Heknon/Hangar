import { describe, expect, it } from "vitest";
import { refuseSharedVolume } from "./bootstrap.ts";

describe("refuseSharedVolume", () => {
  it("lets per-environment volumes through and refuses shared ones by name", () => {
    expect(() => refuseSharedVolume({}, "docker")).not.toThrow();
    expect(() => refuseSharedVolume({ customizations: { hangar: { volume: { name: "scratch", scope: "environment" } } } }, "docker")).not.toThrow();
    expect(() => refuseSharedVolume({ customizations: { hangar: { volume: { name: "user-home", scope: "user" } } } }, "docker")).toThrow(
      expect.objectContaining({ code: "unsupported_field", path: "customizations.hangar.storage", message: expect.stringContaining("user-home") }),
    );
  });
});
