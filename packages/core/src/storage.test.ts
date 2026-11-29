import { describe, expect, it } from "bun:test";
import type { ResolvedSpec } from "@hangar/protocol";
import { checkPolicy, parsePolicyText } from "./policy.ts";
import { resolveSpec } from "./resolve.ts";

const policy = parsePolicyText(`
apiVersion: hangar/1
kind: Policy
images: { allow: ["**"] }
networkProfiles: { restricted: { default: true } }
storage:
  scratch: { size: 50gb, class: fast }
  team-cache: { scope: template, size: 200gb, access: shared, class: cephfs }
  user-home: { scope: user, size: 5gb }
  platform-only: { scope: user, allow: [carol] }
`);

const resolved = (storage: string | undefined, template: string | null = "dev", repo?: object) =>
  resolveSpec({
    defaults: { image: "img" },
    ...(template ? { template: { name: template, spec: { customizations: { hangar: storage ? { storage } : {} } } } } : {}),
    ...(repo ? { repo: { customizations: { hangar: repo } } } : {}),
  }).spec;
const check = (spec: ResolvedSpec, user = "alice") => checkPolicy(spec, policy, { user, runtimes: [] });

describe("storage volumes", () => {
  it("resolves a template's volume for the provider, keyed by its scope", () => {
    expect(check(resolved("scratch")).customizations.hangar.volume).toEqual({ name: "scratch", scope: "environment", size: "50gb", access: "exclusive", class: "fast" });
    expect(check(resolved("team-cache")).customizations.hangar.volume).toEqual({ name: "team-cache", scope: "template", key: "dev", size: "200gb", access: "shared", class: "cephfs" });
    expect(check(resolved("user-home", "python")).customizations.hangar.volume).toEqual({ name: "user-home", scope: "user", key: "alice", size: "5gb", access: "exclusive" });
    // Two templates naming one user-scoped volume land on the same key: that is how templates share storage.
    expect(check(resolved("user-home", "dev")).customizations.hangar.volume!.key).toBe(check(resolved("user-home", "python")).customizations.hangar.volume!.key);
    expect(check(resolved(undefined)).customizations.hangar.volume).toBeUndefined();
  });

  it("denies volumes policy does not define, or does not allow this user", () => {
    expect(() => check(resolved("nope"))).toThrow(/storage volume nope is not defined by policy/);
    expect(() => check(resolved("platform-only"))).toThrow(/user alice may not use storage volume platform-only/);
    expect(check(resolved("platform-only"), "carol").customizations.hangar.volume).toMatchObject({ key: "carol" });
    expect(() => check(resolved(undefined, null, { storage: "team-cache" }))).toThrow(/shared per template, and this environment has none/);
  });

  it("only policy writes the volume: a layer's own is replaced", () => {
    const spec = resolved("scratch", "dev", { volume: { name: "scratch", scope: "user", key: "bob", access: "shared" } });
    expect(check(spec).customizations.hangar.volume).toEqual({ name: "scratch", scope: "environment", size: "50gb", access: "exclusive", class: "fast" });
    expect(check(resolved(undefined, "dev", { volume: { name: "x", scope: "user", key: "bob", access: "shared" } })).customizations.hangar.volume).toBeUndefined();
  });

  it("is lockable like any other template field", () => {
    const locked = (repo: object) =>
      resolveSpec({ defaults: { image: "img" }, template: { name: "dev", spec: { customizations: { hangar: { storage: "scratch", locked: ["storage"] } } } }, repo: { customizations: { hangar: repo } } });
    expect(() => locked({ storage: "user-home" })).toThrow(/customizations.hangar.storage is locked by template dev/);
  });
});
