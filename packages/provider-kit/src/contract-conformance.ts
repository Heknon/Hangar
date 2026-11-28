import { randomUUID } from "node:crypto";
import { HangarError, type Arch, type Capacity, type ResolvedSpec, type RuntimeRequest } from "@hangar/protocol";
import { pickRegion, specHash } from "@hangar/core";
import { waitForState, type ProviderClient } from "./client.ts";
import type { ConformanceResult } from "./conformance.ts";

/** Run a command inside the environment as its runtime would see the machine (root's view is fine): stdout and exit code. */
export type ContractExec = (envId: string, argv: string[]) => Promise<{ code: number; stdout: string }>;

export interface ContractOptions {
  /** A resolved spec whose image has /bin/sh; its remoteUser should not be root. */
  spec: ResolvedSpec;
  runtimes?: RuntimeRequest[];
  /** How to run a command in the environment; without it only the checks from outside run (memory). */
  exec?: ContractExec;
  /** The user the environment runs as, when the platform assigns one (OpenShift restricted); default the spec's remoteUser with uid 1000. */
  user?: { name: string; uid?: number };
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** Where the contract hook writes what it saw, under the user's home. */
const REPORT = ".hangar-contract";
/**
 * A postStartCommand that records what user code sees: who it runs as, where, the contract's variables, and
 * whether its home and workspace are writable. Hooks get exactly what runtimes get.
 */
const HOOK = [
  `f="$HOME/${REPORT}"`,
  `{ echo "user=$(id -un)"; echo "uid=$(id -u)"; echo "home=$HOME"; echo "pwd=$(pwd)"`,
  `touch "$HOME/.hangar-contract-w" && touch ./.hangar-contract-w && echo "writable=yes"`,
  `env | grep -E '^(HANGAR_[A-Z_]+|TZ)=' | grep -vE '^HANGAR_(ASSERTION|ACTIVITY|ACCESS|HOME|NODE|T3|INPUTS|PKG)' | sort; } > "$f.tmp" && mv "$f.tmp" "$f"`,
].join("; ");

const ARCH: Record<string, Arch> = { x86_64: "amd64", amd64: "amd64", aarch64: "arm64", arm64: "arm64" };

/**
 * The environment contract (next.md section 19), checked against one provider: it refuses before create the
 * architecture, capacity and region it cannot meet; it reports where it placed what it can; and, where the
 * test can run a command inside (`exec`), the environment's user, paths and variables are the contract's, and
 * the same after a pause and resume.
 */
export async function runContractConformance(client: ProviderClient, options: ContractOptions): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let failed = false;
  let envId = "";
  const step = async (name: string, fn: () => Promise<void>, always = false) => {
    const started = Date.now();
    if (failed && !always) return void results.push({ name, ok: false, error: "skipped after an earlier failure", ms: 0 });
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
      log(`ok   ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failed = true;
      const message = error instanceof Error ? error.message : String(error);
      results.push({ name, ok: false, error: message, ms: Date.now() - started });
      log(`FAIL ${name}: ${message}`);
    }
  };
  const capabilities = await client.call("capabilities", {});
  const { placement } = capabilities;
  const withHangar = (fields: Record<string, unknown>, extra: Partial<ResolvedSpec> = {}): ResolvedSpec => {
    const spec = { ...options.spec, ...extra, customizations: { ...options.spec.customizations, hangar: { ...options.spec.customizations.hangar, ...fields } } } as ResolvedSpec;
    return spec;
  };
  const request = (spec: ResolvedSpec) => ({
    requestId: randomUUID(),
    owner: "conformance",
    spec,
    specHash: specHash(spec),
    labels: { "hangar.dev/conformance": "contract" },
    runtimes: options.runtimes ?? [],
    context: { name: "contract-check", url: "https://hangar.conformance.invalid" },
  });
  const refused = async (what: string, spec: ResolvedSpec, path: string) => {
    try {
      const { envId: made } = await client.call("create", request(spec));
      await client.call("delete", { envId: made }).catch(() => undefined);
    } catch (error) {
      if (error instanceof HangarError && error.code === "unsupported_field" && error.path === path) return;
      throw new Error(`${what}: expected unsupported_field at ${path}, got ${error instanceof HangarError ? `${error.code} at ${error.path}` : String(error)}`);
    }
    throw new Error(`${what}: the provider created it`);
  };

  await step("refuses before create an architecture, capacity or region it cannot meet", async () => {
    const arch = (["amd64", "arm64"] as const).find((a) => !placement.arch.includes(a));
    if (arch) await refused(`arch ${arch}`, withHangar({ arch }), "customizations.hangar.arch");
    if (!placement.capacity.includes("spot")) await refused("spot capacity", withHangar({ capacity: "spot" satisfies Capacity }), "customizations.hangar.capacity");
    const region = ["asia", "us", "eu"].find((r) => !pickRegion(r, placement.regions));
    if (region) await refused(`region ${region}`, withHangar({ region }), "customizations.hangar.region");
    const { items } = await client.call("list", { owner: "conformance", labels: { "hangar.dev/conformance": "contract" } });
    if (items.length) throw new Error(`a refused create left ${items.map((i) => i.envId).join(", ")}`);
  });

  const wanted = {
    ...(placement.arch[0] ? { arch: placement.arch[0] } : {}),
    ...(placement.regions[0] ? { region: placement.regions[0].split("-")[0] } : {}),
    capacity: "spot-with-fallback" as const,
  };
  const user = options.user ?? (options.spec.remoteUser ? { name: options.spec.remoteUser, uid: 1000 } : undefined);
  const home = user && user.name !== "root" ? `/home/${user.name}` : "/root";
  const spec = withHangar(wanted, { postStartCommand: HOOK });

  await step("creates with what it can meet, and reports where it placed it", async () => {
    envId = (await client.call("create", request(spec))).envId;
    await waitForState(client, envId, ["ready"], { timeoutMs, onStatus: (s) => log(`     ${s.state}${s.phase ? ` (${s.phase})` : ""}`) });
    const status = await client.call("status", { envId });
    const got = status.placement ?? {};
    if (wanted.region && !(got.region && pickRegion(wanted.region, [got.region]))) throw new Error(`asked for region ${wanted.region}, placed in ${got.region ?? "no region"}`);
    if (wanted.arch && got.arch !== wanted.arch) throw new Error(`asked for ${wanted.arch}, placed on ${got.arch ?? "no architecture"}`);
    if (got.capacity && got.capacity !== "spot" && got.capacity !== "on-demand") throw new Error(`capacity ${got.capacity}`);
  });

  const exec = options.exec;
  const report = async () => {
    const { code, stdout } = await exec!(envId, ["/bin/sh", "-c", `cat ${home}/${REPORT}`]);
    if (code !== 0) throw new Error(`no contract report at ${home}/${REPORT} (exit ${code})`);
    return Object.fromEntries(stdout.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  };
  const checkInside = async (when: string) => {
    const seen = await report();
    const status = await client.call("status", { envId });
    const expected: Record<string, string> = {
      HANGAR_ENV_ID: envId,
      HANGAR_ENV_NAME: "contract-check",
      HANGAR_OWNER: "conformance",
      HANGAR_URL: "https://hangar.conformance.invalid",
      HANGAR_REGION: status.placement?.region ?? "",
      TZ: "UTC",
      home,
      pwd: options.spec.workspaceFolder ?? "/workspace",
      writable: "yes",
      ...(user ? { user: user.name, ...(user.uid === undefined ? {} : { uid: String(user.uid) }) } : {}),
    };
    const wrong = Object.entries(expected).filter(([key, value]) => seen[key] !== value).map(([key, value]) => `${key} is ${seen[key] === undefined ? "unset" : JSON.stringify(seen[key])}, not ${JSON.stringify(value)}`);
    const naming = Object.keys(seen).filter((key) => key.startsWith("HANGAR_") && !(key in expected) && /PROVIDER|DOCKER|KUBERNETES|SSH|DEVPOD|MEMORY/.test(key));
    if (naming.length) wrong.push(`variables name the provider: ${naming.join(", ")}`);
    if (wrong.length) throw new Error(`${when}: ${wrong.join("; ")}`);
  };

  if (exec) {
    await step("inside, the user, paths and variables are the contract's", () => checkInside("after create"));
    await step("inside, the architecture is the one it reports", async () => {
      const { stdout } = await exec(envId, ["uname", "-m"]);
      const arch = ARCH[stdout.trim()];
      const reported = (await client.call("status", { envId })).placement?.arch;
      if (reported && arch !== reported) throw new Error(`reports ${reported}, runs ${stdout.trim()}`);
    });
    await step("the same paths and variables after a pause and resume", async () => {
      await exec(envId, ["/bin/sh", "-c", `rm -f ${home}/${REPORT}`]);
      await client.call("pause", { envId });
      await waitForState(client, envId, ["paused"], { timeoutMs });
      await client.call("resume", { envId, context: { name: "contract-check", url: "https://hangar.conformance.invalid" } });
      await waitForState(client, envId, ["ready"], { timeoutMs });
      await checkInside("after resume");
    });
  }

  await step(
    "delete removes the contract environment",
    async () => {
      if (envId) await client.call("delete", { envId });
    },
    true,
  );
  return results;
}
