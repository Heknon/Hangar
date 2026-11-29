#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { runCli } from "@hangar/provider-kit";
import { memoryProvider } from "./index.ts";

await runCli(memoryProvider({ stateFile: process.env.HANGAR_MEMORY_STATE ?? "/tmp/hangar-memory-provider.json" }));
