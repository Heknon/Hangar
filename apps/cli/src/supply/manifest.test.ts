import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { IsletError } from "@islet/protocol";
import { parseImageRef, parseManifest } from "./manifest.ts";

const digest = `sha256:${"a".repeat(64)}`;
const manifest = (artifacts: string) => `apiVersion: islet/1\nkind: Release\nversion: 0.1.0\nartifacts:\n${artifacts}`;
const refused = (text: string) => {
  try {
    parseManifest(text);
  } catch (error) {
    expect(error).toBeInstanceOf(IsletError);
    return (error as IsletError).message;
  }
  throw new Error("expected the manifest to be refused");
};

describe("release manifest", () => {
  it("parses image refs", () => {
    expect(parseImageRef("mirror.gcr.io/library/busybox:1.36@sha256:x")).toEqual({ repository: "mirror.gcr.io/library/busybox", tag: "1.36", digest: "sha256:x" });
    expect(parseImageRef("localhost:5000/a/b")).toEqual({ repository: "localhost:5000/a/b" });
    expect(parseImageRef("oci://reg.internal/skills/x:1.3")).toEqual({ repository: "reg.internal/skills/x", tag: "1.3" });
  });

  it("accepts the example release manifest", () => {
    const text = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "examples", "release", "islet-release.yaml"), "utf8");
    expect(parseManifest(text).artifacts.map((a) => [a.name, a.kind])).toEqual([
      ["gh_2.105.0_linux_amd64.tar.gz", "file"],
      ["glab_1.133.0_linux_amd64.tar.gz", "file"],
      ["cpython-3.13.18+20261124-x86_64-unknown-linux-gnu-install_only.tar.gz", "file"],
      ["uv-x86_64-unknown-linux-musl.tar.gz", "file"],
      ["code-server-4.146.0-linux-amd64.tar.gz", "file"],
    ]);
  });

  it("accepts pinned artifacts of every kind", () => {
    const parsed = parseManifest(
      manifest(`  - { name: islet/bundle, kind: image, ref: "reg.example/islet/bundle:0.1.0", digest: "${digest}" }
  - { name: skills/conventions, kind: oci-artifact, ref: "oci://reg.example/skills/conventions@${digest}", digest: "${digest}" }
  - { name: is-number, kind: npm, ref: "is-number@7.0.0", digest: "${digest}" }
  - { name: "@scope/pkg", kind: npm, ref: "@scope/pkg@1.2.3-rc.1", digest: "${digest}" }
  - { name: node.tar.xz, kind: file, ref: "https://example.com/node.tar.xz", digest: "${digest}" }
`),
    );
    expect(parsed.artifacts).toHaveLength(5);
  });

  it("refuses anything that could resolve latest or is not pinned by sha256", () => {
    expect(refused(manifest(`  - { name: busybox, kind: image, ref: "busybox:1.36" }\n`))).toMatch(/artifacts\.0\.digest/);
    expect(refused(manifest(`  - { name: busybox, kind: image, ref: "busybox:latest", digest: "${digest}" }\n`))).toMatch(/latest/);
    expect(refused(manifest(`  - { name: busybox, kind: image, ref: "busybox", digest: "md5:abc" }\n`))).toMatch(/sha256/);
    expect(refused(manifest(`  - { name: busybox, kind: image, ref: "busybox@sha256:${"b".repeat(64)}", digest: "${digest}" }\n`))).toMatch(/differs from digest/);
    expect(refused(manifest(`  - { name: x, kind: npm, ref: "x@^1.0.0", digest: "${digest}" }\n`))).toMatch(/exact version/);
    expect(refused(manifest(`  - { name: x, kind: npm, ref: "x@latest", digest: "${digest}" }\n`))).toMatch(/exact version/);
    expect(refused(manifest(`  - { name: ../etc, kind: file, ref: "https://e.example.com/x", digest: "${digest}" }\n`))).toMatch(/plain name/);
    expect(refused(manifest(`  - { name: x, kind: file, ref: "ftp://e.example.com/x", digest: "${digest}" }\n`))).toMatch(/URL/);
    expect(refused(manifest(`  - { name: Busy, kind: image, ref: "busybox:1", digest: "${digest}" }\n`))).toMatch(/repository path/);
    expect(refused(manifest(`  - { name: a, kind: file, ref: "https://e.example.com/x", digest: "${digest}" }\n  - { name: a, kind: file, ref: "https://e.example.com/y", digest: "${digest}" }\n`))).toMatch(/duplicate/);
    expect(refused(manifest(`  - { name: a, kind: file, ref: "https://e.example.com/x", digest: "${digest}", extra: 1 }\n`))).toMatch(/unknown key/);
    expect(refused(`apiVersion: islet/1\nkind: Release\nversion: latest\nartifacts:\n  - { name: a, kind: file, ref: "https://e.example.com/x", digest: "${digest}" }\n`)).toMatch(/latest/);
  });
});
