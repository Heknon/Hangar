#!/usr/bin/env node
import { nodeCtx, run } from "./main.ts";

process.exitCode = await run(process.argv.slice(2), nodeCtx());
