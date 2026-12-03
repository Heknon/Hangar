import type { Environment, PauseDescriptor, PauseState } from "@hangar/protocol";
import { pauseActionLabel } from "../lib/pauseWords.ts";
import { hourly } from "../lib/format.ts";
import { Button, OverflowMenu, type MenuAction } from "./ui.tsx";

/**
 * Pause levels as data (next.md section 5): every word here comes from a level's fixed enums or from the
 * provider's own label and notes, so a new provider needs no console change.
 */
const SURVIVES: Record<PauseDescriptor["survives"], string> = {
  memory: "processes kept",
  disk: "disk kept",
  snapshot: "snapshot kept, disk deleted",
};
const BILLING: Record<PauseDescriptor["billing"], string> = {
  none: "nothing billed",
  storage: "storage billed",
  compute: "billed as if running",
};

export const survivesText = (level: Pick<PauseDescriptor, "survives">) => SURVIVES[level.survives];
/**
 * "storage billed", and with the broker's estimate "storage billed (about $0.0013/hr)". Archive's estimate
 * prices the whole disk; it is charged on the snapshot's real size, which is usually less, and it says so.
 */
export const billingText = (level: Pick<PauseDescriptor, "billing" | "costHourly"> & { level?: string }, currency?: string) =>
  level.costHourly !== undefined && level.billing !== "none"
    ? `${BILLING[level.billing]} (about ${hourly(level.costHourly, currency)}${level.level === "archive" ? "; charged on the snapshot's real size" : ""})`
    : BILLING[level.billing];

/** "about 20 s", "about 2 min". */
export function resumeText(level: Pick<PauseDescriptor, "resumeSeconds">): string {
  const s = level.resumeSeconds.typical;
  return s < 90 ? `about ${Math.max(1, Math.round(s))} s` : `about ${Math.round(s / 60)} min`;
}

/** One line about a level: what stays, what it costs, how long resuming takes. */
export const levelSummary = (level: PauseDescriptor | PauseState, currency?: string) => `${survivesText(level)}, ${billingText(level, currency)}, back in ${resumeText(level)}`;

/** A level to ask about before pausing: one that deletes the disk, or one the provider warns about. */
export const needsConfirm = (level: PauseDescriptor) => level.survives === "snapshot" || level.notes.some((note) => note.severity === "warning");

/** The levels to offer, the provider's default first. */
export function orderedLevels(env: Pick<Environment, "pauseLevels">): PauseDescriptor[] {
  return [...env.pauseLevels].sort((a, b) => Number(!!b.default) - Number(!!a.default));
}

/**
 * The Pause action: one button when the environment has one level, a menu of levels (each with what stays,
 * what it costs and how long resuming takes) when it has several.
 */
export function PauseButton({ env, busy, onPause }: { env: Environment; busy: boolean; onPause: (level: PauseDescriptor | undefined) => void }) {
  const levels = orderedLevels(env);
  if (levels.length <= 1) {
    const only = levels[0];
    return (
      <Button size="sm" variant="ghost" icon="stop" busy={busy} onClick={() => onPause(only)} title={only ? `${only.label}: ${levelSummary(only, env.cost?.currency)}` : undefined}>
        Pause
      </Button>
    );
  }
  const actions: MenuAction[] = levels.map((level) => ({ label: pauseActionLabel(level), hint: levelSummary(level, env.cost?.currency), onSelect: () => onPause(level), disabled: busy }));
  return <OverflowMenu label={`Pause ${env.name}`} trigger={{ label: "Pause", icon: "stop", busy }} actions={actions} />;
}

/** Row menu entries: "Pause" for a single level, "Pause (<label>)" for each when there are several, as in the drawer. */
export function pauseMenuActions(env: Environment, busy: boolean, onPause: (level: PauseDescriptor | undefined) => void): MenuAction[] {
  const levels = orderedLevels(env);
  if (levels.length <= 1) return [{ label: "Pause", onSelect: () => onPause(levels[0]), disabled: busy }];
  return levels.map((level) => ({ label: pauseActionLabel(level), hint: levelSummary(level, env.cost?.currency), onSelect: () => onPause(level), disabled: busy }));
}

/**
 * What the confirmation says before a level that deletes the disk or that the provider warns about. A
 * paused environment's zones are released (unless kept), with everything deployed in them: it says so.
 */
export function PauseConfirmBody({ level, env }: { level: PauseDescriptor; env?: Pick<Environment, "zones" | "cost"> | undefined }) {
  const live = env?.zones?.live ?? 0;
  return (
    <div className="stack-sm">
      <p>
        {survivesText(level)[0]!.toUpperCase() + survivesText(level).slice(1)}; {billingText(level, env?.cost?.currency)}. Resuming takes {resumeText(level)}.
      </p>
      {live > 0 && (
        <p>
          Its {live === 1 ? "live zone" : `${live} live zones`} and everything deployed in {live === 1 ? "it are" : "them are"} released, except a zone you chose
          to keep for a while (Keep, in the zone's row): that one stays until its time is up.
        </p>
      )}
      {level.notes.map((note) => (
        <p key={note.text} className={note.severity === "warning" ? "text-warn small" : "muted small"}>
          {note.text}
        </p>
      ))}
    </div>
  );
}
