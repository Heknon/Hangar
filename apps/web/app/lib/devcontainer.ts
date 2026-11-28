import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
  type JSONPath,
  type ParseError,
} from "jsonc-parser";
import { Spec } from "@hangar/protocol";

/**
 * The template builder keeps the devcontainer.json *text* as its single source of truth. The form
 * reads values out of the parsed text and writes back with minimal JSONC edits, so comments,
 * formatting and fields the form doesn't know about survive every round trip.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const HANGAR: JSONPath = ["customizations", "hangar"];

const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } };

export interface ParsedSource {
  value: JsonObject | undefined;
  /** The first syntax error, with a 1-based line and column. */
  syntaxError?: { message: string; offset: number; line: number; column: number };
}

export function lineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i;
    }
  }
  return { line, column: offset - last };
}

export function parseSource(text: string): ParsedSource {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true });
  const first = errors[0];
  if (first) {
    return { value: undefined, syntaxError: { message: printParseErrorCode(first.error), offset: first.offset, ...lineColumn(text, first.offset) } };
  }
  if (value === undefined) return { value: {} };
  if (!isObject(value)) return { value: undefined, syntaxError: { message: "the top level must be an object", offset: 0, line: 1, column: 1 } };
  return { value: value as JsonObject };
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getIn(value: unknown, path: JSONPath): unknown {
  let current = value;
  for (const key of path) {
    if (Array.isArray(current) && typeof key === "number") current = current[key];
    else if (isObject(current) && typeof key === "string") current = current[key];
    else return undefined;
  }
  return current;
}

const isEmpty = (value: unknown) => (isObject(value) && Object.keys(value).length === 0) || (Array.isArray(value) && value.length === 0);

/**
 * Set (or with `undefined`, remove) one value in JSONC text. Removing the last key of an object also
 * removes the now-empty parents, so clearing a form field leaves no `{}` litter behind. Parents
 * that hold anything else (including fields the form doesn't model) are kept.
 */
export function setIn(text: string, path: JSONPath, value: unknown): string {
  const base = text.trim() ? text : "{}\n";
  const { value: parsed } = parseSource(base);
  if (!parsed) throw new Error("cannot edit a document with syntax errors");
  if (value === undefined && getIn(parsed, path) === undefined) return base;
  if (value !== undefined && isEmpty(value) && getIn(parsed, path) === undefined) return base;
  let out = applyEdits(base, modify(base, path, value === undefined || isEmpty(value) ? undefined : value, FORMAT));
  if (value === undefined || isEmpty(value)) {
    for (let depth = path.length - 1; depth > 0; depth--) {
      const parent = path.slice(0, depth);
      const after = parseSource(out).value;
      if (!isEmpty(getIn(after, parent))) break;
      out = applyEdits(out, modify(out, parent, undefined, FORMAT));
    }
  }
  return out;
}

/** Set a value exactly as given, `{}` and `[]` included (no pruning). */
export function setInRaw(text: string, path: JSONPath, value: Json): string {
  const base = text.trim() ? text : "{}\n";
  return applyEdits(base, modify(base, path, value, FORMAT));
}

/** `customizations.hangar.mcp.gitlab.url` → ["customizations", "hangar", "mcp", "gitlab", "url"]. Digits become indices. */
export function pathFromDotted(path: string): JSONPath {
  if (!path) return [];
  return path.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

/** The 1-based line of the node at `path`, for marking an error in the JSON pane. */
export function lineOfPath(text: string, path: JSONPath): number | undefined {
  const root = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
  if (!root) return undefined;
  for (let depth = path.length; depth >= 0; depth--) {
    const node = findNodeAtLocation(root, path.slice(0, depth));
    if (node) return lineColumn(text, node.parent?.type === "property" ? node.parent.offset : node.offset).line;
  }
  return undefined;
}

/** Does an error at `errorPath` belong to the form field at `fieldPath`? (exact, or inside it) */
export function pathMatches(errorPath: string | undefined, fieldPath: string): boolean {
  if (!errorPath) return false;
  return errorPath === fieldPath || errorPath.startsWith(`${fieldPath}.`);
}

/** Client-side check with the protocol's Spec schema, for instant feedback before the broker preview answers. */
export function validateLocally(value: JsonObject): { path: string; message: string } | undefined {
  const result = Spec.safeParse(value);
  if (result.success) return undefined;
  const issue = result.error.issues[0]!;
  const path = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    const key = `${path ? `${path}.` : ""}${issue.keys[0]}`;
    return { path: key, message: `unknown key ${issue.keys[0]}` };
  }
  return { path, message: issue.message };
}

// ---------------------------------------------------------------------------------------------
// Maps (env vars, headers, build args) and ${secret:…} references

export type EnvMap = Record<string, string | null>;

export function readEnvMap(value: unknown): EnvMap {
  if (!isObject(value)) return {};
  const out: EnvMap = {};
  for (const [key, v] of Object.entries(value)) out[key] = v === null ? null : typeof v === "string" ? v : JSON.stringify(v);
  return out;
}

export const SECRET_REF_PATTERN = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;
export const SECRET_NAME = /^[A-Za-z0-9_.-]+$/;

export function secretRefs(value: string): string[] {
  return [...value.matchAll(SECRET_REF_PATTERN)].map((m) => m[1]!);
}

/** Add names to `customizations.hangar.secrets`, keeping existing order and entries. */
export function declareSecrets(text: string, names: readonly string[]): string {
  const parsed = parseSource(text).value;
  const current = getIn(parsed, [...HANGAR, "secrets"]);
  const list = Array.isArray(current) ? current.filter((s): s is string => typeof s === "string") : [];
  const missing = names.filter((n, i) => !list.includes(n) && names.indexOf(n) === i);
  if (!missing.length) return text;
  if (!Array.isArray(current)) return setIn(text, [...HANGAR, "secrets"], [...list, ...missing]);
  let out = text;
  for (const name of missing) out = applyEdits(out, modify(out, [...HANGAR, "secrets", -1], name, { ...FORMAT, isArrayInsertion: true }));
  return out;
}

/**
 * Insert `${secret:<name>}` into one env-map value at the caret, and declare the secret so the
 * resolver accepts the reference. Returns the new text plus the new value and caret for the input.
 */
export function insertSecretRef(
  text: string,
  mapPath: JSONPath,
  key: string,
  current: string,
  caret: { start: number; end: number },
  name: string,
): { text: string; value: string; caret: number } {
  const spliced = spliceSecretRef(current, caret, name);
  let out = setIn(text, [...mapPath, key], spliced.value);
  out = declareSecrets(out, [name]);
  return { text: out, ...spliced };
}

/** The string half of insertSecretRef: put `${secret:<name>}` at the caret (replacing a selection). */
export function spliceSecretRef(current: string, caret: { start: number; end: number }, name: string): { value: string; caret: number } {
  if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name ${name}`);
  const ref = `\${secret:${name}}`;
  const start = Math.max(0, Math.min(caret.start, current.length));
  const end = Math.max(start, Math.min(caret.end, current.length));
  return { value: current.slice(0, start) + ref + current.slice(end), caret: start + ref.length };
}

/**
 * Rewrite a whole map in order (renames, removals, reordering). Values of entries that are kept are
 * taken from `next`, so callers pass every entry they want to keep.
 */
export function setMap(text: string, path: JSONPath, next: EnvMap): string {
  const parsed = parseSource(text).value;
  const current = getIn(parsed, path);
  const keys = Object.keys(next);
  if (isObject(current)) {
    const currentKeys = Object.keys(current);
    const sameShape = currentKeys.length === keys.length && currentKeys.every((k, i) => k === keys[i]);
    if (sameShape) {
      // Only values changed: edit them in place so comments inside the map survive.
      let out = text;
      for (const key of keys) if (current[key] !== next[key]) out = setIn(out, [...path, key], next[key]);
      return out;
    }
    const appendedOnly = currentKeys.every((k, i) => k === keys[i] && current[k] === next[k]);
    if (appendedOnly) {
      let out = text;
      for (const key of keys.slice(currentKeys.length)) out = setIn(out, [...path, key], next[key]);
      return out;
    }
  }
  return setIn(text, path, keys.length ? next : undefined);
}

// ---------------------------------------------------------------------------------------------
// Lists

export function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Toggle one string in a list (agents, runtimes), leaving any other entries in place. */
export function toggleInList(text: string, path: JSONPath, item: string, on: boolean): string {
  const list = readStrings(getIn(parseSource(text).value, path));
  if (on === list.includes(item)) return text;
  const next = on ? [...list, item] : list.filter((v) => v !== item);
  return setIn(text, path, next.length ? next : undefined);
}

// ---------------------------------------------------------------------------------------------
// Skills: pinned refs only, because nothing resolves `latest` at runtime.

export function skillHint(ref: string): { level: "ok" | "warn" | "error"; message: string } {
  const value = ref.trim();
  if (!value) return { level: "error", message: "empty" };
  if (value.startsWith("oci://")) {
    const rest = value.slice(6);
    if (/@sha256:[a-f0-9]{64}$/.test(rest)) return { level: "ok", message: "pinned by digest" };
    const tag = /:([^/:@]+)$/.exec(rest)?.[1];
    if (!tag) return { level: "error", message: "add a tag or @sha256: digest, e.g. oci://registry/skills/name:1.2" };
    if (tag === "latest") return { level: "warn", message: "`latest` is not a pin; use a version tag or a digest" };
    return { level: "ok", message: `tag ${tag}; a digest pins it exactly` };
  }
  if (value.startsWith("git+https://")) {
    const hash = value.indexOf("#");
    if (hash === -1) return { level: "error", message: "add #<tag or commit>[/path], e.g. git+https://host/repo.git#v1.0/skills/review" };
    const ref = value.slice(hash + 1).split("/")[0] ?? "";
    if (!ref) return { level: "error", message: "the ref after # is empty" };
    if (/^[0-9a-f]{40}$/.test(ref)) return { level: "ok", message: "pinned to a commit" };
    if (["main", "master", "HEAD", "trunk", "develop"].includes(ref)) return { level: "warn", message: `${ref} is a moving branch; pin a tag or commit` };
    return { level: "ok", message: `ref ${ref}` };
  }
  if (value.startsWith("file://")) {
    if (!value.startsWith("file:///")) return { level: "error", message: "file:// paths must be absolute: file:///opt/skills/name" };
    return { level: "ok", message: "a path inside the image" };
  }
  return { level: "error", message: "use oci://, git+https:// or file://" };
}

// ---------------------------------------------------------------------------------------------
// Feature options and scalar parsing

/** Form inputs are strings; feature options and build args keep true/false/numbers typed in the JSON. */
export function coerceScalar(value: string): string | number | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value) && String(Number(value)) === value) return Number(value);
  return value;
}

export const NEW_TEMPLATE_SOURCE = `{
  // Hangar template: a devcontainer.json partial. Fields you leave out come from the operator's defaults.
  "image": "mirror.gcr.io/library/buildpack-deps:bookworm-scm",
  "remoteUser": "dev",
  "customizations": {
    "hangar": {
      "schemaVersion": 1,
      "agents": ["claude-code"]
    }
  }
}
`;
