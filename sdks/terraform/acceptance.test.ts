import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcessClient } from "../../packages/provider-kit/src/index.ts";
import { memoryProvider } from "../../providers/memory/src/index.ts";
import { FakeKubeApi } from "../../providers/kubernetes/src/fake-api.ts";
import type { KubeObject } from "../../providers/kubernetes/src/index.ts";
import { testBroker, TOKENS } from "../../apps/broker/src/testkit.ts";
import type { Environment } from "../../packages/protocol/src/index.ts";

/**
 * The hangar/hangar provider's acceptance tests (internal/provider/provider_test.go), run by Terraform against a
 * real broker: the memory provider for environments, a fake Kubernetes API for hangar_provider, and a receiver for
 * webhooks. They need Go and a Terraform binary, and fetch Go modules, so they are opt-in:
 *
 *   HANGAR_TF_ACC=1 TF_ACC_TERRAFORM_PATH=/path/to/terraform bun test sdks/terraform
 *
 * HANGAR_TF_ACC_RUN=TestAccWebhook runs only those; HANGAR_TF_ACC_LOG=<file> keeps go test's output.
 *
 * Go's build and module caches go to a temporary directory, removed afterwards, unless GOCACHE / GOMODCACHE are set.
 * The same run also has the client's unit tests (internal/client).
 */

const go = [process.env.GO, "go", "/usr/local/go/bin/go"].find((bin) => bin && spawnSync(bin, ["version"], { stdio: "ignore" }).status === 0);
const terraform = process.env.TF_ACC_TERRAFORM_PATH ?? (spawnSync("terraform", ["version"], { stdio: "ignore" }).status === 0 ? "terraform" : undefined);
const acceptance = !!process.env.HANGAR_TF_ACC && !!go && !!terraform;
const dir = import.meta.dir;
/** HANGAR_TF_ACC_RUN: only the Go tests matching this (go test -run). */
const only = process.env.HANGAR_TF_ACC_RUN;
const scratch = mkdtempSync(join(tmpdir(), "hangar-tf-"));

let broker: Awaited<ReturnType<typeof testBroker>>;
let fake: FakeKubeApi;
let receiver: Server;
const vars: Record<string, string> = {};

/** Go, with caches of its own unless the caller set them. */
function goEnv(): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    GOCACHE: process.env.GOCACHE ?? join(scratch, "cache"),
    GOMODCACHE: process.env.GOMODCACHE ?? join(scratch, "mod"),
    GOPATH: process.env.GOPATH ?? join(scratch, "path"),
    GOTMPDIR: process.env.GOTMPDIR ?? scratch,
    GOTOOLCHAIN: "local",
    GOFLAGS: "-modcacherw",
  };
}

function run(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = spawn(go!, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => done({ code: code ?? 1, out }));
  });
}

beforeAll(async () => {
  if (!acceptance) return;
  fake = new FakeKubeApi();
  const server = await fake.listen();
  const object = (extra: Record<string, unknown>) => ({ metadata: { name: "x" }, ...extra }) as KubeObject;
  fake.put("/version", object({ gitVersion: "v1.31.2" }));
  fake.put("/api/v1/namespaces/team-a", object({}));
  fake.routes.push(({ method, path }) => {
    if (method !== "POST") return undefined;
    if (path === "/apis/authentication.k8s.io/v1/selfsubjectreviews") return { status: 201, body: { status: { userInfo: { username: "system:serviceaccount:team-a:hangar" } } } };
    if (path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") return { status: 201, body: { status: { allowed: true } } };
    return undefined;
  });
  receiver = createServer((req, res) => (req.resume(), req.on("end", () => res.writeHead(204).end())));
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));

  broker = await testBroker({
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    config: { userProviders: { enabled: true, allowInsecureTls: true, bundleImage: "registry.internal/bundle:1" }, webhooks: { allowPrivate: ["127.0.0.1/32"] } },
  });
  const alice = broker.as(TOKENS.alice);
  // bob signs in once, so he can join an org and be shared with.
  await broker.as(TOKENS.bob)("GET", "/v1/me");
  const made = await alice<Environment>("POST", "/v1/environments", { name: "tf-share", template: "default" });
  expect(made.status).toBe(202);
  for (let i = 0; i < 100 && (await alice<Environment>("GET", `/v1/environments/${made.body.envId}`)).body.state !== "ready"; i++) await Bun.sleep(50);

  Object.assign(vars, {
    TF_ACC: "1",
    TF_ACC_TERRAFORM_PATH: terraform!,
    TF_IN_AUTOMATION: "1",
    CHECKPOINT_DISABLE: "1",
    HANGAR_URL: broker.url,
    HANGAR_TOKEN: TOKENS.alice,
    HANGAR_TEST_ENV: made.body.envId,
    HANGAR_TEST_MEMBER: "bob",
    HANGAR_TEST_KUBE_SERVER: server,
    HANGAR_TEST_KUBE_TOKEN: fake.token,
    HANGAR_TEST_WEBHOOK_URL: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hangar`,
  });
}, 120_000);

afterAll(async () => {
  await broker?.close();
  fake?.close();
  if (receiver) await new Promise((done) => receiver.close(done));
  // Go writes its module cache read-only.
  spawnSync("chmod", ["-R", "u+w", scratch]);
  rmSync(scratch, { recursive: true, force: true });
});

describe("the hangar/hangar Terraform provider", () => {
  it.skipIf(!acceptance)(
    "creates, imports and drift-checks every resource against a broker",
    async () => {
      const { code, out } = await run(["test", "-count=1", "-v", "-timeout=20m", `-run=${only ?? "."}`, "./..."], { ...goEnv(), ...vars });
      if (process.env.HANGAR_TF_ACC_LOG) await Bun.write(process.env.HANGAR_TF_ACC_LOG, out);
      expect(code, out.slice(-6000)).toBe(0);
      if (only) return;
      // Every acceptance test ran: none skipped for want of a variable.
      for (const test of ["Template", "Provider", "ProviderSensitiveToken", "Token", "Share", "OrgAndMember", "Webhook", "Gateway", "GatewayOrg", "EmptyStrings", "TemplateDataSource"]) expect(out).toContain(`--- PASS: TestAcc${test} `);
      expect(out).not.toContain("--- SKIP");
    },
    1_200_000,
  );
});
