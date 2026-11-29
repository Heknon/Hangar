import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { parseChallenge, pullOci } from "./oci.ts";
import { defaultSkillName, discoverSkills, parseSkillSource, treeDigest } from "./skills.ts";
import { extractTar } from "./tar.ts";

const fixture = join(import.meta.dirname, "..", "..", "test-fixtures", "skills", "hello");
const temp = () => mkdtempSync(join(tmpdir(), "hangar-skill-"));

describe("parseSkillSource", () => {
  it("parses OCI tags and digests", () => {
    expect(parseSkillSource("oci://registry.internal/skills/conventions:1.3")).toEqual({
      kind: "oci",
      registry: "registry.internal",
      repository: "skills/conventions",
      reference: "1.3",
    });
    const digest = `sha256:${"a".repeat(64)}`;
    expect(parseSkillSource(`oci://localhost:5000/skills/x@${digest}`)).toEqual({ kind: "oci", registry: "localhost:5000", repository: "skills/x", reference: digest });
    expect(() => parseSkillSource("oci://localhost:5000/skills/x")).toThrow(/tag or digest/);
    expect(() => parseSkillSource("oci://r/x@sha256:short")).toThrow(/64 hex/);
  });

  it("parses git sources with a ref and path", () => {
    expect(parseSkillSource("git+https://github.com/acme/skills.git#v1.2.0/review/strict")).toEqual({
      kind: "git",
      url: "https://github.com/acme/skills.git",
      ref: "v1.2.0",
      path: "review/strict",
    });
    expect(defaultSkillName(parseSkillSource("git+https://github.com/acme/skills.git#v1/review"))).toBe("review");
    expect(defaultSkillName(parseSkillSource("git+https://github.com/acme/skills.git#v1"))).toBe("skills");
    expect(() => parseSkillSource("git+http://x/y.git#v1")).toThrow(/https/);
    expect(() => parseSkillSource("git+https://x/y.git#v1/../../etc")).toThrow(/\.\./);
  });

  it("resolves relative file paths against the bundle", () => {
    expect(parseSkillSource("file://skills/hello", "/opt/hangar")).toEqual({ kind: "file", path: "/opt/hangar/skills/hello" });
    expect(parseSkillSource("file:///srv/skills/hello")).toEqual({ kind: "file", path: "/srv/skills/hello" });
    expect(() => parseSkillSource("https://example.com/skill")).toThrow(/must be/);
  });
});

describe("discoverSkills and treeDigest", () => {
  it("finds a single skill or one directory per skill", () => {
    expect(discoverSkills(fixture, "hello", "s")).toEqual([{ name: "hello", dir: fixture }]);
    const root = temp();
    cpSync(fixture, join(root, "a"), { recursive: true });
    cpSync(fixture, join(root, "b"), { recursive: true });
    expect(discoverSkills(root, "x", "s").map((skill) => skill.name)).toEqual(["a", "b"]);
    mkdirSync(join(root, "c"));
    expect(() => discoverSkills(root, "x", "s")).toThrow(/c has no SKILL.md/);
  });

  it("is stable across copies and changes with content", () => {
    const copy = join(temp(), "hello");
    cpSync(fixture, copy, { recursive: true });
    expect(treeDigest(copy)).toBe(treeDigest(fixture));
    writeFileSync(join(copy, "extra.md"), "x");
    expect(treeDigest(copy)).not.toBe(treeDigest(fixture));
  });
});

describe("extractTar", () => {
  it("extracts files from a gzipped tar and refuses path escapes", () => {
    const src = temp();
    mkdirSync(join(src, "hello", "scripts"), { recursive: true });
    writeFileSync(join(src, "hello", "SKILL.md"), "# hi\n");
    writeFileSync(join(src, "hello", "scripts", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const archive = execFileSync("tar", ["-czf", "-", "-C", src, "hello"]);
    const dest = temp();
    extractTar(archive, dest);
    expect(readFileSync(join(dest, "hello", "SKILL.md"), "utf8")).toBe("# hi\n");

    const evil = Buffer.alloc(1024);
    evil.write("../evil", 0);
    evil.write("0000644\0", 100);
    evil.write("00000000000\0", 124);
    evil.write("0", 156);
    expect(() => extractTar(evil, dest)).toThrow(/escapes/);
  });
});

describe("pullOci", () => {
  let server: Server;
  let registry = "";
  let tokenRequests = 0;
  const layer = (() => {
    const src = temp();
    cpSync(fixture, join(src, "hello"), { recursive: true });
    return execFileSync("tar", ["-czf", "-", "-C", src, "hello"]);
  })();
  const digest = (data: Buffer | string) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.empty.v1+json", digest: digest("{}"), size: 2 },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: digest(layer), size: layer.length }],
  });

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url!, "http://x");
      if (url.pathname === "/token") {
        tokenRequests++;
        expect(url.searchParams.get("scope")).toBe("repository:skills/hello:pull");
        response.end(JSON.stringify({ token: "t0k" }));
        return;
      }
      if (request.headers.authorization !== "Bearer t0k") {
        response.writeHead(401, { "www-authenticate": `Bearer realm="http://${registry}/token",service="test",scope="repository:skills/hello:pull"` });
        response.end();
        return;
      }
      if (url.pathname === "/v2/skills/hello/manifests/1.0" || url.pathname === `/v2/skills/hello/manifests/${digest(manifest)}`) {
        response.writeHead(200, { "content-type": "application/vnd.oci.image.manifest.v1+json" });
        response.end(manifest);
      } else if (url.pathname === `/v2/skills/hello/blobs/${digest(layer)}`) {
        response.end(layer);
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    registry = `127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });
  afterAll(() => server.close());

  it("follows the bearer challenge, verifies digests and untars layers", async () => {
    const dest = temp();
    const pulled = await pullOci({ registry, repository: "skills/hello", reference: "1.0" }, dest);
    expect(pulled).toBe(digest(manifest));
    expect(tokenRequests).toBe(1);
    expect(treeDigest(join(dest, "hello"))).toBe(treeDigest(fixture));
    await pullOci({ registry, repository: "skills/hello", reference: digest(manifest) }, temp());
  });

  it("parses challenges", () => {
    expect(parseChallenge('Bearer realm="https://auth.docker.io/token",service="registry.docker.io"')).toEqual({
      realm: "https://auth.docker.io/token",
      service: "registry.docker.io",
    });
    expect(parseChallenge("Basic realm=x")).toBeUndefined();
  });
});
