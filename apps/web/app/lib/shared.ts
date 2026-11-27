import type { HelloResponse } from "@hangar/protocol";
import { api } from "./api.ts";

/** POST /v1/hello once per page load: the runtimes the broker offers rarely change. */
let hello: Promise<HelloResponse> | undefined;
export function getHello(): Promise<HelloResponse> {
  hello ??= api.hello().catch((error: unknown) => {
    hello = undefined;
    throw error;
  });
  return hello;
}

export const KNOWN_AGENTS = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
] as const;
