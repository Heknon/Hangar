import { z } from "zod";

export const Duration = z.string().regex(/^\d+(s|m|h|d)$/, "expected a duration like 30m, 2h or 7d");
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
export const durationMs = (duration: string) => Number(duration.slice(0, -1)) * UNIT_MS[duration.slice(-1)]!;
