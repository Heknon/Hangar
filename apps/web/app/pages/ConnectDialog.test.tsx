import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, mock } from "bun:test";
import type { ConnectResponse } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE = "the ssh address of spare-cluster's own provider needs a local command (ProxyCommand), which only its owner's hangar ssh runs; hangar ssh reaches it through the gateway";
let answer: ConnectResponse = { endpoints: [], notes: [] };
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: { ...realApi.api, environments: { ...realApi.api.environments, connect: async () => answer } },
}));
const { ConnectDialog } = await import("./Environments.tsx");

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
};

async function render(): Promise<() => void> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ConnectDialog envId="env-1" onClose={() => {}} />));
  await settle();
  return () => {
    act(() => root.unmount());
    host.remove();
  };
}

describe("the Connect dialog", () => {
  it("shows the broker's notes on what it left out, beside the endpoints it gave", async () => {
    answer = {
      endpoints: [{ runtime: "sshd", kind: "ssh", host: "env-1--sshd.envs.test", port: 22, user: "dev", hostKey: "ssh-ed25519 AAAA", credential: { type: "cert", value: "cert", privateKey: "key" } }],
      notes: [NOTE],
    };
    const done = await render();
    try {
      expect(document.body.textContent).toContain("Left out");
      expect(document.body.textContent).toContain(NOTE);
      expect(document.body.textContent).toContain("env-1--sshd.envs.test");
    } finally {
      done();
    }
  });

  it("shows them when it gave no endpoint at all, and nothing extra when there are none", async () => {
    answer = { endpoints: [], notes: [NOTE] };
    let done = await render();
    try {
      expect(document.body.textContent).toContain("Nothing to connect to");
      expect(document.body.textContent).toContain(NOTE);
    } finally {
      done();
    }
    answer = { endpoints: [], notes: [] };
    done = await render();
    try {
      expect(document.body.textContent).not.toContain("Left out");
    } finally {
      done();
    }
  });
});
