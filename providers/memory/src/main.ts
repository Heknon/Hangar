import { runCli } from "@islet/provider-kit";
import type { DiskMethod } from "@islet/protocol";
import { memoryProvider } from "./index.ts";

/**
 * `islet provider serve memory <verb>`: the in-memory test provider, its state in ISLET_MEMORY_STATE. With
 * ISLET_MEMORY_PRICING (`aws/us-east-1`) it prices environments from that cloud's bundled sheet. ISLET_MEMORY_DISK
 * (`volume-clone,snapshots`) gives it pretend disks: those fork methods, and disk snapshots. ISLET_MEMORY_SLOW
 * (`create:3000,delete:500`) makes those verbs take that many milliseconds, for tests that need a call in flight.
 */
export async function main(argv: string[]): Promise<void> {
  const [cloud, region] = (process.env.ISLET_MEMORY_PRICING ?? "").split("/");
  const disk = (process.env.ISLET_MEMORY_DISK ?? "").split(",").filter(Boolean);
  const slow = new Map((process.env.ISLET_MEMORY_SLOW ?? "").split(",").filter(Boolean).map((pair) => [pair.split(":")[0], Number(pair.split(":")[1])] as const));
  const delay = argv[0] ? slow.get(argv[0]) : undefined;
  if (delay) await Bun.sleep(delay);
  await runCli(
    memoryProvider({
      stateFile: process.env.ISLET_MEMORY_STATE ?? "/tmp/islet-memory-provider.json",
      ...(cloud && region ? { pricing: { cloud, region } } : {}),
      ...(disk.length ? { disk: { methods: disk.filter((each) => each !== "snapshots") as DiskMethod[], snapshots: disk.includes("snapshots") } } : {}),
    }),
    argv,
  );
}
