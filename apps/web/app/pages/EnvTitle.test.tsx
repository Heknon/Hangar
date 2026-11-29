import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { Environment } from "@hangar/protocol";
import { ApiError } from "../lib/api.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rename = mock();
const realSession = { ...(await import("../lib/session.ts")) };
mock.module("../lib/session.ts", () => ({ ...realSession, loadSession: () => ({ user: { id: "alice" } }) }));
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => {
  const real = realApi;
  return { ...real, api: { ...real.api, environments: { ...real.api.environments, rename: (...args: unknown[]) => rename(...args) } } };
});
const { EnvTitle, renameError } = await import("./Environments.tsx");

const env = { envId: "env-1", name: "my-app", owner: "alice" } as Environment;
const type = (input: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (target: Element, name: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const renamed = mock();
  await act(async () => root.render(<EnvTitle env={env} onRenamed={renamed} />));
  const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
  return { host, root, renamed, button, input: () => host.querySelector("input")!, error: () => host.querySelector(".field-error")?.textContent };
}

describe("renaming in the drawer", () => {
  it("returns focus to Rename after Cancel, Escape and a save", async () => {
    const t = await mount();
    await act(async () => t.button("Rename").click());
    await act(async () => t.button("Cancel").click());
    expect(document.activeElement).toBe(t.button("Rename"));

    await act(async () => t.button("Rename").click());
    await act(async () => key(t.input(), "Escape"));
    expect(document.activeElement).toBe(t.button("Rename"));

    rename.mockResolvedValueOnce({});
    await act(async () => t.button("Rename").click());
    await act(async () => type(t.input(), "new-name"));
    await act(async () => t.button("Save").click());
    expect(rename).toHaveBeenCalledWith("env-1", "new-name");
    expect(t.renamed).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(t.button("Rename"));
    await act(async () => t.root.unmount());
  });

  it("checks the name as it is typed, and clears the broker's answer on the next edit", async () => {
    const t = await mount();
    await act(async () => t.button("Rename").click());
    await act(async () => type(t.input(), "env-x"));
    expect(t.error()).toMatch(/^[A-Z].*\.$/);
    expect(t.button("Save").disabled).toBe(true);

    rename.mockRejectedValueOnce(new ApiError("conflict", "you already have an environment named taken", { status: 409, path: "name" }));
    await act(async () => type(t.input(), "taken"));
    expect(t.error()).toBeUndefined();
    await act(async () => t.button("Save").click());
    expect(t.error()).toBe("You already have an environment named taken. Pick another name, or rename that environment first.");
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(t.input());
    await act(async () => type(t.input(), "taken-2"));
    expect(t.error()).toBeUndefined();
    await act(async () => t.root.unmount());
  });

  it("says the broker's error as one sentence", () => {
    expect(renameError(new ApiError("forbidden", "only its owner can rename my-app", { status: 403 }))).toBe("Only its owner can rename my-app.");
  });
});
