import { z } from "zod";

/**
 * How deep a pause goes (next.md section 5). `suspend` keeps memory, `stop` keeps the disk attached,
 * `park` keeps the disk detached, `archive` keeps only a light snapshot. Providers describe the levels
 * they have; the broker adds `archive` when snapshots are on.
 */
export const PauseLevel = z.enum(["suspend", "stop", "park", "archive"]);
export type PauseLevel = z.infer<typeof PauseLevel>;

/** What a paused environment is billed for: `compute` means it is still billed as if it ran. */
export const PauseBilling = z.enum(["none", "storage", "compute"]);
export type PauseBilling = z.infer<typeof PauseBilling>;

/** What a resume gets back: running processes, the whole disk, or the light snapshot. */
export const PauseSurvives = z.enum(["memory", "disk", "snapshot"]);
export type PauseSurvives = z.infer<typeof PauseSurvives>;

/** A provider's caveat in its own words, shown verbatim by every client. */
export const Note = z.object({ severity: z.enum(["info", "warning"]), text: z.string().min(1).max(500) });
export type Note = z.infer<typeof Note>;

/**
 * One pause level as the provider describes it in `capabilities.pause`. Clients build the pause menu,
 * its labels and warnings from this alone: `billing` and `survives` are fixed enums to sort and pick
 * icons by, `label` and `notes` are the provider's own words.
 */
export const PauseDescriptor = z.object({
  level: PauseLevel,
  /** The level the provider picks when neither the request nor policy names one. At most one. */
  default: z.boolean().optional(),
  label: z.string().min(1).max(40),
  billing: PauseBilling,
  survives: PauseSurvives,
  resumeSeconds: z.object({ typical: z.number().nonnegative() }),
  notes: z.array(Note).default([]),
  /** What pausing here costs per hour for this environment's spec, from its estimate (set by the broker). */
  costHourly: z.number().nonnegative().optional(),
});
export type PauseDescriptor = z.infer<typeof PauseDescriptor>;

/** A paused environment's level, copied from its descriptor when it paused. */
export const PauseState = PauseDescriptor.omit({ default: true }).extend({
  since: z.string(),
});
export type PauseState = z.infer<typeof PauseState>;
