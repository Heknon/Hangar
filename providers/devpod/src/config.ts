import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { HangarError } from "@hangar/protocol";

export const DevpodConfig = z.strictObject({
  /** The devpod CLI, e.g. "devpod" or ["/usr/local/bin/devpod"]. */
  binary: z.union([z.string(), z.array(z.string()).min(1)]).default("devpod"),
  /** DEVPOD_HOME; unset uses DevPod's default (~/.devpod). */
  devpodHome: z.string().optional(),
  context: z.string().optional(),
  /** The DevPod provider workspaces run on (docker, kubernetes, aws, ssh, …); it must already be added. */
  provider: z.string().min(1),
  providerOptions: z.record(z.string(), z.string()).default({}),
  /**
   * The bundle as a Dev Container Feature: an OCI ref (registry.internal/hangar/features/hangar-agents:0.1)
   * or a local directory, copied next to the generated devcontainer.json.
   */
  bundleFeature: z.string().min(1),
  bundleFeatureOptions: z.record(z.string(), z.unknown()).default({}),
  /** Where the generated workspace folders and identity sidecars live. */
  stateDir: z.string().default(join(homedir(), ".local", "state", "hangar", "devpod")),
  /** User for provider-side `devpod ssh` (inputs delivery, bootstrap.json). */
  adminUser: z.string().default("root"),
  timeoutMs: z.number().int().positive().default(60_000),
});
export type DevpodConfig = z.output<typeof DevpodConfig>;
export type DevpodConfigInput = z.input<typeof DevpodConfig>;

export function parseConfig(value: unknown, source = "devpod provider config"): DevpodConfig {
  const parsed = DevpodConfig.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `${source}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  return parsed.data;
}

/** A JSON file; `HANGAR_DEVPOD_*` env vars fill in the common fields. */
export function loadConfig(path: string | undefined, env: NodeJS.ProcessEnv = process.env): DevpodConfig {
  const file = path ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
  const fromEnv = Object.fromEntries(
    (
      [
        ["binary", env.HANGAR_DEVPOD_BINARY],
        ["devpodHome", env.HANGAR_DEVPOD_HOME],
        ["provider", env.HANGAR_DEVPOD_PROVIDER],
        ["bundleFeature", env.HANGAR_DEVPOD_BUNDLE_FEATURE],
        ["stateDir", env.HANGAR_DEVPOD_STATE_DIR],
      ] as const
    ).filter(([, v]) => v),
  );
  return parseConfig({ ...fromEnv, ...file }, path ?? "environment");
}
