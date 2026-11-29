#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { fullTree } from "./commands/full.ts";
import { processCtx, run } from "./main.ts";

process.exitCode = await run(fullTree, process.argv.slice(2), processCtx());
