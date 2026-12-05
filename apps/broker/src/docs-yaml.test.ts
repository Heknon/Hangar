import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import { parse } from "yaml";
import { Policy } from "@islet/protocol";
import { AgentFileConfig } from "./agent/config.ts";
import { BrokerConfig } from "./config.ts";

/**
 * Every YAML block in the published docs (docs/, without docs/design) says which file it is: a first line
 * `# broker.yaml`, `# policy.yaml` or another path, or a `kind:` of its own. The broker.yaml and policy.yaml blocks
 * must parse with the schemas the broker loads them with, so a snippet a reader copies works.
 */

const DOCS = resolve(import.meta.dirname, "../../../docs");
/** What a broker.yaml needs that a snippet about one section leaves out. */
const BROKER_BASE = {
  instanceName: "docs",
  publicUrl: "https://islet.example.com",
  gatewayUrl: "wss://gw.islet.example.com",
  dataDir: "/var/lib/islet",
  auth: { tokens: { "docs-token-0123456789abcdef": { user: "alice" } } },
  providers: { docker: { cli: ["islet", "provider", "serve", "docker"] } },
  gatewaySecret: "a-long-random-string-shared-with-the-gateway",
};
const POLICY_BASE = { apiVersion: "islet/1", kind: "Policy" };

const pages = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? (entry.name === "design" ? [] : pages(join(dir, entry.name))) : entry.name.endsWith(".md") ? [join(dir, entry.name)] : [],
  );

type Block = { where: string; file: string | undefined; text: string };

function yamlBlocks(): Block[] {
  return pages(DOCS).flatMap((page) => {
    const source = readFileSync(page, "utf8");
    return [...source.matchAll(/^```ya?ml\n([\s\S]*?)^```/gm)].map((match) => {
      const text = match[1]!;
      const line = source.slice(0, match.index).split("\n").length;
      const file = /^# (\S+)\n/.exec(text)?.[1] ?? (/^kind: /m.test(text) ? "(kind)" : undefined);
      return { where: `${relative(DOCS, page)}:${line}`, file, text };
    });
  });
}

const issues = (result: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }) =>
  result.success ? [] : result.error!.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);

describe("YAML in the docs", () => {
  const blocks = yamlBlocks();

  it("says which file each block is", () => {
    expect(blocks.filter((block) => !block.file).map((block) => block.where)).toEqual([]);
  });

  it("parses every broker.yaml block with BrokerConfig", () => {
    const broker = blocks.filter((block) => block.file === "broker.yaml");
    expect(broker.length).toBeGreaterThan(15);
    const failures = broker.flatMap((block) => issues(BrokerConfig.safeParse({ ...BROKER_BASE, ...parse(block.text) })).map((issue) => `${block.where} ${issue}`));
    expect(failures).toEqual([]);
  });

  it("parses every policy.yaml block with Policy", () => {
    const policy = blocks.filter((block) => block.file === "policy.yaml");
    expect(policy.length).toBeGreaterThan(0);
    const failures = policy.flatMap((block) => issues(Policy.safeParse({ ...POLICY_BASE, ...parse(block.text) })).map((issue) => `${block.where} ${issue}`));
    expect(failures).toEqual([]);
  });

  it("parses every agent.yaml block with AgentFileConfig", () => {
    const agent = blocks.filter((block) => block.file === "agent.yaml");
    expect(agent.length).toBeGreaterThan(2);
    const failures = agent.flatMap((block) => issues(AgentFileConfig.safeParse(parse(block.text))).map((issue) => `${block.where} ${issue}`));
    expect(failures).toEqual([]);
  });

  it("catches a fixed-rates block in the old shape", () => {
    const old = { ...BROKER_BASE, ...parse("cost:\n  exchangeRates:\n    fixed:\n      asOf: \"2026-11-28\"\n      perUsd: { EUR: 0.94 }\n") };
    expect(BrokerConfig.safeParse(old).success).toBe(false);
  });
});
