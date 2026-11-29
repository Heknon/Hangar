import { createInterface } from "node:readline";
import { Ecosystem } from "@hangar/protocol";
import { z } from "zod";

/** The MCP tools hangar package serves; `call` gets validated arguments and returns JSON-able results. */
export const TOOLS = {
  find_package: {
    description:
      "Find a package in Artifactory: the default repository first, then every repository of that package type. Returns where it is, its versions and the exact install command for that repository. Call this before concluding a package or version does not exist.",
    input: z.object({ ecosystem: Ecosystem, name: z.string().min(1), version: z.string().optional() }),
  },
  search_packages: {
    description: "Search package names matching a query across every Artifactory repository of an ecosystem.",
    input: z.object({ ecosystem: Ecosystem, query: z.string().min(1) }),
  },
  docker_tags: {
    description: "List a container image's tags in every Artifactory docker repository that has it.",
    input: z.object({ image: z.string().min(1) }),
  },
  list_repositories: {
    description: "List Artifactory repositories, optionally of one ecosystem, marking each ecosystem's default.",
    input: z.object({ ecosystem: Ecosystem.optional() }),
  },
  configure: {
    description: "Write or repair a package manager's config for Artifactory (same as `hangar package setup`). Use when a tool can't reach an index or was installed after the environment started.",
    input: z.object({ ecosystem: z.union([Ecosystem, z.literal("all")]) }),
  },
  doctor: {
    description: "Show each ecosystem's configuration state and how to fix it.",
    input: z.object({}),
  },
} as const;
export type ToolName = keyof typeof TOOLS;

type Message = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };

/** Minimal MCP over stdio (JSON-RPC 2.0, one message per line): initialize, tools/list, tools/call, ping. */
export function handleMessage(message: Message, call: (name: ToolName, args: unknown) => Promise<unknown>, version: string): Promise<object | undefined> | object | undefined {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id ?? null, result });
  const error = (code: number, text: string) => ({ jsonrpc: "2.0", id: message.id ?? null, error: { code, message: text } });
  if (message.id === undefined) return undefined;
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "artifactory", version },
        instructions: "Artifactory is the only package source here. Use find_package before concluding a package doesn't exist.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(tool.input, { io: "input" }) })),
      });
    case "tools/call": {
      const name = message.params?.name;
      if (typeof name !== "string" || !(name in TOOLS)) return error(-32602, `unknown tool ${String(name)}`);
      const parsed = TOOLS[name as ToolName].input.safeParse(message.params?.arguments ?? {});
      if (!parsed.success) return reply({ isError: true, content: [{ type: "text", text: `invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` }] });
      return call(name as ToolName, parsed.data).then(
        (result) => reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result }),
        (cause: unknown) => reply({ isError: true, content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }] }),
      );
    }
    default:
      return error(-32601, `method ${message.method} not found`);
  }
}

export function serveMcp(call: (name: ToolName, args: unknown) => Promise<unknown>, version: string, input = process.stdin, output = process.stdout): Promise<void> {
  const lines = createInterface({ input });
  const pending = new Set<Promise<void>>();
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      return;
    }
    const task = Promise.resolve(handleMessage(message, call, version)).then((response) => {
      if (response) output.write(`${JSON.stringify(response)}\n`);
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  return new Promise((resolve) => lines.on("close", () => void Promise.all(pending).then(() => resolve())));
}
