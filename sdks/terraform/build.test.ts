import { afterAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `bun run check` builds and vets the Go code: the Terraform provider (`go build ./...`, `go vet ./...`, which also
 * compiles its tests) and the webhook example's receiver (examples/webhooks/verify.go). Without Go they are skipped,
 * and say so. Go's caches are its own (GOCACHE, GOMODCACHE, GOPATH) when set, else a temporary directory removed
 * afterwards; the provider's modules are fetched from the Go proxy the first time.
 */

const go = [process.env.GO, "go", "/usr/local/go/bin/go"].find((bin) => bin && spawnSync(bin, ["version"], { stdio: "ignore" }).status === 0);
if (!go) console.warn("Go is not installed (no `go` on PATH, nor $GO): the Terraform provider and the Go webhook example are not built or vetted.");

const scratch = mkdtempSync(join(tmpdir(), "hangar-go-build-"));
const env = {
  ...(process.env as Record<string, string>),
  GOCACHE: process.env.GOCACHE ?? join(scratch, "cache"),
  GOMODCACHE: process.env.GOMODCACHE ?? join(scratch, "mod"),
  GOPATH: process.env.GOPATH ?? join(scratch, "path"),
  GOTMPDIR: process.env.GOTMPDIR ?? scratch,
  GOTOOLCHAIN: "local",
  GOFLAGS: "-modcacherw",
};

function run(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = spawn(go!, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => done({ code: code ?? 1, out }));
  });
}

afterAll(() => {
  // Go writes its module cache read-only.
  spawnSync("chmod", ["-R", "u+w", scratch]);
  rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!go)("the Go code", () => {
  it("builds and vets the Terraform provider", async () => {
    const provider = import.meta.dir;
    for (const args of [["build", "./..."], ["vet", "./..."]]) {
      const { code, out } = await run(provider, args);
      expect(code, `go ${args.join(" ")} in sdks/terraform:\n${out}`).toBe(0);
    }
  }, 600_000);

  it("vets the webhook example's Go receiver", async () => {
    const { code, out } = await run(join(import.meta.dir, "../../examples/webhooks"), ["vet", "verify.go"]);
    expect(code, `go vet verify.go in examples/webhooks:\n${out}`).toBe(0);
  }, 300_000);
});
