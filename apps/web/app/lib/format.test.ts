import { describe, expect, it } from "bun:test";
import { failureSummary } from "./format.ts";

describe("failureSummary", () => {
  it("names the step once and drops the repeated first line", () => {
    const summary = failureSummary({
      phase: "postCreateCommand",
      problem: { message: "postCreateCommand failed: postCreateCommand exited with status 1 after 38s", phase: "bootstrap:postCreateCommand" },
      message: "postCreateCommand exited with status 1 after 38s\n  error: Permission denied\n  log: /run/hangar/logs/x.log",
    });
    expect(summary).toEqual({ step: "postCreateCommand", text: "exited with status 1 after 38s", log: "error: Permission denied\nlog: /run/hangar/logs/x.log" });
  });

  it("keeps a status message that says something else", () => {
    const summary = failureSummary({ phase: "degraded", problem: { message: "Ran out of memory (limit 8 GB)", phase: "running" }, message: "unhealthy runtime: echo (crashing)" });
    expect(summary).toEqual({ text: "Ran out of memory (limit 8 GB)", log: "unhealthy runtime: echo (crashing)" });
  });

  it("works from the status message alone", () => {
    expect(failureSummary({ phase: "clone", message: "clone: git is not installed in the image" })).toEqual({ step: "clone", text: "git is not installed in the image" });
  });
});
