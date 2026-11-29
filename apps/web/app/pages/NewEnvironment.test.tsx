import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { SpecCheckResponse } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const verdicts: Record<string, Record<string, boolean>> = { default: { local: true, "us-arm": true }, "arm-build": { local: false, "us-arm": true } };
let failChecks = false;
/** What the next create answers with. */
let createError = (ApiError: typeof import("../lib/api.ts").ApiError): Error => new ApiError("conflict", "you already have an environment named my-app", { status: 409, path: "name" });
const check = mock(async ({ template }: { template: string }): Promise<SpecCheckResponse> => {
  if (failChecks) throw new Error("broker down");
  return {
    providers: Object.entries(verdicts[template]!).map(([provider, ok]) => ({ provider, ok, unsupported: ok ? [] : [{ field: "customizations.hangar.arch", reason: "local runs amd64 only" }] })),
    notes: [],
  } as unknown as SpecCheckResponse;
});
const RUNTIMES = [
  { name: "control", kind: "ws", version: "0.1.0", hidden: true, always: true },
  { name: "agents", kind: "none", version: "0.1.0", description: "The agent CLIs", default: true, size: 1_400_000_000 },
  { name: "t3-server", kind: "ws", version: "1", description: "T3 Code's server" },
  { name: "code-server", kind: "ws", version: "4.146.0", description: "VS Code in the browser", size: 750_000_000 },
  { name: "sshd", kind: "ssh", version: "0.1.0", description: "OpenSSH", root: true },
];
mock.module("../lib/shared.ts", () => ({ getHello: async () => ({ runtimes: RUNTIMES }) }));
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => {
  const real = realApi;
  const shared = (name: string) => ({ ref: name, name, scope: "shared", description: "" });
  return {
    ...real,
    api: {
      ...real.api,
      templates: { list: async () => [shared("default"), shared("arm-build")] },
      catalog: { list: async () => [] },
      providers: {
        list: async () => [
          { name: "local", scope: "operator", kind: "operator", placement: { regions: ["eu-de"], arch: ["amd64"], capacity: ["on-demand"] } },
          { name: "us-arm", scope: "operator", kind: "operator", placement: { regions: ["us-east"], arch: ["arm64"], capacity: ["on-demand"] } },
        ],
      },
      specs: { check: (body: { template: string }) => check(body) },
      environments: { ...real.api.environments, create: async () => Promise.reject(createError(real.ApiError)) },
    },
  };
});
const { NewEnvironmentDialog } = await import("./NewEnvironment.tsx");

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
};
const choose = (select: HTMLSelectElement, value: string) => {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

describe("the runtime picker", () => {
  it("starts on the default set, never offers control, says what each needs, and sends exactly what is picked", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<NewEnvironmentDialog open initialTemplate="default" onClose={() => {}} onCreated={() => {}} onConnect={() => {}} />));
    await settle();
    const boxes = () => Object.fromEntries([...host.querySelectorAll<HTMLLabelElement>(".runtime-grid label")].map((label) => [label.querySelector(".mono")!.textContent!, label]));
    expect(Object.keys(boxes())).toEqual(["agents", "t3-server", "code-server", "sshd"]);
    const checked = () => Object.entries(boxes()).filter(([, label]) => label.querySelector("input")!.checked).map(([name]) => name);
    expect(checked()).toEqual(["agents"]);
    expect(boxes().agents!.textContent).toContain("Adds 1.3 GB when the image lacks it.");
    expect(boxes().sshd!.textContent).toContain("Needs root");
    // Untouched, the check leaves the choice to the template.
    expect(check.mock.calls.at(-1)![0]).toMatchObject({ template: "default", runtimes: [] });

    await act(async () => boxes().agents!.querySelector("input")!.click());
    await settle();
    expect(checked()).toEqual([]);
    expect(check.mock.calls.at(-1)![0]).toMatchObject({ runtimes: ["control"] });
    expect(host.textContent).toContain("Nothing here takes connections from the console");

    await act(async () => boxes()["code-server"]!.querySelector("input")!.click());
    await settle();
    expect(check.mock.calls.at(-1)![0]).toMatchObject({ runtimes: ["code-server"] });
    expect(host.textContent).not.toContain("Nothing here takes connections");
    act(() => root.unmount());
    host.remove();
  });
});

describe("the new environment form and the spec check", () => {
  it("picks a provider that can run the template until the user picks one, and starts each template's check afresh", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<NewEnvironmentDialog open initialTemplate="default" onClose={() => {}} onCreated={() => {}} onConnect={() => {}} />));
    await settle();
    const [templateSelect, providerSelect] = [...host.ownerDocument.querySelectorAll<HTMLSelectElement>("select")];
    expect([templateSelect!.value, providerSelect!.value]).toEqual(["default", "local"]);

    // arm-build cannot run on local: the provider moves to one that can, with no warning to read.
    await act(async () => choose(templateSelect!, "arm-build"));
    await settle();
    expect(providerSelect!.value).toBe("us-arm");
    expect(host.ownerDocument.body.textContent).not.toContain("can't run this template");

    // Picked by hand, it stays: the check says why, and "Use us-arm" moves focus to the provider.
    await act(async () => choose(providerSelect!, "local"));
    await settle();
    expect(providerSelect!.value).toBe("local");
    expect(host.ownerDocument.body.textContent).toContain("local can't run this template as it is");
    const use = [...host.ownerDocument.querySelectorAll("button")].find((b) => b.textContent === "Use us-arm")!;
    await act(async () => use.click());
    await settle();
    expect(providerSelect!.value).toBe("us-arm");
    expect(host.ownerDocument.activeElement).toBe(providerSelect!);

    // A check that fails says so quietly, and the last template's verdict is gone; where the provider runs,
    // from the provider list, stays where it was.
    failChecks = true;
    await act(async () => choose(providerSelect!, "local"));
    await act(async () => choose(templateSelect!, "default"));
    expect(host.ownerDocument.body.textContent).toContain("Runs in eu-de, amd64.");
    await settle();
    expect(host.ownerDocument.body.textContent).toContain("Couldn't check which providers can run this template");
    expect(host.ownerDocument.body.textContent).toContain("Runs in eu-de, amd64.");
    expect(host.ownerDocument.body.textContent).not.toContain("can't run this template as it is");
    await act(async () => root.unmount());
    failChecks = false;
  });

  it("says a field's error at the field only, as a sentence with what to do next", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<NewEnvironmentDialog open initialTemplate="default" onClose={() => {}} onCreated={() => {}} onConnect={() => {}} />));
    await settle();
    const name = host.ownerDocument.querySelector<HTMLInputElement>("input[placeholder='my-app']")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => (set.call(name, "my-app"), name.dispatchEvent(new Event("input", { bubbles: true }))));
    await act(async () => host.ownerDocument.querySelector<HTMLFormElement>("form")!.requestSubmit());
    await settle();
    const text = host.ownerDocument.body.textContent!;
    expect(text.split("You already have an environment named my-app.")).toHaveLength(2);
    expect(text).toContain("Pick another, or leave it empty for a generated one.");
    expect(text).not.toContain("Couldn't create the environment");
    // The keyboard is on the field to fix, where the message is.
    expect(host.ownerDocument.activeElement).toBe(name);
    // Editing the name clears it.
    await act(async () => (set.call(name, "my-app-2"), name.dispatchEvent(new Event("input", { bubbles: true }))));
    expect(host.ownerDocument.body.textContent).not.toContain("You already have");
    await act(async () => root.unmount());
  });

  it("announces an error that belongs to no field, and scrolls it into view", async () => {
    createError = (ApiError) => new ApiError("quota_exceeded", "you already have 10 of 10 environments", { status: 429 });
    const scrolled = mock();
    Element.prototype.scrollIntoView = scrolled;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<NewEnvironmentDialog open initialTemplate="default" onClose={() => {}} onCreated={() => {}} onConnect={() => {}} />));
    await settle();
    await act(async () => host.ownerDocument.querySelector<HTMLFormElement>("form")!.requestSubmit());
    await settle();
    const alert = host.ownerDocument.querySelector("[role=alert]");
    expect(alert?.textContent).toContain("You already have 10 of 10 environments.");
    expect(scrolled).toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});

