import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "bun:test";
import { parseManifest } from "../../apps/cli/src/supply/manifest.ts";
import { chartArtifact, HELM, layoutArtifact, packChart } from "./manifest.ts";

const CHART = resolve(import.meta.dir, "../helm/islet");
const TMP = mkdtempSync(join(tmpdir(), "islet-release-test-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const names = (tgz: Uint8Array) => {
  const tar = gunzipSync(tgz);
  const out: string[] = [];
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = new TextDecoder().decode(tar.subarray(at, at + 100)).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(new TextDecoder().decode(tar.subarray(at + 124, at + 136)).replace(/\0.*$/s, ""), 8);
    out.push(name);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
};

describe("the release manifest's own artifacts", () => {
  it("packs the chart the same way every time, with its dependency inside and no tests", () => {
    const a = packChart(CHART, "1.2.3", 0);
    const b = packChart(CHART, "1.2.3", 0);
    expect(sha(a.tgz)).toBe(sha(b.tgz));
    expect(sha(packChart(CHART, "1.2.4", 0).tgz)).not.toBe(sha(a.tgz));
    const files = names(a.tgz);
    expect(files).toContain("islet/Chart.yaml");
    expect(files).toContain("islet/values.schema.json");
    expect(files).toContain("islet/charts/islet-kubernetes/templates/role.yaml");
    expect(files.some((f) => f.endsWith(".test.ts") || f.endsWith(".tgz"))).toBe(false);
    expect(a.chart).toMatchObject({ name: "islet", version: "1.2.3", appVersion: "1.2.3" });
  });

  it("wraps the chart in Helm's OCI media types", () => {
    const { tgz, chart } = packChart(CHART, "1.2.3", 0);
    const artifact = chartArtifact(tgz, chart);
    const manifest = JSON.parse(new TextDecoder().decode(artifact.top.bytes));
    expect(manifest.config.mediaType).toBe(HELM.config);
    expect(manifest.layers).toEqual([{ mediaType: HELM.chart, digest: sha(tgz), size: tgz.length }]);
    expect(artifact.digest).toBe(sha(artifact.top.bytes));
    const config = JSON.parse(new TextDecoder().decode(artifact.parts[0]!.bytes));
    expect(config).toMatchObject({ name: "islet", version: "1.2.3", apiVersion: "v2" });
  });

  it("reads an image out of an OCI layout with every blob under its index", () => {
    const dir = mkdtempSync(join(TMP, "islet-layout-"));
    mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
    const put = (bytes: Uint8Array) => (writeFileSync(join(dir, "blobs", "sha256", sha(bytes).slice(7)), bytes), sha(bytes));
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const layer = new TextEncoder().encode("layer");
    const config = enc({ architecture: "amd64", os: "linux" });
    const manifest = enc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: put(config), size: config.length }, layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: put(layer), size: layer.length }] });
    const index = enc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: put(manifest), size: manifest.length, platform: { os: "linux", architecture: "amd64" } }] });
    const top = put(index);
    writeFileSync(join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.index.v1+json", digest: top, size: index.length }] }));
    const artifact = layoutArtifact(dir);
    expect(artifact.digest).toBe(top);
    expect(artifact.parts.map((p) => p.descriptor.mediaType).sort()).toEqual(["application/vnd.oci.image.config.v1+json", "application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.oci.image.manifest.v1+json"]);
    // A missing blob is refused rather than carried across the gap half there.
    writeFileSync(join(dir, "blobs", "sha256", sha(layer).slice(7)), "changed");
    expect(() => layoutArtifact(dir)).toThrow();
  });

  it("writes a manifest airgap mirror accepts, with the chart Helm can render", () => {
    const out = mkdtempSync(join(TMP, "islet-release-"));
    const image = mkdtempSync(join(TMP, "islet-image-"));
    // The smallest image layout, and two stand-in binaries.
    mkdirSync(join(image, "oci", "blobs", "sha256"), { recursive: true });
    mkdirSync(join(image, "bin"));
    const config = new TextEncoder().encode("{}");
    const manifest = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: 2 }, layers: [] }));
    writeFileSync(join(image, "oci", "blobs", "sha256", sha(config).slice(7)), config);
    writeFileSync(join(image, "oci", "blobs", "sha256", sha(manifest).slice(7)), manifest);
    writeFileSync(join(image, "oci", "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha(manifest), size: manifest.length }] }));
    writeFileSync(join(image, "bin", "islet-linux-x64"), "x64");
    writeFileSync(join(image, "bin", "islet-linux-arm64"), "arm64");
    writeFileSync(join(image, "bin", "islet"), "not listed");
    const run = spawnSync(process.execPath, [join(import.meta.dir, "manifest.ts"), "--version", "9.9.9", "--image", image, "--out", out, "--registry", "registry.example.com/islet", "--files-base", "https://downloads.example.com/9.9.9"], { encoding: "utf8" });
    expect(run.stderr).not.toContain("error");
    expect(run.status).toBe(0);
    const release = parseManifest(readFileSync(join(out, "islet-release.yaml"), "utf8"));
    expect(release.version).toBe("9.9.9");
    const own = release.artifacts.slice(0, 4);
    expect(own.map((a) => [a.name, a.kind])).toEqual([
      ["islet/islet", "image"],
      ["islet/charts/islet", "oci-artifact"],
      ["islet-linux-arm64", "file"],
      ["islet-linux-x64", "file"],
    ]);
    expect(own[0]!.ref).toBe(`registry.example.com/islet/islet:9.9.9@${sha(manifest)}`);
    expect(own[3]).toMatchObject({ ref: "https://downloads.example.com/9.9.9/islet-linux-x64", digest: sha(new TextEncoder().encode("x64")) });
    // The third-party artifacts from examples/release/islet-release.yaml follow.
    expect(release.artifacts.some((a) => a.name.startsWith("gh_"))).toBe(true);
    const tgz = new Uint8Array(readFileSync(join(out, "islet-9.9.9.tgz")));
    expect(own[1]!.digest).toBe(chartArtifact(tgz, { apiVersion: "v2", name: "islet", version: "9.9.9", appVersion: "9.9.9" }).digest);
  });
});
