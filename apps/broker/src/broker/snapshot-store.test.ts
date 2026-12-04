import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { signRequest } from "@hangar/aws";
import { filesystemStore, s3Store } from "./snapshot-store.ts";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const AWS_EXAMPLE = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };

describe("SigV4", () => {
  it("matches AWS's documented example (GET Object with a Range header)", () => {
    const headers = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Range: "bytes=0-9" },
      payloadHash: EMPTY,
      region: "us-east-1",
      credentials: AWS_EXAMPLE,
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("stores", () => {
  const dir = mkdtempSync(join(tmpdir(), "hangar-snapshots-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("filesystem: put, get, delete, and refuses keys that escape", async () => {
    const store = filesystemStore(dir);
    await store.put("abc/env-1/snap-1.tar.gz", Buffer.from("x"));
    expect(await store.get("abc/env-1/snap-1.tar.gz")).toEqual(Buffer.from("x"));
    await store.delete("abc/env-1/snap-1.tar.gz");
    expect(await store.get("abc/env-1/snap-1.tar.gz")).toBeUndefined();
    await expect(store.put("../x", Buffer.from("x"))).rejects.toThrow(/invalid snapshot key/);
  });

  it("s3: path-style and virtual-hosted URLs, signed, with 404 as missing", async () => {
    const seen: { method: string; url: string; host: string; auth: string }[] = [];
    const objects = new Map<string, Buffer>();
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, host: req.headers.host!, auth: req.headers.authorization ?? "" });
        if (req.method === "PUT") objects.set(req.url!, Buffer.concat(chunks));
        if (req.method === "DELETE") objects.delete(req.url!);
        const body = req.method === "GET" ? objects.get(req.url!) : undefined;
        res.writeHead(req.method === "GET" && !body ? 404 : 200).end(body ?? "");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const store = s3Store({ endpoint: `http://127.0.0.1:${port}`, region: "us-east-1", bucket: "snaps", prefix: "hangar/", forcePathStyle: true, credentials: () => AWS_EXAMPLE });
    await store.put("o/env-1/s.tar.gz", Buffer.from("archive"));
    expect(await store.get("o/env-1/s.tar.gz")).toEqual(Buffer.from("archive"));
    await store.delete("o/env-1/s.tar.gz");
    expect(await store.get("o/env-1/s.tar.gz")).toBeUndefined();
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["PUT /snaps/hangar/o/env-1/s.tar.gz", "GET /snaps/hangar/o/env-1/s.tar.gz", "DELETE /snaps/hangar/o/env-1/s.tar.gz", "GET /snaps/hangar/o/env-1/s.tar.gz"]);
    expect(seen[0]!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

    const hosted: string[] = [];
    const virtual = s3Store({ endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1", bucket: "snaps", prefix: "", forcePathStyle: false, credentials: () => AWS_EXAMPLE, fetch: (async (url: URL) => (hosted.push(String(url)), new Response(null, { status: 404 }))) as typeof fetch });
    expect(await virtual.get("o/env-1/s.tar.gz")).toBeUndefined();
    expect(hosted).toEqual(["https://snaps.s3.eu-west-1.amazonaws.com/o/env-1/s.tar.gz"]);
    server.close();
  });
});
