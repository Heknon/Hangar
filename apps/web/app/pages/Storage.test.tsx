import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { StorageUsage, StoreView } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
let usage: StorageUsage = {
  items: [
    { envId: "env-big", name: "big", owner: "alice", state: "paused", snapshots: 3, bytes: 800 * 1024 ** 2, diskSnapshots: 1, stores: ["Hosted"], lastSnapshotAt: at(5) },
    { envId: "env-gone", name: "gone", owner: "org:lab", state: "deleted", snapshots: 1, bytes: 120 * 1024 ** 2, diskSnapshots: 0, stores: ["Bucket team"], lastSnapshotAt: at(1) },
    { envId: "env-new", name: "api", owner: "alice", state: "ready", snapshots: 0, bytes: 0, diskSnapshots: 0, stores: [] },
  ],
  totalBytes: 920 * 1024 ** 2,
  quotas: [{ owner: "alice", usedBytes: 850 * 1024 ** 2, limitBytes: 1024 ** 3, level: "warning" }],
  defaultStore: "Hosted",
};
const STORE: StoreView = { name: "team", kind: "s3", owner: "org:lab", ref: "bucket:org:lab/team", endpoint: "https://minio.lab:9000", region: "us-east-1", bucket: "team-snaps", prefix: "hangar/", forcePathStyle: true, createdAt: at(30), snapshots: 1, bytes: 120 * 1024 ** 2 };

const loads = mock(async () => usage);
const removeSnapshot = mock(async (_id: string) => ({}));
const removeEnvironment = mock(async (_id: string) => ({}));
const testStore = mock(async (_input: unknown) => ({ ok: false, testedAt: at(0), checks: [{ name: "write", ok: false, message: "the snapshot store's PUT failed: 403 AccessDenied" }, { name: "read", ok: false, message: "skipped: an earlier step failed" }] }));
const createStore = mock(async (input: Record<string, unknown>) => ({ ...STORE, ...input, owner: "alice", ref: `bucket:alice/${String(input.name)}`, snapshots: 0, bytes: 0 }) as StoreView);

const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: {
    ...realApi.api,
    me: async () => ({ id: "alice", admin: false, via: "session" }),
    storage: { usage: loads },
    stores: { list: async () => [STORE], test: testStore, create: createStore, remove: async () => ({}) },
    orgs: { list: async () => [{ slug: "lab", name: "Lab", role: "admin", createdAt: at(40) }] },
    environments: { ...realApi.api.environments, snapshots: async (envId: string) => (envId === "env-big" ? [{ id: "snap-1" }, { id: "snap-2" }, { id: "snap-3" }, { id: "snap-d" }] : []), remove: removeEnvironment },
    snapshots: { remove: removeSnapshot },
  },
}));
const { StoragePage } = await import("./Storage.tsx");

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
};
const click = async (element: Element | undefined | null) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const type = async (element: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<StoragePage />));
  await settle();
  const rows = () => [...host.querySelectorAll(".storage-table tbody tr")].map((tr) => tr.querySelector(".cell-main")?.textContent);
  const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
  const unmount = () => (act(() => root.unmount()), host.remove());
  return { host, rows, button, unmount };
}

describe("the Storage page", () => {
  it("lists every environment's snapshot storage, largest first, sorts by any column, and shows the hosted quota", async () => {
    const { host, rows, button, unmount } = await mount();
    expect(rows()).toEqual(["big", "gone", "api"]);
    const cells = [...host.querySelectorAll(".storage-table tbody tr:first-child td")].map((td) => td.textContent);
    expect(cells.slice(0, 5)).toEqual([expect.stringContaining("big"), "3+1 disk", "800.0 MB", "5 days ago", "Hosted"]);
    // Owners show when there is more than one; a deleted one with its snapshots kept says so and is not a link.
    expect(host.querySelector(".storage-table tbody tr:nth-child(2)")!.textContent).toContain("Deleted · snapshots kept");
    expect(host.querySelector(".storage-table tbody tr:nth-child(2)")!.textContent).toContain("org:lab".slice(4));
    expect(host.querySelector(".storage-table tbody tr:nth-child(2) a")).toBeNull();
    expect(host.querySelector(".storage-table tfoot")!.textContent).toContain("920.0 MB");
    expect(host.textContent).toContain("New snapshots go to Hosted.");

    // The quota: a meter, and at 80% what happens at 100%.
    const meter = host.querySelector("[role=meter]")!;
    expect([meter.getAttribute("aria-valuenow"), meter.getAttribute("aria-valuetext")]).toEqual([String(850 * 1024 ** 2), "83% used"]);
    expect(host.querySelector(".callout")!.textContent).toContain("Hosted storage is over 80%");

    expect(host.querySelector("th[aria-sort]")!.textContent).toBe("Size");
    await click(button("Environment"));
    expect(rows()).toEqual(["api", "big", "gone"]);
    expect(host.querySelector("th[aria-sort]")!.getAttribute("aria-sort")).toBe("ascending");
    await click(button("Last snapshot"));
    expect(rows()).toEqual(["gone", "big", "api"]);
    await click(button("Snapshots"));
    expect(rows()).toEqual(["big", "gone", "api"]);
    unmount();
  });

  it("deletes only an environment's snapshots, or the environment, from its row; at 100% it says how much to free", async () => {
    usage = { ...usage, quotas: [{ owner: "alice", usedBytes: 1024 ** 3, limitBytes: 1024 ** 3, level: "full" }] };
    const { host, button, unmount } = await mount();
    expect(host.querySelector(".callout")!.textContent).toMatch(/Hosted storage is full.*saving a snapshot or archiving an environment is refused\. Free at least 204\.8 MB below/);

    const before = loads.mock.calls.length;
    await click(host.querySelector('button[aria-label="Actions for big"]'));
    await click([...document.querySelectorAll("[role=menuitem]")].find((item) => item.textContent?.includes("Delete snapshots")));
    expect(document.body.textContent).toContain("All 4 of its snapshots go, named ones included (800.0 MB). The environment itself keeps running as it is.");
    await click(button("Delete snapshots"));
    expect(removeSnapshot.mock.calls.map(([id]) => id)).toEqual(["snap-1", "snap-2", "snap-3", "snap-d"]);
    expect(removeEnvironment).not.toHaveBeenCalled();
    expect(loads.mock.calls.length).toBeGreaterThan(before);

    // A deleted one offers only its snapshots; a live one also the environment itself.
    await click(host.querySelector('button[aria-label="Actions for gone"]'));
    expect([...document.querySelectorAll("[role=menuitem]")].map((item) => item.textContent)).toEqual([expect.stringContaining("Delete snapshots")]);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    await click(host.querySelector('button[aria-label="Actions for big"]'));
    await click([...document.querySelectorAll("[role=menuitem]")].find((item) => item.textContent?.includes("Delete environment")));
    await click(button("Delete environment"));
    expect(removeEnvironment.mock.calls.map(([id]) => id)).toEqual(["env-big"]);
    unmount();
  });

  it("adds a bucket: test shows each step's result, and an org admin can add one for the org", async () => {
    const { host, button, unmount } = await mount();
    expect(host.textContent).toContain("team-snaps/hangar/");
    await click(button("Add bucket"));
    const field = (label: string) => {
      const element = [...document.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label));
      return document.querySelector<HTMLInputElement>(`#${CSS.escape(element!.htmlFor)}`)!;
    };
    expect(button("Test and save")!.disabled).toBe(true);
    await type(field("Name"), "mine");
    await type(field("Endpoint"), "https://s3.eu-west-1.amazonaws.com");
    await type(field("Bucket"), "alice-snaps");
    await type(field("Access key ID"), "AKIAEXAMPLE");
    await type(field("Secret access key"), "secret-value");
    expect(field("Secret access key").type).toBe("password");
    expect([...field("For").querySelectorAll("option")].map((o) => o.textContent)).toEqual(["You", "Lab"]);
    await click(button("Test"));
    expect(testStore.mock.calls[0]![0]).toEqual({ name: "mine", endpoint: "https://s3.eu-west-1.amazonaws.com", region: "us-east-1", bucket: "alice-snaps", prefix: "hangar/", forcePathStyle: true, accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret-value" });
    const checks = [...document.querySelectorAll(".checklist li")].map((li) => [li.className, li.textContent]);
    expect(checks).toEqual([
      ["check-bad", "writethe snapshot store's PUT failed: 403 AccessDenied"],
      ["check-skip", "readskipped: an earlier step failed"],
    ]);
    await click(button("Test and save"));
    expect(createStore).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("mine");
    unmount();
  });
});
