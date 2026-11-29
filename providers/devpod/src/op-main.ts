#!/usr/bin/env bun
import "@hangar/core/require-bun";
import { runOp } from "./op.ts";

/** The devpod worker from source, for a provider made with devpodProvider() and no `worker` command. */
await runOp();
