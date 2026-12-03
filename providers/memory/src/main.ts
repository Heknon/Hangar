import { runCli } from "@hangar/provider-kit";
import { memoryProvider } from "./index.ts";

/**
 * `hangar provider serve memory <verb>`: the in-memory test provider, its state in HANGAR_MEMORY_STATE. With
 * HANGAR_MEMORY_PRICING (`aws/us-east-1`) it prices environments from that cloud's bundled sheet.
 */
export async function main(argv: string[]): Promise<void> {
  const [cloud, region] = (process.env.HANGAR_MEMORY_PRICING ?? "").split("/");
  await runCli(memoryProvider({ stateFile: process.env.HANGAR_MEMORY_STATE ?? "/tmp/hangar-memory-provider.json", ...(cloud && region ? { pricing: { cloud, region } } : {}) }), argv);
}
