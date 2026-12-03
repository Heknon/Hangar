import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { Environment, ForkResponse, ProbeResult, Snapshot } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realApi = { ...(await import("../lib/api.ts")) };
const { ApiError } = realApi;
const list = mock(async (): Promise<Snapshot[]> => []);
const save = mock(async (envId: string, name: string, kind?: string): Promise<Snapshot> => ({ id: "snap-new000", envId, owner: "u", createdAt: new Date().toISOString(), size: 10, reason: "manual", name, kind: kind as "light" }));
const fork = mock(async (envId: string, name: string, options: { snapshot?: string; dryRun?: boolean; personal?: boolean } = {}): Promise<ForkResponse> => ({
  name,
  method: "light",
  fidelity: "workspace",
  skipped: [{ method: "volume-clone", reason: "storage class local-path is not a CSI driver" }],
  notes: ["A light fork has the repository's files."],
  ...(options.dryRun ? {} : { envId: "env-new" }),
  ...(envId === "env-org" && !options.personal ? { org: "acme" } : {}),
}));
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: { ...realApi.api, environments: { ...realApi.api.environments, snapshots: () => list(), saveSnapshot: save, fork } },
}));
const { SnapshotsSection, brokerSentence } = await import("./Snapshots.tsx");
const { ForkPanel, forkName } = await import("./Fork.tsx");
const { ProbeTable } = await import("./Probes.tsx");
const { DeleteConfirmBody } = await import("../pages/Environments.tsx");
const { ToastProvider } = await import("./ui.tsx");

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const snap = (extra: Partial<Snapshot>): Snapshot => ({ id: "snap-aaaaaa", envId: "env-1", owner: "u", createdAt: at(5), size: 2048, reason: "pause", ...extra });
/** The text a reader meets, each piece apart (textContent runs adjacent cells together). */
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
};
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => text(b) === label)!;
const click = (b: HTMLElement) => act(async () => b.click());

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  list.mockClear();
  save.mockClear();
  fork.mockClear();
});

describe("snapshots in the drawer", () => {
  it("names named ones, marks disk and pending ones, and calls the newest automatic one newest", async () => {
    list.mockImplementation(async () => [snap({ id: "snap-named1", name: "before-upgrade", reason: "manual", createdAt: at(1) }), snap({ id: "snap-disk01", name: "whole", kind: "disk", size: 0, pending: true, createdAt: at(2) }), snap({ id: "snap-disk02", name: "broken", kind: "disk", size: 0, failed: "the CSI driver ran out of space", createdAt: at(3) }), snap({ id: "snap-auto01" })]);
    await render(<SnapshotsSection envId="env-1" envName="my-app" />);
    const rows = [...host.querySelectorAll(".snapshot-list li")].map(text);
    expect(rows).toEqual(["before-upgrade 1 minute ago workspace 2 KB", "whole 2 minutes ago whole disk saving", "broken 3 minutes ago whole disk failed", "5 minutes ago on pause 2 KB newest"]);
    expect(host.querySelector(".snapshot-list li:nth-child(3) .badge")?.getAttribute("title")).toBe("The provider could not finish it: the CSI driver ran out of space. Delete it.");
  });

  it("saves a named snapshot in place, says what is wrong with a name as it is typed, and shows the broker's refusal next to it", async () => {
    list.mockImplementation(async () => []);
    await render(<SnapshotsSection envId="env-1" envName="my-app" />);
    expect([...host.querySelectorAll("p")].map(text)).toContain("None yet. Save one before a risky change, or one is taken whenever the environment pauses.");
    await click(button("Save snapshot"));
    const input = host.querySelector<HTMLInputElement>("input")!;
    await type(input, "snap-1");
    expect(text(host.querySelector("[role=alert]"))).toBe("A snapshot name cannot start with env-, snap- or z-, which is how ids start.");
    expect(button("Save").disabled).toBe(true);
    await type(input, "before-upgrade");
    expect(host.querySelector("[role=alert]")).toBeNull();
    await click(button("Whole disk"));
    expect(text(host.querySelector(".snapshot-form p.muted"))).toStartWith("Everything on the disk, kept by the provider.");
    save.mockImplementationOnce(async () => {
      throw new ApiError("unsupported", "kubernetes cannot take disk snapshots here: no VolumeSnapshot API on this cluster", { path: "kind" });
    });
    await click(button("Save"));
    expect(text(host.querySelector("[role=alert]"))).toBe("Kubernetes cannot take disk snapshots here: no VolumeSnapshot API on this cluster.");
    await click(button("Workspace"));
    await click(button("Save"));
    expect(save.mock.calls.at(-1)).toEqual(["env-1", "before-upgrade", "light"]);
    expect(host.querySelector(".snapshot-form")).toBeNull();
  });
});

describe("the broker's words", () => {
  it("become a sentence, except that a name they start with stays as the user typed it", () => {
    expect(brokerSentence("you already have an environment named my-app", ["my-app"])).toBe("You already have an environment named my-app.");
    expect(brokerSentence("my-app cannot take a disk snapshot: no VolumeSnapshot API.", ["my-app"])).toBe("my-app cannot take a disk snapshot: no VolumeSnapshot API.");
    expect(brokerSentence("my-app-two is taken", ["my-app"])).toBe("My-app-two is taken.");
  });
});

describe("fork", () => {
  it("suggests a name that is itself valid", () => {
    expect(forkName("my-app")).toBe("my-app-fork");
    expect(forkName("a".repeat(39))).toBe(`${"a".repeat(34)}-fork`);
    expect(forkName(`${"a".repeat(33)}-bcdef`)).toBe(`${"a".repeat(33)}-fork`);
  });

  it("shows how it would copy before it starts (a dry run), then forks and opens the new one", async () => {
    const forked = mock((_id: string) => {});
    await render(<ForkPanel envId="env-1" envName="my-app" onClose={() => {}} onForked={forked} />);
    await act(() => wait(350));
    expect(fork.mock.calls[0]).toEqual(["env-1", "my-app-fork", { snapshot: undefined, dryRun: true }]);
    expect(text(host.querySelector(".fork-plan"))).toBe(
      "Belongs to You Copies The workspace and what its agents keep How Fork from a light snapshot Unavailable Fork by cloning the disk storage class local-path is not a CSI driver A light fork has the repository's files.",
    );
    await click(button("Fork"));
    expect(fork.mock.calls.at(-1)).toEqual(["env-1", "my-app-fork", { snapshot: undefined }]);
    expect(forked.mock.calls).toEqual([["env-new"]]);
  });

  it("shows a taken name next to the field, from the dry run, and forks from a snapshot when given one", async () => {
    fork.mockImplementationOnce(async () => {
      throw new ApiError("conflict", "you already have an environment named my-app-fork", { path: "name", status: 409 });
    });
    await render(<ForkPanel envId="env-1" envName="my-app" snapshot="before-upgrade" onClose={() => {}} onForked={() => {}} />);
    await act(() => wait(350));
    expect(text(host.querySelector("h3"))).toBe("Fork from before-upgrade");
    expect(text(host.querySelector("[role=alert]"))).toBe("You already have an environment named my-app-fork.");
    expect(button("Fork").disabled).toBe(true);
    await type(host.querySelector("input")!, "try-migration");
    await act(() => wait(350));
    expect(fork.mock.calls.at(-1)).toEqual(["env-1", "try-migration", { snapshot: "before-upgrade", dryRun: true }]);
    expect(button("Fork").disabled).toBe(false);
  });

  it("says a fork of an org's environment will be the org's, and asks for it to be mine when ticked", async () => {
    await render(<ForkPanel envId="env-org" envName="org-app" onClose={() => {}} onForked={() => {}} />);
    await act(() => wait(350));
    expect(text(host.querySelector(".fork-plan"))).toStartWith("Belongs to Org acme, as its source does Copies");
    expect(text(host.querySelector(".check"))).toBe("Make it mine, not acme's (needs acme's admin role)");
    await click(host.querySelector<HTMLInputElement>(".check input")!);
    await act(() => wait(350));
    expect(fork.mock.calls.at(-1)).toEqual(["env-org", "org-app-fork", { snapshot: undefined, dryRun: true, personal: true }]);
    expect(text(host.querySelector(".fork-plan"))).toStartWith("Belongs to You Copies");
    await click(button("Fork"));
    expect(fork.mock.calls.at(-1)).toEqual(["env-org", "org-app-fork", { snapshot: undefined, personal: true }]);
  });
});

describe("delete", () => {
  it("offers to keep named snapshots, and only when there are some", async () => {
    const env = { envId: "env-1", name: "my-app", state: "ready", pauseLevels: [] } as unknown as Environment;
    expect(renderToStaticMarkup(<DeleteConfirmBody env={env} named={[]} keep={{ value: false }} />)).not.toContain("checkbox");
    const keep = { value: false };
    await render(<DeleteConfirmBody env={env} named={[snap({ name: "before-upgrade" }), snap({ name: "green" })]} keep={keep} />);
    expect(text(host.querySelector(".check"))).toStartWith("Keep its named snapshots (before-upgrade, green)");
    await click(host.querySelector<HTMLInputElement>("input[type=checkbox]")!);
    expect(keep.value).toBe(true);
  });
});

describe("a provider's probe", () => {
  it("says each capability with a dot and a word, in the generic words, with the provider's reason", () => {
    const probe: ProbeResult = {
      checkedAt: at(3),
      scope: { storageClass: "local-path" },
      results: { "fork.volume-clone": { available: false, reason: "local-path is not a CSI driver" }, "snapshots.disk": { available: true } },
    };
    const html = renderToStaticMarkup(<ProbeTable probe={probe} now={NOW} />);
    const shown = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    expect(shown).toBe("Checked 3 minutes ago · storageClass local-path Fork by cloning the disk Unavailable local-path is not a CSI driver Disk snapshots Available");
    expect(html.match(/class="dot"/g)?.length).toBe(2);
  });
});
