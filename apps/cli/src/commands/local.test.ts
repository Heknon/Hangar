import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { ProviderClient } from "@hangar/provider-kit";
import { directBackend, localOwner } from "../backend.ts";
import { cli, tempDir } from "../test-helpers.ts";

const fixtures = join(import.meta.dirname, "..", "fixtures");
const memoryBin = join(import.meta.dirname, "..", "..", "..", "..", "providers", "memory", "src", "bin.ts");

describe("hangar resolve", () => {
  it("resolves defaults, template, repo and request layers and checks policy", async () => {
    const result = await cli(
      ["resolve", "--defaults", "defaults.jsonc", "--template-dir", "templates", "--template", "python", "-f", "repo.devcontainer.json", "--policy", "policy.yaml", "--user", "alice", "--repo", "https://git.internal/a.git", "--json"],
      { cwd: fixtures },
    );
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const { spec, specHash } = JSON.parse(result.out);
    expect(specHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(spec).toMatchObject({
      image: "registry.internal/python:3.12",
      remoteUser: "dev",
      workspaceFolder: "/workspaces/a",
      postCreateCommand: { "1-template": "pip install uv", "2-repo": "uv sync" },
      hostRequirements: { cpus: 8, memory: "32gb" },
      customizations: {
        hangar: {
          schemaVersion: 1,
          template: "python",
          network: "restricted",
          agents: ["claude-code", "opencode"],
          secrets: ["llm-key"],
          repo: { url: "https://git.internal/a.git" },
          lifecycle: { idleTimeout: "2h" },
        },
      },
    });

    const human = await cli(["resolve", "--template-dir", "templates"], { cwd: fixtures });
    expect(human.out).toMatch(/"image": "registry\.internal\/base:1"[\s\S]*\nspecHash: sha256:[0-9a-f]{64}\n$/);
    expect(human.out).toContain('"template": "default"');
    expect(human.err).toMatch(/permissive policy/);
  });

  it("reports locked fields and policy denials with their path", async () => {
    const locked = await cli(["resolve", "--template-dir", "templates", "--template", "python", "-f", "repo-open-network.json"], { cwd: fixtures });
    expect(locked.code).toBe(1);
    expect(locked.err).toBe("error locked_field: customizations.hangar.network is locked by template python and cannot be changed by the repo's config (at customizations.hangar.network)\n");

    const denied = await cli(["resolve", "--template-dir", "templates", "--template", "python", "-f", "repo.devcontainer.json", "--policy", "policy.yaml", "--user", "bob"], { cwd: fixtures });
    expect(denied.err).toBe("error policy_denied: user bob may not use secret llm-key (at customizations.hangar.secrets)\n");

    const dir = tempDir();
    writeFileSync(join(dir, "bad.json"), `{ "image": "docker.io/evil:1" }`);
    const image = await cli(["resolve", "-f", join(dir, "bad.json"), "--policy", join(fixtures, "policy.yaml")]);
    expect(image.err).toBe("error policy_denied: image docker.io/evil:1 is not allowed by policy (at image)\n");

    writeFileSync(join(dir, "typo.json"), `{ "image": "x", "customizations": { "hangar": { "agentz": [] } } }`);
    expect((await cli(["resolve", "-f", join(dir, "typo.json")])).err).toBe(
      `error invalid_spec: ${join(dir, "typo.json")}: unknown key customizations.hangar.agentz (at customizations.hangar.agentz)\n`,
    );
    expect((await cli(["resolve", "--template-dir", "templates", "--template", "nope"], { cwd: fixtures })).err).toMatch(/^error not_found: template nope not found/);
  });
});

describe("direct mode against the memory provider", () => {
  const setup = () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json"), HANGAR_PROVIDER: `${process.execPath} ${memoryBin}` };
    return env;
  };

  it("creates, waits, lists, connects, stops, starts and deletes", async () => {
    const env = setup();
    const dir = tempDir();
    writeFileSync(join(dir, "devcontainer.json"), `{ "image": "alpine:3.20", /* jsonc */ }`);
    const created = await cli(["create", "-f", join(dir, "devcontainer.json"), "--runtime", "t3-server", "--label", "team=core", "--wait", "--json"], { env });
    expect(created.err).toMatch(/ ready\n$/);
    expect(created.code).toBe(0);
    const env1 = JSON.parse(created.out);
    expect(env1).toMatchObject({ state: "ready", owner: localOwner({}), labels: { team: "core" }, runtimes: [{ name: "t3-server" }], provider: "direct" });

    const list = await cli(["list"], { env });
    expect(list.out).toMatch(new RegExp(`^NAME\\s+ENV\\s+STATE\\s+OWNER\\s+PROVIDER\\s+TEMPLATE\\s+AGE\\n${env1.envId}\\s+${env1.envId}\\s+ready\\s+${localOwner({})}\\s+direct\\s+-`));
    expect((await cli(["status", env1.envId], { env })).out).toMatch(/state\s+ready/);

    const connect = await cli(["connect", env1.envId, "--json"], { env });
    expect(JSON.parse(connect.out).endpoints).toEqual([
      { runtime: "control", kind: "ws", url: `ws://memory.invalid/${env1.envId}/control` },
      { runtime: "t3-server", kind: "ws", url: `ws://memory.invalid/${env1.envId}/t3-server` },
    ]);

    expect((await cli(["stop", env1.envId, "--wait"], { env })).out).toBe(`${env1.envId}  paused\n`);
    expect((await cli(["start", env1.envId, "--wait"], { env })).out).toBe(`${env1.envId}  ready\n`);
    expect((await cli(["delete", env1.envId], { env })).out).toBe(`${env1.envId}  deleted\n`);
    expect((await cli(["status", env1.envId], { env })).err).toBe(`error not_found: environment ${env1.envId} not found\n`);
    expect(JSON.parse((await cli(["list", "--all", "--json"], { env })).out)).toEqual([]);
  });

  it("tells the environment its envId is its name when it starts", async () => {
    const calls: { verb: string; request: unknown }[] = [];
    const client = { description: "fake", call: async (verb: string, request: unknown) => (calls.push({ verb, request }), { state: "bootstrapping" }) } as unknown as ProviderClient;
    await directBackend({ command: [], env: {}, client }).start("env-abc");
    expect(calls).toEqual([{ verb: "resume", request: { envId: "env-abc", context: { name: "env-abc" } } }]);
  });

  it("accepts --provider as a global option and refuses broker-only commands", async () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json") };
    const created = await cli(["--provider", `${process.execPath} ${memoryBin}`, "create", "--image", "alpine:3.20"], { env });
    expect(created.code).toBe(0);
    expect(created.out).toMatch(/^name\s+env-\w+\nenvId\s+env-\w+\nstate\s+\w+/);
    expect(readFileSync(env.HANGAR_MEMORY_STATE, "utf8")).toContain(`"owner":"${localOwner({})}"`);
    const hello = await cli(["--provider", "x", "hello"], { env });
    expect(hello.err).toMatch(/^error usage: hello needs a broker/);
    const noImage = await cli(["--provider", "x", "create"], { env });
    expect(noImage.err).toMatch(/^error usage: direct mode needs -f devcontainer.json or --image/);
    const template = await cli(["--provider", "x", "create", "--image", "a", "--template", "t"], { env });
    expect(template.err).toMatch(/--template needs a broker/);
    const missing = await cli(["--provider", "/nonexistent/provider", "list"], { env });
    expect(missing.err).toMatch(/^error backend_unavailable: could not run provider \/nonexistent\/provider/);
  });
});

describe("hangar provider conformance", () => {
  it("passes the memory provider and prints a table", async () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json") };
    const result = await cli(["provider", "conformance", "--runtime", "echo", "--timeout", "30", "--", process.execPath, memoryBin], { env });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^RESULT\s+STEP\s+MS\s+ERROR\npass\s+capabilities speaks hangar\/1/);
    expect(result.out).toMatch(/\n16\/16 passed\n$/);
    expect(result.err).toMatch(/ok {3}environment becomes ready/);
  });

  it("exits 1 when a step fails", async () => {
    const dir = tempDir();
    const wrapper = join(dir, "broken.mjs");
    // a provider whose status never reports the right owner
    writeFileSync(
      wrapper,
      `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
const result = spawnSync(process.execPath, [${JSON.stringify(memoryBin)}, process.argv[2]], { input, env: process.env, encoding: "utf8" });
let out = result.stdout;
if (process.argv[2] === "status") out = out.replace('"owner":"conformance"', '"owner":"someone-else"');
process.stdout.write(out);
`,
    );
    const env = { HANGAR_MEMORY_STATE: join(dir, "state.json") };
    const result = await cli(["provider", "conformance", "--json", "--", process.execPath, wrapper], { env });
    expect(result.code).toBe(1);
    const report = JSON.parse(result.out);
    expect(report.ok).toBe(false);
    expect(report.results.find((r: { name: string }) => r.name === "status reports specHash and owner")).toMatchObject({ ok: false, error: "owner someone-else" });
    expect((await cli(["provider", "conformance"])).err).toMatch(/missing provider command after --/);
  });
});
