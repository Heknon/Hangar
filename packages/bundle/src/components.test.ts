import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { ComponentName } from "@hangar/protocol";
import { neededComponents } from "@hangar/core";
import { profileScript } from "./bootstrap.ts";
import { componentDirs, componentPath, componentStatus, componentsText, parseDetected, selectComponents, type BundleComponent } from "./components.ts";
import { bundlePaths } from "./paths.ts";

const RANGES: Record<ComponentName, string> = { node: ">=22.18", t3: "=0.1.13-dev.abc", "claude-code": "*", codex: "*", opencode: "*", python: ">=3.10", uv: "*", "code-server": "*" };
const ENTRIES: Record<ComponentName, [string, string?]> = { node: ["bin/node", "bin"], t3: ["t3"], "claude-code": ["bin/claude", "bin"], codex: ["bin/codex", "bin"], opencode: ["bin/opencode", "bin"], python: ["bin/python3", "bin"], uv: ["bin/uv", "bin"], "code-server": ["bin/code-server"] };

/** A bundle home with the given components present on disk. */
function bundle(present: readonly ComponentName[]) {
  const home = mkdtempSync(join(tmpdir(), "hangar-components-"));
  const components = (Object.keys(RANGES) as ComponentName[]).map((name): BundleComponent => {
    const [entry, bin] = ENTRIES[name];
    if (present.includes(name)) {
      mkdirSync(join(home, "components", name, entry, ".."), { recursive: true });
      writeFileSync(join(home, "components", name, entry), "");
    }
    return { name, version: "9.9.9", digest: "sha256:x", size: 1, entry, ...(bin ? { bin } : {}), provides: [entry.split("/").at(-1)!], detect: { command: name, range: RANGES[name] } };
  });
  return { home, components };
}

const ALL = Object.keys(RANGES) as ComponentName[];
const image = parseDetected(
  ["node 20.11.1 /usr/bin/node", "t3 - -", "claude-code 2.1.0 /usr/local/bin/claude", "codex - -", "opencode - -", "python 3.12.3 /usr/local/bin/python3", "uv - -", ""].join("\n"),
);

describe("component selection", () => {
  it("takes the image's when compatible, the bundle's otherwise, and says when an incompatible image copy shadows it", () => {
    const { home, components } = bundle(ALL);
    const choices = selectComponents({ home, needed: ALL, bundle: components, image });
    expect(choices.map(componentStatus)).toEqual([
      { name: "node", source: "bundle", version: "9.9.9", path: `${home}/components/node/bin/node`, note: "the image's 20.11.1 at /usr/bin/node is earlier on PATH (>=22.18 is expected)" },
      { name: "t3", source: "bundle", version: "9.9.9", path: `${home}/components/t3/t3` },
      { name: "claude-code", source: "image", version: "2.1.0", path: "/usr/local/bin/claude" },
      { name: "codex", source: "bundle", version: "9.9.9", path: `${home}/components/codex/bin/codex` },
      { name: "opencode", source: "bundle", version: "9.9.9", path: `${home}/components/opencode/bin/opencode` },
      { name: "python", source: "image", version: "3.12.3", path: "/usr/local/bin/python3" },
      { name: "uv", source: "bundle", version: "9.9.9", path: `${home}/components/uv/bin/uv` },
      { name: "code-server", source: "bundle", version: "9.9.9", path: `${home}/components/code-server/bin/code-server` },
    ]);
    // The image's dirs first, then the bundle bins it lacks; t3 and code-server are runtimes and stay off PATH.
    expect(componentPath("/usr/local/bin:/usr/bin:/bin", home, componentDirs(choices, [`${home}/tools/bin`]))).toBe(
      ["/usr/local/bin", "/usr/bin", "/bin", ...["node", "codex", "opencode", "uv"].map((name) => `${home}/components/${name}/bin`), `${home}/tools/bin`].join(":"),
    );
  });

  it("uses what Kubernetes left out of the bundle from the image, and reports missing what neither has", () => {
    const { home, components } = bundle(["node", "uv"]);
    const choices = selectComponents({ home, needed: ["node", "codex", "python", "uv"], bundle: components, image: parseDetected("node 22.20.0 /usr/bin/node\npython 3.12.3 /usr/bin/python3\n") });
    expect(choices.map(({ name, source }) => `${name}:${source}`)).toEqual(["node:image", "codex:missing", "python:image", "uv:bundle"]);
    expect(choices[1]!.note).toBe("neither the image nor the bundle has codex");
  });

  it("follows customizations.hangar.tools: bundle goes ahead of the image on PATH, image wins at any version", () => {
    const { home, components } = bundle(ALL);
    const choices = selectComponents({ home, needed: ["node", "python", "uv"], bundle: components, image, tools: { node: "image", python: "bundle" } });
    expect(choices.map(componentStatus)).toMatchObject([
      { name: "node", source: "image", path: "/usr/bin/node", note: "forced by customizations.hangar.tools; >=22.18 is expected" },
      { name: "python", source: "bundle", note: "forced by customizations.hangar.tools" },
      { name: "uv", source: "bundle" },
    ]);
    expect(componentPath("/usr/bin", home, componentDirs(choices))).toBe(`${home}/components/python/bin:/usr/bin:${home}/components/uv/bin`);
  });

  it("checks t3 against the runtime request's version when there is one", () => {
    const { home, components } = bundle(ALL);
    const t3 = parseDetected("t3 0.1.12 /usr/local/bin/t3\n");
    expect(selectComponents({ home, needed: ["t3"], bundle: components, image: t3 })[0]!.source).toBe("bundle");
    expect(selectComponents({ home, needed: ["t3"], bundle: components, image: t3, ranges: { t3: ">=0.1" } })[0]).toMatchObject({ source: "image", path: "/usr/local/bin/t3" });
  });

  it("drops bundle dirs an earlier start left on PATH", () => {
    expect(componentPath("/opt/hangar/components/node/bin:/usr/bin:/opt/hangar/tools/bin", "/opt/hangar", { head: [], tail: ["/opt/hangar/components/uv/bin"] })).toBe("/usr/bin:/opt/hangar/components/uv/bin");
  });

  it("needs python and uv always, and a runtime's components only when it is requested (node with the agents)", () => {
    expect(neededComponents({}, ["echo"])).toEqual(["python", "uv"]);
    expect(neededComponents({}, ["sshd"])).toEqual(["python", "uv"]);
    expect(neededComponents({}, ["agents"])).toEqual(["node", "claude-code", "codex", "opencode", "python", "uv"]);
    expect(neededComponents({ agents: ["codex"] }, ["t3-server"])).toEqual(["node", "t3", "codex", "python", "uv"]);
    expect(neededComponents({ agents: [] }, ["t3-server"])).toEqual(["t3", "python", "uv"]);
  });

  it("writes components.txt for the sh side and a login profile with the same PATH order", () => {
    const { components } = bundle([]);
    expect(componentsText(components.slice(0, 2))).toBe("node >=22.18\nt3 =0.1.13-dev.abc\n");
    const profile = profileScript(bundlePaths({ HANGAR_HOME: "/opt/hangar" }), { head: ["/opt/hangar/components/python/bin"], tail: ["/opt/hangar/components/uv/bin"], forge: false });
    expect(profile).toContain(`PATH='/opt/hangar/components/python/bin:'"$PATH"':/opt/hangar/components/uv/bin'`);
    expect(profileScript(bundlePaths({ HANGAR_HOME: "/opt/hangar" }), { head: [], tail: [], forge: false })).not.toContain("PATH");
  });
});
