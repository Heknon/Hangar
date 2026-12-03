import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConsoleSession } from "@hangar/protocol";
import { testBroker, TOKENS } from "../testkit.ts";

/**
 * A real OpenID Connect flow against Dex (a real identity provider, in a container, no internet): the
 * console's code flow with PKCE through Dex's own login form, and its ID token checked by the broker.
 */
const IMAGE = "ghcr.io/dexidp/dex:v2.41.1";
const NAME = `hangar-test-broker-dex-${process.pid}`;
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const dockerOk = docker("info").status === 0 && docker("image", "inspect", IMAGE).status === 0;
if (!dockerOk) console.warn(`oidc.dex.test.ts: Docker or ${IMAGE} is unavailable (docker pull ${IMAGE}), skipping the real OIDC flow`);

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

let issuer = "";

describe.skipIf(!dockerOk)("OIDC against a real Dex", () => {
  beforeAll(async () => {
    const port = await freePort();
    issuer = `http://127.0.0.1:${port}/dex`;
    const dir = mkdtempSync(join(tmpdir(), "hangar-dex-"));
    const hash = await Bun.password.hash("grace-password", { algorithm: "bcrypt", cost: 10 });
    writeFileSync(
      join(dir, "config.yaml"),
      JSON.stringify({
        issuer,
        storage: { type: "memory" },
        web: { http: "0.0.0.0:5556" },
        oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
        enablePasswordDB: true,
        staticPasswords: [{ email: "grace@example.test", hash, username: "grace", userID: "5c1e4b7e-2b56-4f0e-9a5b-2f6d1f2f7a10" }],
        staticClients: [{ id: "hangar-console", secret: "dex-console-secret-0123", name: "Hangar", redirectURIs: ["https://hangar.test/v1/auth/oidc/callback"] }],
      }),
    );
    // Dex runs as a user of its own: it must be able to read the directory.
    chmodSync(dir, 0o755);
    chmodSync(join(dir, "config.yaml"), 0o644);
    docker("rm", "-fv", NAME);
    const run = docker("run", "-d", "--name", NAME, "-p", `127.0.0.1:${port}:5556`, "-v", `${dir}:/etc/dex/cfg:ro`, IMAGE, "dex", "serve", "/etc/dex/cfg/config.yaml");
    if (run.status !== 0) throw new Error(`could not start ${IMAGE}: ${run.stderr}`);
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${issuer}/.well-known/openid-configuration`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`dex never answered: ${docker("logs", NAME).stderr}`);
  }, 120_000);

  afterAll(() => {
    docker("rm", "-fv", NAME);
  });

  it("signs the console in through Dex's login form, with PKCE, state and nonce checked", async () => {
    const t = await testBroker({
      config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "oidc", id: "dex", label: "Dex", issuer, clientId: "hangar-console", clientSecret: "dex-console-secret-0123", userClaim: "preferred_username" }] } },
    });
    try {
      const start = await fetch(`${t.url}/v1/auth/oidc/dex/start?return=/environments`, { redirect: "manual" });
      expect(start.status).toBe(302);
      const flowCookie = start.headers.getSetCookie().find((c) => c.startsWith("__Host-hangar_oidc="))!.split(";")[0]!;
      // The browser's way through Dex: its connector choice, its login form, then back to the broker.
      let location = start.headers.get("location")!;
      expect(new URL(location).searchParams.get("code_challenge_method")).toBe("S256");
      let callback: URL | undefined;
      for (let hop = 0; hop < 10 && !callback; hop++) {
        const url = new URL(location, issuer);
        if (url.origin === "https://hangar.test") {
          callback = url;
          break;
        }
        let response = await fetch(url, { redirect: "manual" });
        if (response.status === 200 && url.pathname.endsWith("/auth/local/login")) {
          // Dex's own password form, as a browser submits it.
          response = await fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "grace@example.test", password: "grace-password" }).toString() });
        }
        location = response.headers.get("location") ?? "";
        expect(location).not.toBe("");
      }
      expect(callback).toBeDefined();
      const done = await fetch(`${t.url}${callback!.pathname}${callback!.search}`, { redirect: "manual", headers: { cookie: flowCookie } });
      expect([done.status, done.headers.get("location")]).toEqual([302, "/environments"]);
      const session = done.headers.getSetCookie().find((c) => c.startsWith("__Host-hangar_session="))!.split(";")[0]!;
      const view = (await (await fetch(`${t.url}/v1/auth/session`, { headers: { cookie: session } })).json()) as ConsoleSession;
      expect(view.user).toMatchObject({ id: "grace", email: "grace@example.test", via: "session" });

      // The same code once more: Dex refuses it, and the state is gone anyway.
      const replay = await fetch(`${t.url}${callback!.pathname}${callback!.search}`, { redirect: "manual", headers: { cookie: flowCookie } });
      expect(decodeURIComponent(replay.headers.get("location")!)).toContain("already used or expired");
    } finally {
      await t.close();
    }
  }, 60_000);
});
