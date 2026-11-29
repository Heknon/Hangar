import { runCli } from "@hangar/provider-kit";
import { memoryProvider } from "./index.ts";

/** `hangar provider serve memory <verb>`: the in-memory test provider, its state in HANGAR_MEMORY_STATE. */
export async function main(argv: string[]): Promise<void> {
  await runCli(memoryProvider({ stateFile: process.env.HANGAR_MEMORY_STATE ?? "/tmp/hangar-memory-provider.json" }), argv);
}
