import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { HangarError } from "@hangar/protocol";
import { allowList, checkedFetch, type CheckedInit } from "./outbound.ts";
import { s3Store } from "./snapshot-store.ts";

/**
 * checkedFetch reads at most what its call allows (review 6a S6): a bucket's server, which its owner runs, cannot
 * make the broker hold more than an archive's worth (the policy's size) or, for anything else, SMALL_ANSWER.
 */
const MB = 1024 * 1024;
let server: Server;
let base = "";
/** How many bytes each answer got out before its connection closed. */
const sent: Record<string, number> = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    // A bucket's key cannot carry a query: `size-<n>` in the path says how much, too.
    const size = Number(/size-(\d+)/.exec(url.pathname)?.[1] ?? url.searchParams.get("size") ?? 0);
    const declared = url.searchParams.get("declared") !== "no" && !url.pathname.includes("/undeclared/");
    const status = Number(url.searchParams.get("status") ?? 200);
    const name = url.pathname;
    sent[name] = 0;
    req.resume();
    res.writeHead(status, declared ? { "content-length": String(size) } : {});
    const chunk = Buffer.alloc(64 * 1024, 120);
    // A bucket that stops answering partway: one chunk, then nothing, the connection left open.
    if (url.pathname.includes("/stall/")) return void (sent[name] = chunk.length, res.write(chunk));
    const pump = () => {
      while (sent[name]! < size) {
        const part = chunk.subarray(0, Math.min(chunk.length, size - sent[name]!));
        sent[name]! += part.length;
        if (!res.write(part)) return void res.once("drain", pump);
      }
      res.end();
    };
    pump();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

const fetchIt = checkedFetch(allowList(["127.0.0.1/32"]));
const get = (path: string, init: CheckedInit = {}) => fetchIt(`${base}${path}`, { signal: AbortSignal.timeout(30_000), ...init } as RequestInit);

describe("checkedFetch reads no more than its call allows", () => {
  test("with no cap given, an answer over 64 KB is refused at once from its content-length", async () => {
    await expect(get("/declared?size=" + 8 * MB)).rejects.toThrow("the answer is too large");
  });

  test("one with no content-length fails as it is read, and the rest is not fetched", async () => {
    const response = await get("/chunked?declared=no&size=" + 64 * MB);
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow("the answer is too large");
    // Cut off: the server could not send its 64 MB.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent["/chunked"]!).toBeLessThan(16 * MB);
  });

  test("a call allowed more (an archive's GET) reads it whole", async () => {
    const response = await get("/archive?size=" + 2 * MB, { maxBytes: 3 * MB });
    expect((await response.arrayBuffer()).byteLength).toBe(2 * MB);
    await expect(get("/archive-big?size=" + 4 * MB, { maxBytes: 3 * MB })).rejects.toThrow("the answer is too large");
  });

  test("a small answer, and one with no body, still come back", async () => {
    expect(await (await get("/small?size=10")).text()).toBe("x".repeat(10));
    expect((await get("/none?status=204")).status).toBe(204);
  });
});

describe("a bucket read through checkedFetch", () => {
  const store = (maxBytes?: number, idleTimeoutMs?: number) =>
    s3Store({
      endpoint: base,
      region: "eu-test-1",
      bucket: "b",
      prefix: "",
      forcePathStyle: true,
      credentials: () => ({ accessKeyId: "AKIATEST", secretAccessKey: "secret" }),
      ...(maxBytes ? { maxBytes } : {}),
      ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
      fetch: fetchIt,
    });

  test("an archive larger than the policy allows is refused in the broker's words", async () => {
    const big = store(MB);
    const error = await big.get(`over/size-${2 * MB}`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HangarError);
    expect((error as HangarError).message).toBe("the snapshot store could not be reached (GET): refused, the answer is too large");
  });

  const drain = async (body: NodeJS.ReadableStream) => {
    let bytes = 0;
    for await (const chunk of body) bytes += (chunk as Buffer).length;
    return bytes;
  };

  test("an archive opened for a restore streams, at the pace it is read (review 6a N9)", async () => {
    const opened = (await store(3 * MB).open!(`ok/size-${2 * MB}`))!;
    expect(opened.size).toBe(2 * MB);
    expect(await drain(opened.body)).toBe(2 * MB);
    // A restore that reads slowly leaves the rest with the bucket, not in the broker's memory.
    const held = (await store(64 * MB).open!(`held/undeclared/size-${32 * MB}`))!;
    await held.body[Symbol.asyncIterator]().next();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sent["/b/held/undeclared/size-" + 32 * MB]).toBeLessThan(16 * MB);
    held.body.destroy();
  });

  test("an archive opened for a restore has no limit on its whole length, only on a pause with no byte (review 6a r3 S2)", async () => {
    // A slow environment: 2 MiB read at about 1.5 MiB/s, taking several idle limits in all.
    const slow = (await store(3 * MB, 400).open!(`slow/size-${2 * MB}`))!;
    const started = Date.now();
    let bytes = 0;
    for await (const chunk of slow.body) {
      bytes += (chunk as Buffer).length;
      await new Promise((resolve) => setTimeout(resolve, Math.ceil((chunk as Buffer).length / (64 * 1024)) * 40));
    }
    expect(bytes).toBe(2 * MB);
    expect(Date.now() - started).toBeGreaterThan(800);
    // A bucket that stops sending is given up after the idle limit, in the broker's words.
    const stalled = (await store(3 * MB, 400).open!(`stall/size-${2 * MB}`))!;
    const error = await drain(stalled.body).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HangarError);
    expect((error as HangarError).message).toContain("the snapshot store could not be reached (GET)");
  }, 15_000);

  test("an archive opened for a restore is cut at the policy's size, in the broker's words", async () => {
    const refused = await store(3 * MB).open!(`over/size-${4 * MB}`).catch((e: unknown) => e);
    expect((refused as HangarError).message).toBe("the snapshot store could not be reached (GET): refused, the answer is too large");
    // Nothing said how large: it fails as it is read, once it passes the size.
    const cut = (await store(3 * MB).open!(`cut/undeclared/size-${5 * MB}`))!;
    expect(cut.size).toBeUndefined();
    const error = await drain(cut.body).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HangarError);
    expect((error as HangarError).message).toBe("the snapshot store could not be reached (GET): refused, the answer is too large");
    expect(sent["/b/cut/undeclared/size-" + 5 * MB]).toBeLessThan(5 * MB);
  });

  test("an error, a write's answer and the readiness probe read only 64 KB", async () => {
    // With no maxBytes (the check, the bucket test), a GET of an archive's size is refused too.
    const error = await store().get(`probe/size-${MB}`).catch((e: unknown) => e);
    expect((error as HangarError).message).toContain("refused, the answer is too large");
  });
});
