import type { PauseDescriptor, PauseLevel, PauseState, State } from "@hangar/protocol";

/**
 * The words for a pause level, the same in the menu, the badge and the drawer (next.md section 5). The
 * level's own label is the provider's; what it is once paused comes from the fixed level enum, so a new
 * provider needs no console change.
 */
const DONE: Record<PauseLevel, string> = { suspend: "suspended", stop: "stopped", park: "parked", archive: "archived" };

/** "Pause (stop)": the menu entry for a level, when there are several to pick from. */
export const pauseActionLabel = (level: Pick<PauseDescriptor, "label">) => `Pause (${level.label.toLowerCase()})`;

/**
 * A state as the badge says it: "paused, stopped", "archived", "pausing (stop)", "archiving"; any other
 * state as it is. Lower case: the badge capitalizes the first letter.
 */
export function stateWords(state: State, phase: string | undefined, pause: Pick<PauseState, "level" | "label"> | undefined): string {
  if (state === "paused" && pause) return pause.level === "archive" ? DONE.archive : `paused, ${DONE[pause.level]}`;
  if (state === "pausing" && phase === "archiving") return "archiving";
  if (state === "pausing" && pause) return `pausing (${pause.label.toLowerCase()})`;
  return state;
}

export const capitalize = (text: string) => (text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text);
