import { HangarError, ZoneCeiling, type ResolvedSpec, type Spec } from "@hangar/protocol";
import { canonicalJson, getPath, isPlainObject, specHash } from "./util.ts";
import { checkZoneNarrowing } from "./zones.ts";

export type LayerName = "defaults" | "template" | "repo" | "user" | "request";

export interface Layer {
  name: LayerName;
  spec: Spec;
}

/** Object-valued fields that deep-merge by key; a null value removes the key. */
const MERGED_OBJECTS = new Set([
  "containerEnv",
  "remoteEnv",
  "features",
  "customizations",
  "customizations.hangar.env",
  "customizations.hangar.mcp",
  "customizations.hangar.lifecycle",
  "customizations.hangar.packages",
  "customizations.hangar.tools",
]);

/** List fields that union in order with duplicates dropped. */
const UNION_LISTS = new Set([
  "customizations.hangar.secrets",
  "customizations.hangar.skills",
  "customizations.hangar.agents",
  "customizations.hangar.runtimes",
  "customizations.hangar.state",
]);

/** Who a layer is, in a sentence: what changed a field a template locks. */
const LAYER_WORDS: Record<LayerName, string> = { defaults: "the operator's defaults", template: "the template", repo: "the repo's config", user: "your overrides", request: "what this create asks for" };

/** A union list that the request layer replaces instead. */
const REPLACED_BY_REQUEST = "customizations.hangar.runtimes";

const HOOKS = new Set(["onCreateCommand", "postCreateCommand", "postStartCommand"]);
/** Each layer adds its own section; policy joins them after the operator's. */
const INSTRUCTIONS = "customizations.hangar.instructions";

/** Paths every template locks unless its own `locked` list says otherwise. */
export const DEFAULT_LOCKED = ["secrets", "network"] as const;

/** Per-user overrides may only touch these paths. */
const USER_ALLOWED = ["customizations.hangar.mcp", "customizations.hangar.skills", INSTRUCTIONS, "remoteEnv"];

const HANGAR_KEYS = new Set(["template", "repo", "agents", "runtimes", "env", "secrets", "network", "arch", "capacity", "region", "lifecycle", "mcp", "skills", "forges", "packages", "instructions", "storage", "state", "tools"]);

/** `network` → `customizations.hangar.network`; `hostRequirements` stays top-level. */
export function expandLockPath(path: string): string {
  const head = path.split(".")[0]!;
  return HANGAR_KEYS.has(head) ? `customizations.hangar.${path}` : path;
}

function mergeValue(path: string, base: unknown, next: unknown, layerIndex: number, layerName: string): unknown {
  if (HOOKS.has(path) || path === INSTRUCTIONS) return concatHooks(base, next, layerIndex, layerName);
  // The runtimes a create asks for are the user's pick: they replace what the template and repo chose.
  if (path === REPLACED_BY_REQUEST && layerName === "request" && Array.isArray(next)) return [...new Set(next)];
  if (UNION_LISTS.has(path) && Array.isArray(next)) {
    return [...new Set([...(Array.isArray(base) ? base : []), ...next])];
  }
  if (path === "hostRequirements" && isPlainObject(next)) {
    return { ...(isPlainObject(base) ? base : {}), ...next };
  }
  if ((MERGED_OBJECTS.has(path) || path.startsWith("customizations.")) && isPlainObject(next)) {
    const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
    for (const [key, value] of Object.entries(next)) {
      const childPath = `${path}.${key}`;
      if (value === null && MERGED_OBJECTS.has(path)) {
        delete out[key];
      } else if (MERGED_OBJECTS.has(childPath) || UNION_LISTS.has(childPath) || childPath === "customizations.hangar" || childPath === INSTRUCTIONS) {
        out[key] = mergeValue(childPath, out[key], value, layerIndex, layerName);
      } else {
        out[key] = value;
      }
    }
    if (path === "customizations.hangar.lifecycle") lifecycleShorthand(out, next);
    return out;
  }
  return next;
}

/**
 * `idleTimeout` is shorthand for the first pause step: a later layer's `idleTimeout` moves an earlier
 * layer's first step, and a later layer's `pause` replaces an earlier layer's `idleTimeout`.
 */
function lifecycleShorthand(out: Record<string, unknown>, next: Record<string, unknown>): void {
  const steps = Array.isArray(out.pause) ? (out.pause as Record<string, unknown>[]) : undefined;
  if (typeof next.idleTimeout === "string" && next.pause === undefined && steps?.length) out.pause = [{ ...steps[0], idle: next.idleTimeout }, ...steps.slice(1)];
  if (next.pause !== undefined && next.idleTimeout === undefined) delete out.idleTimeout;
}

type HookMap = Record<string, string | string[]>;

/** Lifecycle hooks concatenate in layer order. The object form's keys keep that order; bootstrap runs them in sequence. */
function concatHooks(base: unknown, next: unknown, layerIndex: number, layerName: string): HookMap {
  const out: HookMap = isPlainObject(base) ? { ...(base as HookMap) } : base === undefined ? {} : { "0-base": base as string };
  const prefix = `${layerIndex}-${layerName}`;
  if (typeof next === "string" || Array.isArray(next)) {
    out[prefix] = next;
  } else if (isPlainObject(next)) {
    for (const [key, value] of Object.entries(next)) out[`${prefix}-${key}`] = value as string | string[];
  }
  return out;
}

export function mergeLayers(layers: readonly Layer[]): Record<string, unknown> {
  let merged: Record<string, unknown> = {};
  layers.forEach((layer, index) => {
    const next = layer.spec as Record<string, unknown>;
    if (next.image !== undefined) delete merged.build;
    if (next.build !== undefined) delete merged.image;
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) continue;
      merged = { ...merged, [key]: mergeValue(key, merged[key], value, index, layer.name) };
    }
  });
  return merged;
}

/** Per-user overrides may only change mcp, skills, instructions and remoteEnv; throws `forbidden` otherwise. */
export function checkUserLayer(spec: Spec): void {
  const paths: string[] = [];
  const walk = (value: unknown, prefix: string) => {
    if (USER_ALLOWED.includes(prefix)) return;
    if (isPlainObject(value) && (prefix === "" || USER_ALLOWED.some((allowed) => allowed.startsWith(`${prefix}.`)))) {
      for (const [key, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${key}` : key);
      return;
    }
    if (prefix === "customizations.hangar.schemaVersion") return;
    paths.push(prefix);
  };
  walk(spec, "");
  const first = paths[0];
  if (first) {
    throw new HangarError("forbidden", `per-user overrides may only change ${USER_ALLOWED.join(", ")}; got ${first}`, { path: first });
  }
}

export interface ResolveInput {
  defaults: Spec;
  template?: { name: string; spec: Spec } | undefined;
  repo?: Spec | undefined;
  user?: Spec | undefined;
  /** Fields the request itself sets (repo url/ref, runtimes), applied last. */
  request?: Spec | undefined;
}

export interface Resolved {
  spec: ResolvedSpec;
  specHash: string;
}

/**
 * Merge the operator default, template, repo and user layers into one spec. Providers only ever
 * see the result. Locked fields are enforced here; policy is checked separately by `checkPolicy`.
 */
export function resolveSpec(input: ResolveInput): Resolved {
  if (input.user) checkUserLayer(input.user);

  const layers: Layer[] = [{ name: "defaults", spec: input.defaults }];
  if (input.template) layers.push({ name: "template", spec: input.template.spec });
  const lockedAfter = layers.length;
  if (input.repo) layers.push({ name: "repo", spec: input.repo });
  if (input.user) layers.push({ name: "user", spec: input.user });
  if (input.request) layers.push({ name: "request", spec: input.request });

  if (input.template) {
    const locked = input.template.spec.customizations?.hangar?.locked ?? [...DEFAULT_LOCKED];
    const before = mergeLayers(layers.slice(0, lockedAfter));
    for (let i = lockedAfter; i < layers.length; i++) {
      const after = mergeLayers(layers.slice(0, i + 1));
      for (const lock of locked) {
        const path = expandLockPath(lock);
        if (canonicalJson(getPath(before, path)) !== canonicalJson(getPath(after, path))) {
          throw new HangarError(
            "locked_field",
            `${path} is locked by template ${input.template.name} and cannot be changed by ${LAYER_WORDS[layers[i]!.name]}`,
            { path },
          );
        }
      }
    }
  }

  const merged = mergeLayers(layers);
  const customizations = isPlainObject(merged.customizations) ? merged.customizations : {};
  const hangar = isPlainObject(customizations.hangar) ? { ...customizations.hangar } : {};
  // Zones are the template's to grant (with the operator defaults): later layers may only narrow them.
  const ceiling = getPath(mergeLayers(layers.slice(0, lockedAfter)), "customizations.hangar.zones") as ZoneCeiling | undefined;
  const zones = checkZoneNarrowing(ceiling && ZoneCeiling.parse(ceiling), hangar.zones === undefined ? undefined : ZoneCeiling.parse(hangar.zones));
  if (zones) hangar.zones = zones;
  else delete hangar.zones;
  delete hangar.locked;
  delete hangar.template;
  hangar.schemaVersion = 1;
  if (input.template) hangar.template = input.template.name;
  merged.customizations = { ...customizations, hangar };
  merged.workspaceFolder ??= defaultWorkspaceFolder(hangar.repo);

  if (merged.image === undefined && merged.build === undefined) {
    throw new HangarError("invalid_spec", "the resolved spec has neither image nor build", { path: "image" });
  }
  checkSecretRefs(merged as ResolvedSpec);

  const spec = merged as ResolvedSpec;
  return { spec, specHash: specHash(spec) };
}

/** `/workspaces/<repo name>` as dev containers do, so tools that name a project after its folder name it after the repo. */
export function defaultWorkspaceFolder(repo: unknown): string {
  const url = isPlainObject(repo) && typeof repo.url === "string" ? repo.url : "";
  const name = url.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).at(-1) ?? "";
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== ".." ? `/workspaces/${name}` : "/workspace";
}

const SECRET_REF = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;

/** `${secret:x}` may appear only in env maps and MCP env/headers, and every name must be declared. */
export function checkSecretRefs(spec: ResolvedSpec): void {
  const declared = new Set(spec.customizations.hangar.secrets ?? []);
  const allowedPrefixes = ["containerEnv.", "remoteEnv.", "customizations.hangar.env."];
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") {
      for (const match of value.matchAll(SECRET_REF)) {
        const inMcp = /^customizations\.hangar\.mcp\.[^.]+\.(env|headers)\./.test(path);
        if (!inMcp && !allowedPrefixes.some((prefix) => path.startsWith(prefix))) {
          throw new HangarError("invalid_spec", `secret references are not allowed at ${path}`, { path });
        }
        if (!declared.has(match[1]!)) {
          throw new HangarError("invalid_spec", `secret ${match[1]} is referenced at ${path} but not listed in customizations.hangar.secrets`, { path });
        }
      }
    } else if (Array.isArray(value)) {
      value.forEach((child, i) => walk(child, `${path}.${i}`));
    } else if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) walk(child, path ? `${path}.${key}` : key);
    }
  };
  walk(spec, "");
}

/** Every secret name a spec needs, for the provider to materialize. */
export function secretNames(spec: ResolvedSpec): string[] {
  return spec.customizations.hangar.secrets ?? [];
}
