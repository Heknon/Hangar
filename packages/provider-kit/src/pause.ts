import { HangarError, type PauseDescriptor, type PauseLevel } from "@hangar/protocol";

/**
 * The level a provider's `pause` goes to: the one asked for, which must be one it describes, or else its
 * default. A level it does not have is refused before anything changes.
 */
export function pauseLevel(requested: PauseLevel | undefined, levels: readonly PauseDescriptor[], provider: string): PauseDescriptor {
  const chosen = requested ? levels.find((descriptor) => descriptor.level === requested) : (levels.find((descriptor) => descriptor.default) ?? levels[0]);
  if (!chosen) {
    const offered = levels.map((descriptor) => descriptor.level).join(", ") || "none";
    throw new HangarError("unsupported_field", `the ${provider} provider cannot pause at level ${requested}; its levels: ${offered}`, { path: "level" });
  }
  return chosen;
}
