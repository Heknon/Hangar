import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { HangarError, Spec } from "@hangar/protocol";
import type { z } from "zod";

/** Paths of `.hangar/devcontainer.json` candidates, in the order the resolver looks for them. */
export const REPO_SPEC_PATHS = [".hangar/devcontainer.json", ".devcontainer/devcontainer.json", ".devcontainer.json"] as const;

/** Parse JSONC text (comments, trailing commas) into a validated spec. */
export function parseSpecText(text: string, source = "devcontainer.json"): Spec {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  const first = errors[0];
  if (first) {
    throw new HangarError("invalid_spec", `${source}: ${printParseErrorCode(first.error)} at offset ${first.offset}`);
  }
  return validateSpec(value, source);
}

export function validateSpec(value: unknown, source = "spec"): Spec {
  return parseOrThrow(Spec, value, source);
}

/** Validate with a zod schema, turning the first issue into an `invalid_spec` error with its path. */
export function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown, source: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const path = issue.path.map(String).join(".");
  const unknownKey = issue.code === "unrecognized_keys" ? `${path ? `${path}.` : ""}${issue.keys[0]}` : undefined;
  throw new HangarError(
    "invalid_spec",
    `${source}: ${unknownKey ? `unknown key ${unknownKey}` : `${path || "(root)"}: ${issue.message}`}`,
    { path: unknownKey ?? path },
  );
}
