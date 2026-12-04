import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { describe, expect, it } from "bun:test";
import { unusedPort } from "./test-ports.ts";

describe("unusedPort", () => {
  it("hands out distinct ports below the ephemeral range that can be bound", async () => {
    let low = 32768;
    try {
      low = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]);
    } catch {}
    const ports = await Promise.all(Array.from({ length: 20 }, () => unusedPort()));
    expect(new Set(ports).size).toBe(ports.length);
    for (const port of ports) expect(port).toBeGreaterThanOrEqual(20000);
    if (process.platform === "linux") for (const port of ports) expect(port).toBeLessThan(low);
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(ports[0], "127.0.0.1", resolve));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("is never what listen(0) hands out", async () => {
    const taken = await Promise.all(
      Array.from({ length: 20 }, () => new Promise<number>((resolve) => {
        const probe = createServer().listen(0, "127.0.0.1", () => {
          const { port } = probe.address() as { port: number };
          probe.close(() => resolve(port));
        });
      })),
    );
    const ours = await Promise.all(Array.from({ length: 20 }, () => unusedPort()));
    expect(ours.filter((port) => taken.includes(port))).toEqual([]);
  });
});
