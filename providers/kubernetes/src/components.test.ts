import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSpec } from "@hangar/core";
import type { ResolvedSpec } from "@hangar/protocol";
import { parseConfig } from "./config.ts";
import { sandbox, shapeHash } from "./manifests.ts";

const config = parseConfig({ namespace: "hangar-envs", bundleImage: "registry.internal/hangar-bundle:0.1.0" });
const id = { envId: "env-abc", owner: "alice", requestId: "req-1", specHash: "sha256:x", labels: {}, runtimes: [{ name: "t3-server" }] };
// create puts the requested runtimes in the spec; these pods run T3 Code unless a test says otherwise.
const spec = (hangar: Record<string, unknown> = {}): ResolvedSpec =>
  resolveSpec({ defaults: { image: "registry.internal/app:1", customizations: { hangar: { runtimes: ["t3-server"], ...hangar } } } }).spec;

interface Container {
  name: string;
  command: string[];
  securityContext: unknown;
}
const pod = (s: ResolvedSpec, c = config) => (sandbox(id, s, c).spec as { podTemplate: { spec: { initContainers: Container[]; containers: Container[] } } }).podTemplate.spec;

const VERSIONS = { node: "v22.20.0", t3: "t3 v0.1.13", claude: "2.1.332 (Claude Code)", codex: "codex-cli 0.172.0", opencode: "1.19.6", python3: "Python 3.12.3", uv: "uv 0.13.10 (abc 2026-11-20)" };
const BUNDLE_RANGES = "node >=22.18\nt3 =0.1.13-dev.e68da83c\nclaude-code *\ncodex *\nopencode *\npython >=3.10\nuv *\n";

/** A pod's init containers, run with sh on this host: the image is a PATH of fake commands, the bundle a tree of empty components. */
function runInit(s: ResolvedSpec, image: Record<string, string>, options: { loginPath?: Record<string, string>; c?: typeof config } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hangar-k8s-components-"));
  const commands = (path: string, entries: Record<string, string>) => {
    mkdirSync(path, { recursive: true });
    for (const [name, output] of Object.entries(entries)) writeFileSync(join(path, name), `#!/bin/sh\necho "${output}"\n`, { mode: 0o755 });
  };
  // Only the utilities the script uses, so the host's own node or python cannot leak in.
  const utils = join(dir, "utils");
  mkdirSync(utils);
  for (const tool of ["cp", "mv", "mkdir", "cat"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(utils, tool));
  // An image's login shell: what it adds to PATH is LOGIN_PATH.
  writeFileSync(join(utils, "sh"), `#!/bin/sh\nif [ "$1" = -lc ]; then shift; PATH="$PATH\${LOGIN_PATH:+:$LOGIN_PATH}"; export PATH; exec /bin/sh -c "$@"; fi\nexec /bin/sh "$@"\n`);
  chmodSync(join(utils, "sh"), 0o755);
  commands(join(dir, "image"), image);
  commands(join(dir, "login"), options.loginPath ?? {});

  const bundle = join(dir, "bundle");
  for (const name of ["node", "t3", "claude-code", "codex", "opencode", "python", "uv"]) mkdirSync(join(bundle, "components", name), { recursive: true });
  mkdirSync(join(bundle, "bin"));
  writeFileSync(join(bundle, "bin", "hangar-init"), "");
  mkdirSync(join(bundle, "runtimes", "t3-server"), { recursive: true });
  writeFileSync(join(bundle, "components.txt"), BUNDLE_RANGES);
  const dst = join(dir, "mnt");
  mkdirSync(dst);

  const env = { PATH: `${join(dir, "image")}:${utils}`, LOGIN_PATH: join(dir, "login"), HOME: dir };
  const local = (arg: string) => arg.replace(/^\/mnt\/hangar/, dst).replace(/^\/opt\/hangar$/, bundle);
  const [probe, copy] = pod(s, options.c).initContainers;
  for (const container of [probe!, copy!]) {
    const [shell, ...args] = container.command.map(local);
    execFileSync(shell!, args, { env, encoding: "utf8" });
  }
  return {
    copied: readdirSync(join(dst, "components")).sort(),
    core: readdirSync(dst).filter((name) => !name.startsWith(".")).sort(),
    image: readFileSync(join(dst, ".image"), "utf8"),
  };
}

const ALL = ["claude-code", "codex", "node", "opencode", "python", "t3", "uv"];

describe("what the Kubernetes init containers copy", () => {
  it("copies only the core when the image has every component at a compatible version", () => {
    const result = runInit(spec(), VERSIONS);
    expect(result.copied).toEqual([]);
    expect(result.core).toEqual(["bin", "components", "components.txt", "runtimes"]);
    expect(result.image).toMatch(/^node 22\.20\.0 \/.*\/image\/node$/m);
    expect(result.image).toMatch(/^t3 0\.1\.13 /m);
  });

  it("ships no runtime's components unless that runtime is requested", () => {
    const copied = (runtimes: string[]) => pod(spec({ runtimes })).initContainers.find((c) => c.name === "hangar-bundle")!.command.slice(7);
    expect(copied(["sshd"])).toEqual(["node", "python", "uv"]);
    expect(copied(["agents"])).toEqual(["node", "claude-code", "codex", "opencode", "python", "uv"]);
    expect(copied(["t3-server"])).toEqual(["node", "t3", "claude-code", "codex", "opencode", "python", "uv"]);
    expect(shapeHash(spec({ runtimes: ["sshd"] }), config)).not.toBe(shapeHash(spec(), config));
  });

  it("copies every component when the image has none", () => {
    expect(runInit(spec(), {}).copied).toEqual(ALL);
  });

  it("copies what is missing or too old, and counts what the image's login shell adds to PATH", () => {
    const { node: _, python3: __, claude: ___, ...rest } = VERSIONS;
    const result = runInit(spec(), { ...rest, node: "v20.11.1", python3: "Python 3.9.2" }, { loginPath: { claude: VERSIONS.claude } });
    expect(result.copied).toEqual(["node", "python"]);
    expect(result.image).toMatch(/^claude-code 2\.1\.332 \/.*\/login\/claude$/m);
  });

  it("copies t3 unless the image's matches the bundle's version", () => {
    expect(runInit(spec(), { ...VERSIONS, t3: "t3 v0.1.12" }).copied).toEqual(["t3"]);
  });

  it("copies only the agents the spec names, and follows customizations.hangar.tools", () => {
    const s = spec({ agents: ["codex"], tools: { python: "bundle", node: "image" } });
    const [probe, copy] = pod(s).initContainers;
    expect(probe!.command.slice(4)).toEqual(["detect", "/mnt/hangar/.image", "node=node", "t3=t3", "codex=codex", "python=python3", "uv=uv"]);
    expect(copy!.command.slice(4)).toEqual(["copy", "/opt/hangar", "/mnt/hangar", "node=image", "t3", "codex", "python=bundle", "uv"]);
    // python is forced from the bundle although the image's fits; node from the image although it is too old.
    expect(runInit(s, { ...VERSIONS, node: "v20.11.1" }).copied).toEqual(["python"]);
    expect(runInit(s, {}).copied).toEqual(["codex", "python", "t3", "uv"]);
  });

  it("copies everything from a bundle without components.txt, and keeps an overridden copy command", () => {
    const custom = parseConfig({ ...config, bundleCopyCommand: ["/bin/sh", "-c", "cp -R /opt/hangar/. /mnt/hangar/"] });
    expect(pod(spec(), custom).initContainers[1]!.command).toEqual(["/bin/sh", "-c", "cp -R /opt/hangar/. /mnt/hangar/"]);
    expect(shapeHash(spec(), custom)).not.toBe(shapeHash(spec(), config));
  });

  it("probes as the main container's user, and rolls a new pod shape when the component choice changes", () => {
    for (const c of [config, parseConfig({ ...config, restricted: true, runAsUser: 1000 })]) {
      const { initContainers, containers } = pod(spec(), c);
      expect(initContainers[0]!.securityContext).toEqual(containers[0]!.securityContext);
    }
    expect(shapeHash(spec({ agents: ["codex"] }), config)).not.toBe(shapeHash(spec(), config));
    expect(shapeHash(spec({ tools: { node: "bundle" } }), config)).not.toBe(shapeHash(spec(), config));
  });
});

describe("hangar-init's Node", () => {
  it("is the bundle's when it was copied, else the image's when compatible", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-k8s-node-"));
    const script = join(import.meta.dirname, "..", "..", "..", "packages", "core", "src", "components.sh");
    const node = (version: string, bundled: boolean) => {
      const home = join(dir, `${version}-${bundled}`, "hangar");
      const image = join(dir, `${version}-${bundled}`, "image");
      mkdirSync(image, { recursive: true });
      writeFileSync(join(image, "node"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "components.txt"), BUNDLE_RANGES);
      if (bundled) {
        mkdirSync(join(home, "components", "node", "bin"), { recursive: true });
        writeFileSync(join(home, "components", "node", "bin", "node"), "", { mode: 0o755 });
      }
      try {
        return execFileSync("/bin/sh", [script, "node"], { env: { HANGAR_HOME: home, PATH: `${image}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" }).trim().replace(home, "<home>").replace(image, "<image>");
      } catch {
        return "none";
      }
    };
    expect(node("v22.20.0", true)).toBe("<home>/components/node/bin/node");
    expect(node("v22.20.0", false)).toBe("<image>/node");
    expect(node("v22.17.0", false)).toBe("none");
  });
});
