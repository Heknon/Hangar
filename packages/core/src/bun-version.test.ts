import { describe, expect, it } from "bun:test";
import { unsupportedRuntime } from "./bun-version.ts";

describe("the runtime check", () => {
  it("accepts Bun 1.4.4 and later, and names what it found otherwise", () => {
    for (const version of ["1.4.4", "1.4.5", "1.5.0", "2.0.0"]) expect(unsupportedRuntime(version)).toBeUndefined();
    expect(unsupportedRuntime("1.2.21")).toBe("Hangar needs Bun >=1.4.4, and this is Bun 1.2.21");
    expect(unsupportedRuntime("1.4.3")).toBe("Hangar needs Bun >=1.4.4, and this is Bun 1.4.3");
    expect(unsupportedRuntime(undefined, "v22.18.0")).toBe("Hangar needs Bun >=1.4.4, and this is Node v22.18.0");
  });
});
