import { describe, expect, it } from "bun:test";
import { Verbs, type Spec } from "@hangar/protocol";
import { neededComponents } from "./components.ts";
import { unmetFields } from "./contract.ts";
import { resolveSpec } from "./resolve.ts";
import { chosenRuntimes } from "./runtimes.ts";

const capabilities = (root?: boolean) =>
  Verbs.capabilities.response.parse({
    provider: { name: "box", version: "1" },
    protocols: ["hangar/1"],
    supportedFields: ["image", "customizations"],
    connectKinds: ["ws"],
    ...(root === undefined ? {} : { root }),
  });
const spec = (runtimes?: string[]): Spec => ({ image: "x", customizations: { hangar: { ...(runtimes ? { runtimes } : {}) } } });
const names = (runtimes: { name: string }[]) => runtimes.map((r) => r.name);

describe("choosing runtimes", () => {
  it("runs agents with control when nothing names runtimes, control alone for an empty list, and control first always", () => {
    expect(names(chosenRuntimes(undefined))).toEqual(["control", "agents"]);
    expect(names(chosenRuntimes([]))).toEqual(["control"]);
    expect(names(chosenRuntimes(["control"]))).toEqual(["control"]);
    expect(chosenRuntimes(["t3-server@>=0.1", "code-server", "t3-server@>=0.2"])).toEqual([{ name: "control" }, { name: "t3-server", version: ">=0.2" }, { name: "code-server" }]);
  });

  it("unions the template's and the repo's runtimes, and lets the request replace them", () => {
    const template = { name: "web", spec: { image: "x", customizations: { hangar: { runtimes: ["t3-server"] } } } };
    const repo: Spec = { customizations: { hangar: { runtimes: ["code-server"] } } };
    const merged = resolveSpec({ defaults: {}, template, repo });
    expect(merged.spec.customizations.hangar.runtimes).toEqual(["t3-server", "code-server"]);
    const picked = resolveSpec({ defaults: {}, template, repo, request: { customizations: { hangar: { runtimes: ["control"] } } } });
    expect(picked.spec.customizations.hangar.runtimes).toEqual(["control"]);
    expect(names(chosenRuntimes(picked.spec.customizations.hangar.runtimes))).toEqual(["control"]);
    // Nothing names any: the default set.
    expect(resolveSpec({ defaults: {}, template: { name: "bare", spec: { image: "x" } } }).spec.customizations.hangar.runtimes).toBeUndefined();
  });

  it("refuses a pick that changes runtimes a template locks", () => {
    const template = { name: "locked", spec: { image: "x", customizations: { hangar: { runtimes: ["agents"], locked: ["runtimes"] } } } };
    expect(() => resolveSpec({ defaults: {}, template, request: { customizations: { hangar: { runtimes: ["code-server"] } } } })).toThrow(/runtimes is locked by template locked/);
  });

  it("finds a root-only runtime unmet only where the entrypoint is not root", () => {
    const options = { rootRuntimes: ["sshd"] };
    expect(unmetFields(spec(["sshd"]), capabilities(false), "cluster", options)).toEqual([
      { field: "customizations.hangar.runtimes", reason: "the sshd runtime needs root, and the cluster provider runs environments as a non-root user" },
    ]);
    expect(unmetFields(spec(["sshd"]), capabilities(true), "box", options)).toEqual([]);
    // Absent means root.
    expect(unmetFields(spec(["sshd"]), capabilities(), "box", options)).toEqual([]);
    expect(unmetFields(spec(), capabilities(false), "cluster", options)).toEqual([]);
  });

  it("ships code-server only for its runtime, and node only with agents", () => {
    expect(neededComponents({}, ["control"])).toEqual(["python", "uv"]);
    expect(neededComponents({}, ["control", "code-server"])).toEqual(["python", "uv", "code-server"]);
    expect(neededComponents({ agents: ["codex"] }, ["control", "agents"])).toEqual(["node", "codex", "python", "uv"]);
  });
});
