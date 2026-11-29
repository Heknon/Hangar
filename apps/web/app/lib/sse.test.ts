import { describe, expect, it } from "bun:test";
import type { Fetch } from "./api.ts";
import { createSseParser, readSse, watchEnvironment, type SseMessage } from "./sse.ts";

function collect(chunks: string[]) {
  const out: SseMessage[] = [];
  const retries: number[] = [];
  const parser = createSseParser((m) => out.push(m), (ms) => retries.push(ms));
  for (const chunk of chunks) parser.push(chunk);
  parser.end();
  return { out, retries };
}

describe("SSE parser", () => {
  it("parses the broker's status events", () => {
    const { out } = collect([`event: status\ndata: {"a":1}\n\n`, `event: status\ndata: {"a":2}\n\n`]);
    expect(out).toEqual([
      { event: "status", data: `{"a":1}` },
      { event: "status", data: `{"a":2}` },
    ]);
  });

  it("handles events split across arbitrary chunk boundaries, including inside CRLF", () => {
    const text = `event: status\r\ndata: one\r\n\r\nevent: x\rdata: two\r\r`;
    for (let size = 1; size <= text.length; size++) {
      const chunks: string[] = [];
      for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
      expect(collect(chunks).out, `chunk size ${size}`).toEqual([
        { event: "status", data: "one" },
        { event: "x", data: "two" },
      ]);
    }
  });

  it("joins multi-line data, ignores comments, strips one leading space, tracks ids and retry", () => {
    const { out, retries } = collect([`: keep-alive\n`, `id: 7\nretry: 3000\ndata:  two spaces\ndata:x\n\n`, `data: after\n\n`]);
    expect(out).toEqual([
      { event: "message", data: " two spaces\nx", id: "7" },
      { event: "message", data: "after", id: "7" },
    ]);
    expect(retries).toEqual([3000]);
  });

  it("does not dispatch empty events or an unterminated trailing event", () => {
    const { out } = collect([`event: status\n\n`, `﻿data: x`]);
    expect(out).toEqual([]);
  });

  it("strips a BOM at the start of the stream", () => {
    expect(collect([`﻿data: x\n\n`]).out).toEqual([{ event: "message", data: "x" }]);
  });
});

const env = (state: string) => ({
  envId: "env-1",
  name: "my-app",
  owner: "alice",
  state,
  createdAt: "2026-11-27T10:00:00Z",
  lastActiveAt: "2026-11-27T10:00:00Z",
  specHash: "sha256:x",
  provider: "docker",
});

function streamResponse(parts: string[], init: ResponseInit = { status: 200 }) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(body, { ...init, headers: { "content-type": "text/event-stream" } });
}

describe("readSse / watchEnvironment", () => {
  it("sends the bearer token and parses a fetched stream", async () => {
    let auth: string | null = null;
    const fetchImpl: Fetch = async (_url, init) => {
      auth = new Headers(init?.headers).get("authorization");
      return streamResponse([`event: status\nda`, `ta: 1\n\n`]);
    };
    const seen: string[] = [];
    await readSse("/x", { signal: new AbortController().signal, token: "tok", fetch: fetchImpl, onMessage: (m) => seen.push(m.data) });
    expect(auth as string | null).toBe("Bearer tok");
    expect(seen).toEqual(["1"]);
  });

  it("follows an environment until it is deleted", async () => {
    const fetchImpl: Fetch = async () =>
      streamResponse([`event: status\ndata: ${JSON.stringify(env("pausing"))}\n\n`, `event: status\ndata: ${JSON.stringify(env("deleted"))}\n\n`]);
    const states: string[] = [];
    await new Promise<void>((resolve) => {
      watchEnvironment("env-1", (e) => states.push(e.state), {
        signal: new AbortController().signal,
        fetch: fetchImpl,
        onState: (s) => s === "closed" && resolve(),
      });
    });
    expect(states).toEqual(["pausing", "deleted"]);
  });

  it("stops on not_found instead of reconnecting forever", async () => {
    let calls = 0;
    const fetchImpl: Fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: "not_found", message: "gone", retryable: false } }), { status: 404 });
    };
    await new Promise<void>((resolve) => {
      watchEnvironment("env-1", () => {}, { signal: new AbortController().signal, fetch: fetchImpl, onState: (s) => s === "closed" && resolve() });
    });
    expect(calls).toBe(1);
  });
});
