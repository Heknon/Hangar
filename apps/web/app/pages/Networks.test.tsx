import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { MoveResult, Network } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realApi = { ...(await import("../lib/api.ts")) };
const { ApiError } = realApi;
const at = new Date(Date.now() - 5 * 60_000).toISOString();
const staging = (): Network => ({
  id: "net-1",
  name: "staging",
  owner: "alice",
  createdAt: at,
  members: [
    { envId: "env-a", name: "api", ref: "api", host: "api.staging.hangar", ports: [], provider: "docker", joined: true, names: "hosts", addedAt: at },
    { envId: "env-b", name: "db", ref: "bob/db", host: "db.staging.hangar", ports: [5432], provider: "k8s", joined: false, addedAt: at },
  ],
  pairs: [{ from: "env-a", to: "env-b", path: "relay", latencyMs: 18.4, reason: "direct dial timed out", at }],
});
const get = mock(async (_ref: string): Promise<Network> => staging());
const addMember = mock(async (_ref: string, _env: string): Promise<Network> => staging());
const expose = mock(async (_envId: string, _port: number, _network?: string) => [] as number[]);
const move = mock(async (envId: string, provider: string, options: { dryRun?: boolean } = {}): Promise<MoveResult> => ({
  envId,
  name: "api",
  from: "docker",
  to: provider,
  fidelity: "workspace",
  notes: provider === "ocp" ? ["peers' names go in HANGAR_PEERS"] : [],
  ...(options.dryRun ? { dryRun: true } : {}),
}));
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: {
    ...realApi.api,
    networks: { ...realApi.api.networks, get, addMember },
    environments: { ...realApi.api.environments, list: async () => ({ items: [] }), exposeToNetworks: expose, move },
    providers: { ...realApi.api.providers, list: async () => [{ name: "docker" }, { name: "k8s" }, { name: "ssh", adoptsEnvId: false }, { name: "ocp", adoptsEnvId: true, envIds: { hosted: true, maxLength: 48 } }, { name: "old", adoptsEnvId: true }] },
  },
}));
const { NetworksPage } = await import("./Networks.tsx");
const { MovePanel } = await import("../components/Move.tsx");
const { ToastProvider } = await import("../components/ui.tsx");

const text = (element: Element | null) => {
  if (!element) return "";
  const parts: string[] = [];
  const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) parts.push(walk.currentNode.textContent ?? "");
  return parts.join(" ").replace(/\s+/g, " ").trim();
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let root: Root | undefined;
let host: HTMLDivElement;
const render = async (element: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ToastProvider>{element}</ToastProvider>));
  await act(() => wait(10));
};
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const byLabel = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => text(b) === label)!;
const submit = (form: HTMLFormElement) => act(async () => (form.requestSubmit(), await wait(10)));

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  get.mockClear();
  addMember.mockClear();
  expose.mockClear();
  move.mockClear();
});

describe("a network's page", () => {
  it("lists members with their names, providers, join state and ports, and each pair's path", async () => {
    await render(<NetworksPage network="staging" />);
    expect(get).toHaveBeenCalledWith("staging");
    const rows = [...host.querySelectorAll(".net-members li")].map(text);
    expect(rows).toEqual(["api api.staging.hangar docker Joined Exposed Expose a port Take out", "bob/db db.staging.hangar k8s Not joined yet Exposed 5432 × Take out"]);
    expect(text(host.querySelector(".net-pairs"))).toBe("api → bob/db Relayed 18 ms 5 minutes ago direct dial timed out");
  });

  it("exposes a port on a member", async () => {
    await render(<NetworksPage network="staging" />);
    await act(async () => byLabel("Expose a port on api").click());
    await type(host.querySelector<HTMLInputElement>("#" + CSS.escape(host.querySelector("label[for$='-p']")!.getAttribute("for")!))!, "8080");
    await submit(host.querySelector<HTMLFormElement>(".net-port-form")!);
    // To this network only: the member's other networks do not get it.
    expect(expose).toHaveBeenCalledWith("env-a", 8080, "net-1");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("shows the broker's refusal to add an environment next to the field", async () => {
    addMember.mockImplementationOnce(async () => {
      throw new ApiError("forbidden", "adding bob/x to a network needs the admin role on it", { status: 403, path: "env" });
    });
    await render(<NetworksPage network="staging" />);
    const input = host.querySelector<HTMLInputElement>(".net-add-form input")!;
    await type(input, "bob/x");
    await submit(input.form!);
    expect(addMember).toHaveBeenCalledWith("staging", "bob/x");
    expect(text(host.querySelector(".callout"))).toContain("adding bob/x to a network needs the admin role on it");
  });
});

describe("moving an environment", () => {
  it("offers the other providers that can keep its id, shows a dry run first, and moves only once its name is typed", async () => {
    const moved = mock(() => {});
    await render(<MovePanel envId="env-a" envName="api" provider="docker" onClose={() => {}} onMoved={moved} />);
    const select = host.querySelector<HTMLSelectElement>("select")!;
    // ssh cannot start it under its own id: it is not offered (review S7).
    expect([...select.options].map((o) => o.value)).toEqual(["k8s", "ocp", "old"]);
    expect(host.querySelector(".fork-plan p")!.textContent).toBe("Not offered: ssh, which can't keep its id.");
    expect(move).toHaveBeenCalledWith("env-a", "k8s", { dryRun: true });
    // As the page reads it: no space before the comma after the id.
    expect(host.querySelector(".fork-plan dd:last-of-type")!.textContent).toBe("Its id env-a, name, shares, ports and networks");
    await act(async () => {
      select.value = "ocp";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await wait(10);
    });
    expect(text(host.querySelector(".fork-plan"))).toContain("peers' names go in HANGAR_PEERS");
    expect(move).toHaveBeenCalledTimes(2);
    // Like the CLI, it asks for the name: Move does nothing until it is typed.
    expect(button("Move").disabled).toBe(true);
    const name = host.querySelector<HTMLInputElement>(".rename-form input")!;
    await type(name, "ap");
    expect(button("Move").disabled).toBe(true);
    await submit(name.form!);
    expect(move).toHaveBeenCalledTimes(2);
    await type(name, "api");
    expect(button("Move").disabled).toBe(false);
    await act(async () => (button("Move").click(), await wait(10)));
    expect(move).toHaveBeenLastCalledWith("env-a", "ocp");
    expect(moved).toHaveBeenCalledTimes(1);
    // Said once it is done, in the past tense.
    expect(text(document.querySelector(".toast-message"))).toBe("Moved api to ocp; it kept its id, shares and networks");
  });

  it("leaves out a provider that says it would refuse this envId's form (one from ssh), as the broker would (review round 3)", async () => {
    await render(<MovePanel envId="env-h0-abc1" envName="api" provider="docker" onClose={() => {}} onMoved={() => {}} />);
    const select = host.querySelector<HTMLSelectElement>("select")!;
    // old said it adopts envIds but not which: env-<id> only, so not env-<host>-<id>. k8s has not said: the dry run will.
    expect([...select.options].map((o) => o.value)).toEqual(["k8s", "ocp"]);
    expect(host.querySelector(".fork-plan p")!.textContent).toBe("Not offered: ssh, old, which can't keep its id.");
  });
});
