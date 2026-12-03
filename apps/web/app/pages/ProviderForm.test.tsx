import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { ProviderKindView, ProviderView } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A kind no console code knows: the wizard renders it from its description alone (next.md section 9, "the console
 * wizard renders any kind from schema with no console change").
 */
const NOMAD: ProviderKindView = {
  kind: "nomad",
  label: "Nomad",
  description: "A Nomad namespace, reached with an ACL token.",
  fields: [
    { key: "auth.method", label: "Sign in with", type: "choice", default: "acl", options: [{ value: "acl", label: "ACL token" }, { value: "mtls", label: "Client certificate" }] },
    { key: "auth.secretId", label: "ACL token", type: "secret", required: true, when: { key: "auth.method", in: ["acl"] }, placeholder: "00000000-…" },
    { key: "auth.certificate", label: "Client certificate", type: "multiline", required: true, file: true, when: { key: "auth.method", in: ["mtls"] } },
    { key: "address", label: "Address", type: "url", required: true, code: true, placeholder: "https://nomad.example:4646" },
    { key: "region", label: "Region", type: "text", required: true, pattern: { regex: "^[a-z]+-[a-z]+$", message: "A region like eu-west." } },
    { key: "datacenters", label: "Datacenters", type: "list", advanced: true },
    { key: "skipVerify", label: "Skip TLS verification", type: "boolean", caution: { title: "The token can be intercepted", text: "Use the CA instead." } },
  ],
  setup: { title: "Make an ACL policy", defaults: { region: "global" }, steps: [{ text: "Write a policy for {{region}}:", code: "nomad acl policy apply -region {{region}} hangar hangar.hcl", copy: "Copy" }] },
  permissions: [{ name: "submit-job", need: "required", why: "Each environment is a job.", scope: "namespace" }],
};

const create = mock(async (input: Record<string, unknown>) => ({ ...input, scope: "user", environments: 0 }) as unknown as ProviderView);
const update = mock(async (name: string, input: Record<string, unknown>) => ({ name, ...input, scope: "user", environments: 0 }) as unknown as ProviderView);
const testDraft = mock(async (_input?: unknown) => ({ ok: true, testedAt: new Date().toISOString(), checks: [{ name: "reachable", ok: true, message: "reached nomad" }] }));
const SAVED: ProviderView = { name: "lab", kind: "nomad", scope: "user", authMethod: "acl", address: "https://nomad.lab:4646", region: "eu-west", datacenters: ["dc1", "dc2"], skipVerify: false, environments: 0 } as ProviderView;

/** What the API lists: Nomad alone, unless a test adds a kind with a kubeconfig. */
let KINDS: ProviderKindView[] = [NOMAD];
let LIST: ProviderView[] = [SAVED];
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: { ...realApi.api, providers: { kinds: async () => KINDS, list: async () => LIST, create, update, testDraft, testSaved: testDraft } },
}));
const { ProviderFormPage } = await import("./ProviderForm.tsx");

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
};
const type = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function mount(name?: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ProviderFormPage {...(name ? { name } : {})} />));
  await settle();
  const byLabel = (label: string) => {
    const element = [...host.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label));
    return host.querySelector<HTMLInputElement>(`#${CSS.escape(element!.htmlFor)}`)!;
  };
  const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
  const unmount = () => (act(() => root.unmount()), host.remove());
  return { host, byLabel, button, unmount };
}

describe("the provider wizard, for a kind it was never told about", () => {
  it("renders the kind's fields, hides ones that do not apply, fills the setup steps, and sends exactly the input", async () => {
    const { host, byLabel, button, unmount } = await mount();
    expect(host.textContent).toContain("Nomad");
    expect(host.textContent).toContain("A Nomad namespace, reached with an ACL token.");
    const labels = () => [...host.querySelectorAll("label, .field-label")].map((l) => l.textContent);
    expect(labels().some((l) => l?.startsWith("ACL token"))).toBe(true);
    expect(labels().some((l) => l?.startsWith("Client certificate"))).toBe(false);
    expect(byLabel("ACL token").type).toBe("password");
    // The setup steps show the default until a region is typed, then the region.
    expect(host.querySelector(".help")!.textContent).toContain("nomad acl policy apply -region global hangar hangar.hcl");

    // Empty required fields and patterns are checked before anything is sent.
    await type(byLabel("Name"), "lab");
    await act(async () => button("Add provider").click());
    expect(host.textContent).toContain("ACL token is needed.");
    expect(create).not.toHaveBeenCalled();
    await type(byLabel("ACL token"), "  s3cret  ");
    await type(byLabel("Address"), "https://nomad.lab:4646");
    await type(byLabel("Region"), "Europe");
    await act(async () => button("Add provider").click());
    expect(host.textContent).toContain("A region like eu-west.");
    await type(byLabel("Region"), "eu-west");
    expect(host.querySelector(".help")!.textContent).toContain("-region eu-west hangar");

    // A boolean's caution shows while it is on; advanced fields open on demand and lists split.
    await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(host.textContent).toContain("The token can be intercepted");
    await act(async () => button("Advanced").click());
    await type(byLabel("Datacenters"), "dc1, dc2");

    await act(async () => button("Test connection").click());
    await settle();
    expect(host.textContent).toContain("Connection works");
    await act(async () => button("Add provider").click());
    await settle();
    expect(create.mock.calls.at(-1)![0]).toEqual({ name: "lab", kind: "nomad", address: "https://nomad.lab:4646", region: "eu-west", datacenters: ["dc1", "dc2"], skipVerify: true, auth: { method: "acl", secretId: "s3cret" } });
    expect(testDraft.mock.calls.at(-1)![0]).toEqual(create.mock.calls.at(-1)![0]);

    // Switching how it signs in swaps the credential fields.
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role=radio]")].find((b) => b.textContent === "Client certificate")!.click());
    expect(labels().some((l) => l?.startsWith("ACL token"))).toBe(false);
    expect(host.querySelector("textarea")).not.toBeNull();
    unmount();
  });

  it("edits a saved one: settings filled in, credentials write-only and left out unless typed again", async () => {
    const { host, byLabel, button, unmount } = await mount("lab");
    expect(host.querySelector("h1")!.textContent).toBe("Edit lab");
    expect(byLabel("Address").value).toBe("https://nomad.lab:4646");
    expect(byLabel("ACL token").value).toBe("");
    expect(byLabel("ACL token").placeholder).toBe("Stored. Leave empty to keep it.");
    // Advanced opens by itself when it holds a value.
    expect(byLabel("Datacenters").value).toBe("dc1, dc2");
    await type(byLabel("Region"), "us-east");
    await act(async () => button("Save").click());
    await settle();
    expect(update.mock.calls.at(-1)).toEqual(["lab", { kind: "nomad", address: "https://nomad.lab:4646", region: "us-east", datacenters: ["dc1", "dc2"], skipVerify: false }]);
    await type(byLabel("ACL token"), "new-token");
    await act(async () => button("Save").click());
    await settle();
    expect(update.mock.calls.at(-1)![1]).toMatchObject({ auth: { method: "acl", secretId: "new-token" } });
    unmount();
  });
});

describe("an edit choosing the kubeconfig's current context (review 6a N4)", () => {
  const KUBE: ProviderKindView = {
    kind: "kube",
    label: "Kube",
    description: "A namespace.",
    fields: [
      { key: "auth.method", label: "Authentication", type: "choice", default: "kubeconfig", options: [{ value: "kubeconfig", label: "Kubeconfig" }] },
      { key: "auth.kubeconfig", label: "Kubeconfig", type: "multiline", required: true, when: { key: "auth.method", in: ["kubeconfig"] } },
      { key: "auth.context", label: "Context", type: "text", when: { key: "auth.method", in: ["kubeconfig"] }, choicesFrom: { key: "auth.kubeconfig", read: "kubeconfigContexts" } },
      { key: "namespace", label: "Namespace", type: "text", required: true },
    ],
    permissions: [],
  };
  const kubeconfig = `apiVersion: v1
kind: Config
current-context: b
clusters:
  - { name: ca, cluster: { server: "https://a.example:6443" } }
  - { name: cb, cluster: { server: "https://b.example:6443" } }
users:
  - { name: u, user: { token: "t" } }
contexts:
  - { name: a, context: { cluster: ca, user: u } }
  - { name: b, context: { cluster: cb, user: u } }
`;
  it("offers it beside keeping the stored one, and sends it as an empty context", async () => {
    KINDS = [KUBE];
    LIST = [{ name: "kc", kind: "kube", scope: "user", authMethod: "kubeconfig", namespace: "ns-a", environments: 0 } as ProviderView];
    try {
      const { host, byLabel, button, unmount } = await mount("kc");
      await type(byLabel("Kubeconfig") as unknown as HTMLTextAreaElement, kubeconfig);
      const select = byLabel("Context") as unknown as HTMLSelectElement;
      expect([...select.options].map((o) => o.textContent)).toEqual(["Keep the stored one", "The kubeconfig's current context", "a (https://a.example:6443)", "b (https://b.example:6443), current"]);
      await act(async () => {
        select.value = select.options[1]!.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => button("Save").click());
      await settle();
      expect(update.mock.calls.at(-1)).toEqual(["kc", { kind: "kube", namespace: "ns-a", auth: { method: "kubeconfig", kubeconfig, context: "" } }]);
      expect(host.textContent).not.toContain("not in this kubeconfig");
      unmount();
    } finally {
      KINDS = [NOMAD];
      LIST = [SAVED];
    }
  });
});

describe("a field whose choices another field holds (review 6a S11)", () => {
  const field = { key: "auth.context", label: "Context", type: "text", choicesFrom: { key: "auth.kubeconfig", read: "kubeconfigContexts" } } as const;
  const kubeconfig = `apiVersion: v1
kind: Config
current-context: a
clusters:
  - { name: ca, cluster: { server: "https://a.example:6443" } }
  - { name: cb, cluster: { server: "https://b.example:6443" } }
users:
  - { name: u, user: { token: "t" } }
contexts:
  - { name: a, context: { cluster: ca, user: u } }
  - { name: b, context: { cluster: cb, user: u } }
`;
  it("offers the pasted kubeconfig's contexts, read here, and none for text that is not one or is too large", async () => {
    const { choicesFor } = await import("./ProviderForm.tsx");
    expect(choicesFor(field, { "auth.kubeconfig": kubeconfig })).toEqual([
      { value: "a", label: "a (https://a.example:6443), current" },
      { value: "b", label: "b (https://b.example:6443)" },
    ]);
    expect(choicesFor(field, { "auth.kubeconfig": "" })).toBeUndefined();
    expect(choicesFor(field, { "auth.kubeconfig": "not: [yaml" })).toBeUndefined();
    expect(choicesFor(field, { "auth.kubeconfig": `${kubeconfig}#${"x".repeat(300 * 1024)}` })).toBeUndefined();
    expect(choicesFor({ key: "auth.context", label: "Context", type: "text" }, { "auth.kubeconfig": kubeconfig })).toBeUndefined();
  });
});
