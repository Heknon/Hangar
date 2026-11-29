import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { FORGE_CLIS, localT3Archive, PYTHON, UV } from "./build.ts";

describe("forge CLIs", () => {
  it("the example release manifest pins the same archives the bundle build verifies", () => {
    const example = readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "release", "hangar-release.yaml"), "utf8");
    for (const cli of Object.values(FORGE_CLIS)) {
      expect(example).toContain(`ref: ${cli.base(cli.version)}/${cli.archive(cli.version)}`);
      expect(example).toContain(`digest: sha256:${cli.sha256}`);
    }
    for (const download of [PYTHON, UV]) {
      expect(example).toContain(`ref: ${download.base}/${download.archive}`);
      expect(example).toContain(`digest: sha256:${download.sha256}`);
    }
  });
});

describe("a local T3 Code archive", () => {
  const archive = (name: string, sums?: (sha: string) => string) => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-t3-archive-"));
    writeFileSync(join(dir, name), "archive bytes");
    const sha = createHash("sha256").update("archive bytes").digest("hex");
    if (sums) writeFileSync(join(dir, "SHA256SUMS"), sums(sha));
    return { path: join(dir, name), sha };
  };

  it("takes its version from the release file name and records its sha256", () => {
    const { path, sha } = archive("t3-0.1.13-dev.abc123-linux-x64.tar.gz", (sha) => `${sha}  t3-0.1.13-dev.abc123-linux-x64.tar.gz\n`);
    expect(localT3Archive(path)).toMatchObject({ version: "0.1.13-dev.abc123", sha256: sha });
  });

  it("refuses an archive that does not match the SHA256SUMS beside it, or is not linux-x64", () => {
    const { path } = archive("t3-0.1.13-linux-x64.tar.gz", () => `${"0".repeat(64)}  t3-0.1.13-linux-x64.tar.gz\n`);
    expect(() => localT3Archive(path)).toThrow("does not match");
    expect(() => localT3Archive(archive("t3-0.1.13-darwin-arm64.tar.gz").path)).toThrow("is not named t3-<version>-linux-x64.tar.gz");
  });
});
