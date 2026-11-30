import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { SpecCheckResponse } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const verdicts: Record<string, Record<string, boolean>> = {
  default: { local: true, "us-arm": true },
  "arm-build": { local: false, "us-arm": true },
  web: { local: true, "us-arm": true },
  locked: { local: true, "us-arm": true },
  "locked-long": { local: true, "us-arm": true },
  broken: { local: true, "us-arm": true },
};
let failChecks = false;
/** What the next create answers with. */
let createError = (ApiError: typeof import("../lib/api.ts").ApiError): Error => new ApiError("conflict", "you already have an environment named my-app", { status: 409, path: "name" });
const check = mock(async ({ template, runtimes = [] }: { template: string; runtimes?: string[] }): Promise<SpecCheckResponse> => {
  if (failChecks) throw new Error("broker down");
  // us-arm runs environments as a regular user: sshd is unmet there.
  const unmet = (provider: string, ok: boolean) => [
    ...(ok ? [] : [{ field: "customizations.hangar.arch", reason: "local runs amd64 only" }]),
    ...(provider === "us-arm" && runtimes.includes("sshd") ? [{ field: "customizations.hangar.runtimes", reason: "the sshd runtime needs root, and the us-arm provider runs environments as a non-root user" }] : []),
  ];
  return {
    providers: Object.entries(verdicts[template]!).map(([provider, ok]) => ({ provider, ok: !unmet(provider, ok).length, unsupported: unmet(provider, ok) })),
    notes: [],
    ...(template === "broken" ? { ok: false, error: { code: "invalid_spec", message: "runtime jupyter is not available on this broker; it offers agents", path: "runtimes" } } : {}),
  } as unknown as SpecCheckResponse;
});
const RUNTIMES = [
  { name: "control", kind: "ws", version: "0.1.0", hidden: true, always: true },
  { name: "agents", kind: "none", version: "0.1.0", description: "The agent CLIs", default: true, size: 1_400_000_000 },
  { name: "t3-server", kind: "ws", version: "1", description: "T3 Code's server", requires: ["agents"] },
  { name: "code-server", kind: "ws", version: "4.146.0", description: "VS Code in the browser", size: 750_000_000 },
  { name: "sshd", kind: "ssh", version: "0.1.0", description: "OpenSSH", root: true },
];
/** What hello answers with: this broker's runtimes, an older broker's (no control), or a failure. */
let hello: { protocol?: string; runtimes: object[] } | "fails" = { runtimes: RUNTIMES };
mock.module("../lib/shared.ts", () => ({
  getHello: async () => {
    if (hello === "fails") throw new Error("broker down");
    return hello;
  },
}));
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => {
  const real = realApi;
  const shared = (name: string, hangar?: object) => ({ ref: name, name, scope: "shared", description: "", ...(hangar ? { source: JSON.stringify({ image: "x", customizations: { hangar } }) } : {}) });
  return {
    ...real,
    api: {
      ...real.api,
      templates: {
        list: async () => [
          shared("default"),
          shared("arm-build"),
          shared("web", { runtimes: ["t3-server@>=0.1"] }),
          shared("locked", { runtimes: ["agents"], locked: ["runtimes"] }),
          shared("locked-long", { runtimes: ["code-server"], locked: ["customizations.hangar.runtimes"] }),
          shared("broken"),
        ],
      },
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

describe("the runtime picker, beyond the default set", () => {
  const open = async (template: string) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<NewEnvironmentDialog open initialTemplate={template} onClose={() => {}} onCreated={() => {}} onConnect={() => {}} />));
    await settle();
    const boxes = () => Object.fromEntries([...host.querySelectorAll<HTMLLabelElement>(".runtime-grid label")].map((label) => [label.querySelector(".mono")!.textContent!, label.querySelector("input")!]));
    const checked = () => Object.entries(boxes()).filter(([, input]) => input.checked).map(([name]) => name);
    const close = () => (act(() => root.unmount()), host.remove());
    return { host, boxes, checked, close };
  };
  const lastCheck = () => check.mock.calls.at(-1)![0] as { template: string; runtimes: string[] };
  const createButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find((b) => b.textContent === "Create environment")!;

  it("follows the template, keeps a version it pins, and starts afresh on another template", async () => {
    const { host, boxes, checked, close } = await open("web");
    expect(checked()).toEqual(["t3-server"]);
    expect(host.textContent).toContain("The template chose these; your pick replaces them.");
    await act(async () => boxes().agents!.click());
    await settle();
    expect(lastCheck().runtimes).toEqual(["t3-server@>=0.1", "agents"]);
    await act(async () => boxes()["t3-server"]!.click());
    await act(async () => boxes()["t3-server"]!.click());
    await settle();
    expect(lastCheck().runtimes).toEqual(["agents", "t3-server@>=0.1"]);
    // "Use the template's" gives the choice back.
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Use the template's")!.click());
    await settle();
    expect(lastCheck().runtimes).toEqual([]);
    await act(async () => boxes().agents!.click());
    await settle();
    // Another template: the pick was for this one.
    await act(async () => choose(host.querySelector<HTMLSelectElement>("select")!, "default"));
    await settle();
    expect(checked()).toEqual(["agents"]);
    expect(lastCheck()).toMatchObject({ template: "default", runtimes: [] });
    close();
  });

  it("shows a template's locked runtimes instead of a picker", async () => {
    const { host, boxes, close } = await open("locked");
    expect(Object.keys(boxes())).toEqual([]);
    expect(host.textContent).toContain("This template sets its runtimes: agents.");
    expect(lastCheck()).toMatchObject({ template: "locked", runtimes: [] });
    close();
    // Locked by its full path, as the broker also reads it.
    const long = await open("locked-long");
    expect(Object.keys(long.boxes())).toEqual([]);
    expect(long.host.textContent).toContain("This template sets its runtimes: code-server.");
    long.close();
  });

  it("says what the check refuses at the picker and holds Create, and names the pick when a provider cannot run it", async () => {
    const broken = await open("broken");
    expect(broken.host.textContent).toContain("Runtime jupyter is not available on this broker; it offers agents.");
    expect(createButton(broken.host).disabled).toBe(true);
    broken.close();

    const { host, boxes, close } = await open("default");
    await act(async () => boxes().sshd!.click());
    await act(async () => choose(host.querySelectorAll<HTMLSelectElement>("select")[1]!, "us-arm"));
    await settle();
    const fieldset = [...host.querySelectorAll("fieldset")].find((f) => f.querySelector("legend")?.textContent === "Runtimes")!;
    expect(fieldset.textContent).toContain("us-arm can't run the runtimes picked here");
    expect(fieldset.textContent).toContain("local can run it.");
    expect(host.textContent).not.toContain("can't run this template as it is");
    close();
  });

  it("names each box by its name and kind, with the hint as its description", async () => {
    const { boxes, close } = await open("default");
    const input = boxes()["t3-server"]!;
    const by = (id: string | null) => document.getElementById(id ?? "")?.textContent;
    expect(by(input.getAttribute("aria-labelledby"))).toBe("t3-server server");
    expect(by(input.getAttribute("aria-describedby"))).toContain("T3 Code's server");
    close();
  });

  it("asks an older broker, which has no control runtime, for nothing rather than control, and offers a retry when hello fails", async () => {
    hello = { runtimes: RUNTIMES.filter((r) => r.name !== "control") };
    const older = await open("default");
    expect(older.host.textContent).not.toContain("control channel");
    await act(async () => older.boxes().agents!.click());
    await settle();
    expect(lastCheck().runtimes).toEqual([]);
    older.close();

    // A broker that speaks this protocol runs control everywhere, listed or not: none picked is control alone.
    hello = { protocol: "hangar/1", runtimes: RUNTIMES.filter((r) => r.name !== "control") } as typeof hello;
    const current = await open("default");
    expect(current.host.textContent).toContain("control channel");
    await act(async () => current.boxes().agents!.click());
    await settle();
    expect(lastCheck().runtimes).toEqual(["control"]);
    current.close();

    hello = "fails";
    const failing = await open("default");
    expect(failing.host.textContent).toContain("Couldn't load the broker's runtimes.");
    hello = { runtimes: RUNTIMES };
    await act(async () => [...failing.host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    await settle();
    expect(Object.keys(failing.boxes())).toContain("agents");
    failing.close();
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

