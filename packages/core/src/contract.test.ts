import { describe, expect, it } from "bun:test";
import { Verbs, type Capabilities, type Spec } from "@hangar/protocol";
import { isPortableRegion, pickRegion, placementFor, unmetFields } from "./contract.ts";

const capabilities = (extra: Record<string, unknown> = {}): Capabilities =>
  Verbs.capabilities.response.parse({
    provider: { name: "box", version: "1" },
    protocols: ["hangar/1"],
    supportedFields: ["image", "hostRequirements", "customizations", "workspaceFolder"],
    connectKinds: ["ws"],
    maxResources: { cpus: 8, memory: "16gb" },
    placement: { regions: ["eu-de", "eu-fr", "fsn1"], arch: ["amd64"], capacity: ["on-demand"] },
    ...extra,
  });
const spec = (hangar: Record<string, unknown> = {}, extra: Partial<Spec> = {}): Spec => ({ image: "x", customizations: { hangar }, ...extra });

describe("the environment contract against a provider's capabilities", () => {
  it("tells portable regions from a provider's own location names", () => {
    for (const region of ["eu", "us", "asia", "eu-de", "us-east"]) expect(isPortableRegion(region), region).toBe(true);
    for (const region of ["us-east-1", "fsn1", "europe-west3", "de"]) expect(isPortableRegion(region), region).toBe(false);
  });

  it("meets a portable region with one inside it, and a native name only by itself", () => {
    expect(pickRegion("eu", ["us-east", "eu-de", "eu-fr"])).toBe("eu-de");
    expect(pickRegion("eu-fr", ["eu-de", "eu-fr"])).toBe("eu-fr");
    expect(pickRegion("us", ["eu-de"])).toBeUndefined();
    expect(pickRegion("fsn1", ["eu-de", "fsn1"])).toBe("fsn1");
    expect(pickRegion("fsn", ["fsn1"])).toBeUndefined();
  });

  it("lists everything the provider cannot meet, each with its reason, and nothing when it can", () => {
    expect(unmetFields(spec({ arch: "amd64", region: "eu", capacity: "on-demand" }, { hostRequirements: { cpus: 8, memory: "16gb" } }), capabilities())).toEqual([]);
    const unmet = unmetFields(spec({ arch: "arm64", region: "us", capacity: "spot" }, { hostRequirements: { cpus: 16, memory: "32gb", gpu: true }, mounts: [], remoteUser: "dev" }), capabilities());
    expect(unmet.map((u) => u.field)).toEqual([
      "mounts",
      "remoteUser",
      "hostRequirements.cpus",
      "hostRequirements.memory",
      "hostRequirements.gpu",
      "customizations.hangar.arch",
      "customizations.hangar.capacity",
      "customizations.hangar.region",
    ]);
    expect(unmet.find((u) => u.field === "customizations.hangar.region")!.reason).toBe("the box provider places environments in eu-de, eu-fr, fsn1, not us");
    expect(unmet.find((u) => u.field === "customizations.hangar.arch")!.reason).toBe("the box provider runs amd64, not arm64");
    // Fields Hangar does not know are the provider's to take or refuse at create.
    expect(unmetFields({ ...spec(), $schema: "x" } as Spec, capabilities())).toEqual([]);
    // forwardPorts is Hangar's own (previews through the gateway): met on every provider.
    expect(unmetFields(spec({}, { forwardPorts: [3000] }), capabilities())).toEqual([]);
  });

  it("says plainly when a provider promises no architecture or region at all", () => {
    const bare = capabilities({ placement: {} });
    expect(unmetFields(spec({ arch: "amd64", region: "eu" }), bare).map((u) => u.reason)).toEqual(["the box provider cannot promise an architecture", "the box provider has no region to offer"]);
    // spot-with-fallback is met by on-demand: that is the fallback, not less.
    expect(unmetFields(spec({ capacity: "spot-with-fallback" }), bare)).toEqual([]);
  });

  it("reports where the provider would place it", () => {
    expect(placementFor(spec({ region: "eu" }), capabilities())).toEqual({ region: "eu-de", arch: "amd64", capacity: "on-demand" });
    expect(placementFor(spec(), capabilities())).toEqual({ region: "eu-de", arch: "amd64", capacity: "on-demand" });
    expect(placementFor(spec({ capacity: "spot-with-fallback" }), capabilities({ placement: { capacity: ["on-demand", "spot"], arch: ["amd64", "arm64"] } }))).toEqual({ capacity: "spot" });
  });
});
