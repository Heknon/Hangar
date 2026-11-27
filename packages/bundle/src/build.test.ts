import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FORGE_CLIS } from "./build.ts";

describe("forge CLIs", () => {
  it("the example release manifest pins the same archives the bundle build verifies", () => {
    const example = readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "release", "hangar-release.yaml"), "utf8");
    for (const cli of Object.values(FORGE_CLIS)) {
      expect(example).toContain(`ref: ${cli.base(cli.version)}/${cli.archive(cli.version)}`);
      expect(example).toContain(`digest: sha256:${cli.sha256}`);
    }
  });
});
