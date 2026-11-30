import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { CODE_SERVER, coreSizes, FORGE_CLIS, imagePlan, localT3Archive, PYTHON, runtimeSummaries, UV } from "./build.ts";

describe("forge CLIs", () => {
  it("the example release manifest pins the same archives the bundle build verifies", () => {
    const example = readFileSync(join(import.meta.dirname, "..", "..", "..", "examples", "release", "hangar-release.yaml"), "utf8");
    for (const cli of Object.values(FORGE_CLIS)) {
      expect(example).toContain(`ref: ${cli.base(cli.version)}/${cli.archive(cli.version)}`);
      expect(example).toContain(`digest: sha256:${cli.sha256}`);
    }
    for (const download of [PYTHON, UV, CODE_SERVER]) {
      expect(example).toContain(`ref: ${download.base}/${download.archive}`);
      expect(example).toContain(`digest: sha256:${download.sha256}`);
    }
  });
});

describe("the runtimes the bundle describes", () => {
  it("says which need root, and counts only the components each brings itself", () => {
    const root = join(import.meta.dirname, "..");
    const component = (name: string, size: number) => ({ name, version: "1", digest: "sha256:x", size, entry: "bin/x", provides: ["x"], detect: { command: "x", range: "*" } }) as const;
    const components = [component("node", 100), component("claude-code", 10), component("codex", 20), component("opencode", 30), component("python", 1000), component("uv", 1000), component("code-server", 700), component("t3", 400)];
    // The package's own runtimes/ is laid out as a built bundle's.
    expect(runtimeSummaries(root, ["control", "agents", "sshd", "code-server", "t3-server"], components as never)).toEqual([
      { name: "control", version: "0.1.0", kind: "ws", description: expect.any(String), always: true, root: false, size: 0 },
      { name: "agents", version: "0.1.0", kind: "none", description: expect.any(String), root: false, size: 160 },
      { name: "sshd", version: "0.1.0", kind: "ssh", description: expect.any(String), root: true, size: 0 },
      { name: "code-server", version: "0.0.0", kind: "ws", description: expect.any(String), root: false, size: 700 },
      // Its own T3 Code only: the agents it brings count under agents, so a sum counts them once.
      { name: "t3-server", version: "0.0.0", kind: "ws", description: expect.any(String), root: false, size: 400, requires: ["agents"] },
    ]);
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

describe("the core's size per platform", () => {
  it("counts each platform's own program, and gh, glab and the component lists only where the image carries them (x64)", () => {
    expect(coreSizes(5_000_000, { "linux-x64": 110_000_000, "linux-arm64": 109_000_000 }, 4_000_000)).toEqual({
      "linux-x64": { size: 115_000_000 },
      "linux-arm64": { size: 110_000_000 + '{\n  "components": []\n}\n'.length },
    });
  });
});

describe("the bundle image's platforms", () => {
  it("builds both where Docker can hold them, else this Docker's own, saying why, and one when asked", () => {
    const docker = { buildx: true, containerdStore: true, native: "linux-x64" as const };
    expect(imagePlan(undefined, docker)).toEqual({ platforms: ["linux-x64", "linux-arm64"] });
    expect(imagePlan("linux-arm64", { ...docker, buildx: false })).toEqual({ platforms: ["linux-arm64"] });
    const noBuildx = imagePlan(undefined, { ...docker, buildx: false });
    expect(noBuildx.platforms).toEqual(["linux-x64"]);
    expect(noBuildx.note).toMatch(/^building the bundle image for linux\/amd64 only: docker buildx is not installed .*--platform and a --tag of its own/);
    const classic = imagePlan(undefined, { ...docker, containerdStore: false, native: "linux-arm64" });
    expect(classic.platforms).toEqual(["linux-arm64"]);
    expect(classic.note).toMatch(/for linux\/arm64 only: .*containerd-snapshotter/);
  });
});
