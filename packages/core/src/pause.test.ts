import { describe, expect, it } from "bun:test";
import type { PauseDescriptor } from "@hangar/protocol";
import { choosePauseLevel } from "./pause.ts";

const level = (descriptor: Partial<PauseDescriptor> & Pick<PauseDescriptor, "level">): PauseDescriptor & { costHourly?: number } => ({
  label: descriptor.level,
  billing: "storage",
  survives: "disk",
  resumeSeconds: { typical: 10 },
  notes: [],
  ...descriptor,
});

describe("choosing a pause level", () => {
  const park = level({ level: "park", billing: "storage" });
  const stop = level({ level: "stop", billing: "compute" });
  const suspend = level({ level: "suspend", billing: "storage", survives: "memory" });
  const archive = level({ level: "archive", billing: "storage", survives: "snapshot" });

  it("takes the level asked for, and nothing else when it is not offered", () => {
    expect(choosePauseLevel([stop, park], { requested: "stop" })).toBe(stop);
    expect(choosePauseLevel([stop, park], { requested: "suspend" })).toBeUndefined();
    expect(choosePauseLevel([stop, archive], { requested: "archive" })).toBe(archive);
  });

  it("then policy's default, then the provider's, then the cheapest that keeps memory or the disk", () => {
    const parkDefault = { ...park, default: true };
    expect(choosePauseLevel([stop, parkDefault, archive], { policyDefault: "stop" })).toBe(stop);
    expect(choosePauseLevel([stop, parkDefault, archive], { policyDefault: "suspend" })).toBe(parkDefault);
    expect(choosePauseLevel([stop, park, archive])).toBe(park);
    expect(choosePauseLevel([stop, suspend])).toBe(suspend);
  });

  it("breaks a tie on billing by the hourly cost", () => {
    const cheap = { ...park, costHourly: 0.001 };
    const dear = { ...suspend, costHourly: 0.004 };
    expect(choosePauseLevel([dear, cheap])).toBe(cheap);
  });

  it("never picks archive unless it is asked for or set by policy", () => {
    expect(choosePauseLevel([archive])).toBeUndefined();
    expect(choosePauseLevel([{ ...archive, default: true }, stop])).toBe(stop);
    expect(choosePauseLevel([archive, stop], { policyDefault: "archive" })).toBe(archive);
  });
});
