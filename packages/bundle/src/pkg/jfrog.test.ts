import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { artifactoryClient } from "./client.ts";
import { pkgPaths, type PkgConfig, type PkgCredentials } from "./config.ts";
import { doctor } from "./doctor.ts";
import { findPackage } from "./find.ts";
import { setup } from "./setup.ts";

// Against a real JFrog Container Registry (docker repositories docker-official with busybox:1.36 and
// docker-team with ml-runner:2.1, anonymous access off). Skipped when none is reachable.
const BASE = process.env.HANGAR_TEST_JFROG_URL ?? "http://127.0.0.1:58082";
const USER = process.env.HANGAR_TEST_JFROG_USER ?? "admin";
const PASSWORD = process.env.HANGAR_TEST_JFROG_PASSWORD ?? "password";

async function jfrogToken(): Promise<string | undefined> {
  try {
    const ping = await fetch(`${BASE}/artifactory/api/system/ping`, { signal: AbortSignal.timeout(3000) });
    if (!ping.ok) return undefined;
    const minted = await fetch(`${BASE}/artifactory/api/security/token`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}` },
      body: new URLSearchParams({ username: USER, scope: "member-of-groups:*", expires_in: "900" }),
      signal: AbortSignal.timeout(10_000),
    });
    return minted.ok ? ((await minted.json()) as { access_token: string }).access_token : undefined;
  } catch {
    return undefined;
  }
}
const token = await jfrogToken();

const MANIFESTS = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

describe.skipIf(!token)("against a real JFrog Container Registry", () => {
  const registry = new URL(BASE).host;
  const url = `${BASE}/artifactory`;
  const credentials: PkgCredentials = { url, username: USER, token: token ?? "" };
  const home = mkdtempSync(join(tmpdir(), "hangar-jfrog-"));
  const config: PkgConfig = {
    url,
    ecosystems: { docker: { default: "docker-official", registry } },
    ca: false,
    osPackages: { state: "denied", reason: "not allowed by policy here", sudo: "" },
    user: { name: "dev", uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, home },
  };
  const client = artifactoryClient({ url, credentials });
  const ctx = { client, config };

  it("finds images in the default and other docker repositories, with pull references that exist", async () => {
    const busybox = await findPackage(ctx, "docker", "busybox");
    expect(busybox.found).toMatchObject([{ repo: "docker-official", default: true, versions: ["1.36"], commands: [`docker pull ${registry}/docker-official/busybox:1.36`] }]);
    const runner = await findPackage(ctx, "docker", "ml-runner");
    expect(runner).toMatchObject({ summary: "ml-runner is not in the default repository docker-official; found in docker-team", found: [{ repo: "docker-team", type: "LOCAL", commands: [`docker pull ${registry}/docker-team/ml-runner:2.1`] }] });
    expect((await findPackage(ctx, "docker", "ml-runner", "9.9")).found).toEqual([]);
    const missing = await findPackage(ctx, "docker", "busybx");
    expect(missing).toMatchObject({ found: [], skipped: [], closeMatches: ["busybox"] });
    expect(missing.searched).toEqual(expect.arrayContaining(["docker-official", "docker-team"]));
    const anonymous = await findPackage({ client: artifactoryClient({ url }), config }, "docker", "busybox");
    expect(anonymous.found).toEqual([]);
    expect(anonymous.skipped.map((skip) => skip.reason)).toContain("no read access (HTTP 401)");
  });

  it("setup docker writes a config.json whose login the registry accepts", async () => {
    const paths = pkgPaths(join(mkdtempSync(join(tmpdir(), "hangar-jfrog-")), "pkg"));
    const [result] = await setup("docker", { config, paths, credentials, client, isRoot: false });
    expect(result).toMatchObject({ ok: true, message: `docker and podman log in to ${registry}; pull images as ${registry}/docker-official/<image>` });
    const auth = (JSON.parse(readFileSync(paths.dockerConfig, "utf8")) as { auths: Record<string, { auth: string }> }).auths[registry]!.auth;
    const manifest = (authorization?: string) => fetch(`${BASE}/v2/docker-official/busybox/manifests/1.36`, { headers: { accept: MANIFESTS, ...(authorization ? { authorization } : {}) } }).then((response) => response.status);
    expect(await manifest(`Basic ${auth}`)).toBe(200);
    expect(await manifest()).toBe(401);
    expect((await doctor(config, paths, credentials, client)).ecosystems).toMatchObject([{ ecosystem: "docker", state: "ok" }]);
    expect((await doctor(config, paths, credentials, client)).artifactory).toMatchObject({ reachable: true });

    // The docker CLI itself, with only that config (127.0.0.0/8 registries may be plain http).
    if (spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0) {
      const pull = (dir: string) => spawnSync("docker", ["pull", "-q", `${registry}/docker-official/busybox:1.36`], { env: { ...process.env, DOCKER_CONFIG: dir }, encoding: "utf8" });
      const pulled = pull(paths.docker);
      expect(pulled.status, pulled.stderr).toBe(0);
      expect(pull(mkdtempSync(join(tmpdir(), "hangar-jfrog-empty-"))).status).not.toBe(0);
    }
  });
});
