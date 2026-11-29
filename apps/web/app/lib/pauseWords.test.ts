import { describe, expect, it } from "bun:test";
import { capitalize, pauseActionLabel, stateWords } from "./pauseWords.ts";

describe("pause words", () => {
  it("are the same in the menu, the badge and the drawer, from the level and its label", () => {
    const stop = { level: "stop" as const, label: "Stop" };
    const hibernate = { level: "suspend" as const, label: "Hibernate" };
    expect(pauseActionLabel(stop)).toBe("Pause (stop)");
    expect(pauseActionLabel(hibernate)).toBe("Pause (hibernate)");
    expect(capitalize(stateWords("paused", undefined, stop))).toBe("Paused, stopped");
    expect(capitalize(stateWords("paused", undefined, hibernate))).toBe("Paused, suspended");
    expect(capitalize(stateWords("paused", undefined, { level: "archive", label: "Archive" }))).toBe("Archived");
    expect(stateWords("pausing", undefined, stop)).toBe("pausing (stop)");
    expect(stateWords("pausing", "archiving", { level: "archive", label: "Archive" })).toBe("archiving");
    expect(stateWords("paused", undefined, undefined)).toBe("paused");
    expect(stateWords("ready", undefined, stop)).toBe("ready");
  });
});
