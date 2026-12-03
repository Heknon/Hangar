import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { ExposedPort, PreviewLink } from "@hangar/protocol";
import { ToastProvider } from "./ui.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const port = (n: number, extra: Partial<ExposedPort> = {}): ExposedPort => ({ port: n, protocol: "http", visibility: "private", url: `https://env-1--p${n}.envs.test/`, createdAt: "2026-12-01T10:00:00Z", source: "user", links: [], ...extra });
let listed: ExposedPort[] = [];
const calls: string[] = [];
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: {
    ...realApi.api,
    ports: {
      list: async () => listed,
      expose: async (_env: string, n: number, visibility?: string) => (calls.push(`expose ${n} ${visibility ?? "as-is"}`), port(n, { visibility: (visibility ?? "private") as "private" })),
      close: async (_env: string, n: number) => calls.push(`close ${n}`),
      link: async (_env: string, n: number, expiresIn: string): Promise<PreviewLink> => (calls.push(`link ${n} ${expiresIn}`), { id: "lnk-1", port: n, createdAt: "2026-12-01T10:00:00Z", expiresAt: "2099-01-01T00:00:00Z", url: `https://env-1--p${n}.envs.test/?hangar_link=hgl_secret` }),
      revokeLinks: async () => ({ revoked: 1 }),
    },
  },
}));
const { PortsSection } = await import("./Ports.tsx");
const { destination } = await import("../pages/Open.tsx");

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
};

async function render(active = true, access?: "viewer" | "user" | "admin" | "owner") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ToastProvider><PortsSection envId="env-1" name="my-app" active={active} access={access} /></ToastProvider>));
  await settle();
  return { host, done: () => (act(() => root.unmount()), host.remove()) };
}

const click = async (element: Element | null | undefined) => {
  await act(async () => (element as HTMLElement).click());
  await settle();
};

describe("the Ports section", () => {
  it("says what to do when nothing is exposed, and checks the port before asking the broker", async () => {
    listed = [];
    calls.length = 0;
    const { host, done } = await render();
    try {
      expect(host.textContent).toContain("No ports exposed yet");
      const input = host.querySelector("input")!;
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      for (const [value, message] of [["7022", "Hangar's own"], ["web", "a number from 1 to 65535"]] as const) {
        await act(async () => (set.call(input, value), input.dispatchEvent(new Event("input", { bubbles: true }))));
        await click(host.querySelector("button[type=submit]"));
        expect(host.textContent).toContain(message);
      }
      expect(calls).toEqual([]);
      await act(async () => (set.call(input, "3000"), input.dispatchEvent(new Event("input", { bubbles: true }))));
      await click(host.querySelector("button[type=submit]"));
      // No visibility: a port already shared by link stays so.
      expect(calls).toEqual(["expose 3000 as-is"]);
    } finally {
      done();
    }
  });

  it("lists each port with who may open it, opens it through the console, and links only while running", async () => {
    listed = [port(3000, { source: "forwardPorts" }), port(5173, { visibility: "link", links: [{ id: "lnk-1", createdAt: "2026-12-01T10:00:00Z", expiresAt: "2099-01-01T00:00:00Z" }] })];
    let { host, done } = await render();
    try {
      expect(host.textContent).toContain("from forwardPorts");
      expect(host.textContent).toContain("shared by link");
      expect(host.textContent).toContain("1 share link works");
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/open/env-1/p3000", "/open/env-1/p5173"]);
    } finally {
      done();
    }
    ({ host, done } = await render(false));
    try {
      expect(host.querySelectorAll("a")).toHaveLength(0);
      expect(host.textContent).toContain("resume it to open its previews");
    } finally {
      done();
    }
  });

  it("shows a viewer the ports but nothing to open, expose or share: previews need the user role (round 2, N2)", async () => {
    listed = [port(3000)];
    const { host, done } = await render(true, "viewer");
    try {
      expect(host.textContent).toContain("3000");
      expect(host.querySelectorAll("a")).toHaveLength(0);
      expect([...host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Open")).toBe(false);
      expect(host.querySelector("button[aria-label='More for port 3000']")).toBeNull();
      expect(host.querySelector("form")).toBeNull();
      expect(host.textContent).toContain("You have viewer access");
    } finally {
      done();
    }
  });

  it("makes a share link in place, opening the port to links first, and shows it once", async () => {
    listed = [port(3000)];
    calls.length = 0;
    const { host, done } = await render();
    try {
      await click(host.querySelector("button[aria-label='More for port 3000']"));
      await click([...document.querySelectorAll("[role=menuitem]")].find((item) => item.textContent?.includes("Share a link")));
      await click([...host.querySelectorAll("button")].find((b) => b.textContent === "Create link"));
      expect(calls).toEqual(["expose 3000 link", "link 3000 1h"]);
      expect(host.textContent).toContain("https://env-1--p3000.envs.test/?hangar_link=hgl_secret");
      expect(host.textContent).toContain("it is not shown again");
    } finally {
      done();
    }
  });
});

describe("the console's /open page", () => {
  it("goes to the runtime's address with the path asked for and the token, never anywhere else", () => {
    expect(destination("https://env-1--p3000.envs.test/", "/deep?q=1", "tok")).toBe("https://env-1--p3000.envs.test/deep?q=1&hangar_token=tok");
    expect(destination("https://gw.test/e/env-1/p3000/", "/x", "tok")).toBe("https://gw.test/e/env-1/p3000/x?hangar_token=tok");
    for (const path of ["//evil.test/x", "https://evil.test/", "/../../e/env-2/control/", null]) {
      const to = new URL(destination("https://gw.test/e/env-1/p3000/", path, "tok"));
      expect(to.origin).toBe("https://gw.test");
      expect(to.pathname.startsWith("/e/env-1/p3000/")).toBe(true);
    }
  });
});
