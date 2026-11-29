#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { nodeCtx, run } from "./main.ts";

process.exitCode = await run(process.argv.slice(2), nodeCtx());
