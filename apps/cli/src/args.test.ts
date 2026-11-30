import { describe, expect, it } from "bun:test";
import { parse, parseLabels, positionals, splitCommand, splitDashDash, wantsHelp } from "./args.ts";
import { UsageError } from "./io.ts";

describe("argument parsing", () => {
  it("splits provider commands like a shell", () => {
    expect(splitCommand(`node "/path with space/bin.ts" --flag='a b' plain\\ word`)).toEqual(["node", "/path with space/bin.ts", "--flag=a b", "plain word"]);
    expect(splitCommand("  ")).toEqual([]);
    expect(splitCommand(`a "" b`)).toEqual(["a", "", "b"]);
    expect(() => splitCommand(`node "unterminated`)).toThrow(UsageError);
  });

  it("splits at --", () => {
    expect(splitDashDash(["--image", "x", "--", "node", "--help"])).toEqual({ before: ["--image", "x"], after: ["node", "--help"] });
    expect(splitDashDash(["a"])).toEqual({ before: ["a"], after: undefined });
    expect(wantsHelp(["--", "--help"])).toBe(false);
    expect(wantsHelp(["-h"])).toBe(true);
  });

  it("parses labels and refuses malformed ones", () => {
    expect(parseLabels(["team=core", "a=b=c"])).toEqual({ team: "core", a: "b=c" });
    expect(() => parseLabels(["nope"])).toThrow(/key=value/);
  });

  it("turns parseArgs errors into usage errors", () => {
    expect(() => parse(["--bogus"], { json: { type: "boolean" } }, "usage")).toThrow(UsageError);
    const { values } = parse(["--runtime", "a", "--runtime", "b@>=1", "-f", "x.json"], { runtime: { type: "string", multiple: true }, file: { type: "string", short: "f" } }, "u");
    expect(values).toEqual({ runtime: ["a", "b@>=1"], file: "x.json" });
    expect(() => positionals([], ["envId"], "u")).toThrow(/missing envId/);
    expect(() => positionals(["a", "b"], ["envId"], "u")).toThrow(/unexpected argument b/);
  });

});
