import { HangarError, type ResolvedSpec } from "@hangar/protocol";
import type { DevpodConfig } from "./config.ts";

export const FEATURE_DIR = "hangar-agents";
const LIFECYCLE = ["onCreateCommand", "postCreateCommand", "postStartCommand", "updateContentCommand", "postAttachCommand", "initializeCommand"];
const localFeature = (ref: string) => ref.startsWith("/") || ref.startsWith(".");

/**
 * The devcontainer.json DevPod builds: the resolved spec minus what bootstrap owns (Hangar settings,
 * lifecycle hooks, the workspace folder), plus the bundle Feature and a tmpfs at /run/hangar.
 * The Feature installs /opt/hangar and declares an entrypoint that starts hangar environment boot as root.
 */
export function devcontainerFor(spec: ResolvedSpec, config: DevpodConfig): Record<string, unknown> {
  if (spec.build) throw new HangarError("unsupported_field", "the devpod provider has no build context for the repo's Dockerfile; set `image`", { path: "build" });
  if (spec.dockerComposeFile !== undefined) throw new HangarError("unsupported_field", "the devpod provider does not support dockerComposeFile", { path: "dockerComposeFile" });
  const { customizations, containerEnv, features, mounts, workspaceFolder: _owned, ...rest } = spec;
  for (const hook of LIFECYCLE) delete rest[hook];
  const { hangar: _hangar, ...otherCustomizations } = customizations;
  const feature = localFeature(config.bundleFeature) ? `./${FEATURE_DIR}` : config.bundleFeature;
  const env = Object.fromEntries(Object.entries(containerEnv ?? {}).filter((entry): entry is [string, string] => entry[1] !== null && !entry[1].includes("${secret:")));
  return {
    ...rest,
    ...(Object.keys(env).length ? { containerEnv: env } : {}),
    features: { ...features, [feature]: config.bundleFeatureOptions },
    mounts: [...(Array.isArray(mounts) ? mounts : []), "type=tmpfs,target=/run/hangar"],
    ...(Object.keys(otherCustomizations).length ? { customizations: otherCustomizations } : {}),
  };
}

export const isLocalFeature = localFeature;
