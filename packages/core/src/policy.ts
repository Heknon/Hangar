import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { HangarError, Policy, type ResolvedSpec, type RuntimeRequest } from "@hangar/protocol";
import { parseOrThrow } from "./parse.ts";
import { globAny, parseDuration, parseSize } from "./util.ts";

export function loadPolicy(path: string): Policy {
  return parsePolicyText(readFileSync(path, "utf8"), path);
}

export function parsePolicyText(text: string, source = "policy.yaml"): Policy {
  return parseOrThrow(Policy, parseYaml(text), source);
}

/** A permissive policy for local, single-user setups. */
export function permissivePolicy(): Policy {
  return Policy.parse({
    apiVersion: "hangar/1",
    kind: "Policy",
    images: { allow: ["**"] },
    features: { allow: ["**"] },
    networkProfiles: { open: { egress: ["**"], default: true } },
    mcp: { allowHttp: ["**"], allowStdio: ["**"] },
    skills: { allow: ["**"] },
  });
}

const deny = (path: string, message: string): never => {
  throw new HangarError("policy_denied", message, { path });
};

export function defaultNetworkProfile(policy: Policy): string | undefined {
  const entries = Object.entries(policy.networkProfiles);
  return (entries.find(([, profile]) => profile.default) ?? entries[0])?.[0];
}

/** stdio MCP commands must be absolute paths, or a pinned `uvx`/`npx` package. Returns the identity policy matches. */
export function stdioIdentity(command: string, args: readonly string[] = []): string {
  if (command.startsWith("/")) return command;
  if (command === "uvx" || command === "npx") {
    const pkg = args.find((arg) => !arg.startsWith("-"));
    if (!pkg) throw new HangarError("invalid_spec", `${command} needs a package argument`);
    const pinned = command === "uvx" ? /^[^=<>@]+==[\w.]+$/.test(pkg) || /^[^@]+@[\w.]+$/.test(pkg) : /^(@[^/]+\/)?[^@]+@\d[\w.-]*$/.test(pkg);
    if (!pinned) throw new HangarError("policy_denied", `${command} package ${pkg} is not pinned to a version`);
    const name = command === "uvx" ? pkg.split(/==|@/)[0]! : pkg.replace(/@[^@]+$/, "");
    return `${command}:${name}`;
  }
  throw new HangarError("policy_denied", `stdio command ${command} must be an absolute path or a pinned uvx/npx package`);
}

/** Skill refs must be pinned: an OCI tag or digest, or a git tag-like ref. Branch names are refused. */
export function checkSkillRef(source: string): void {
  if (source.startsWith("oci://")) {
    if (!/[:@][^/]+$/.test(source.slice("oci://".length))) deny("skills", `skill ${source} must name a tag or digest`);
  } else if (source.startsWith("git+")) {
    const ref = source.split("#")[1]?.split("/")[0];
    if (!ref || !/^(v?\d[\w.-]*|[0-9a-f]{40})$/.test(ref)) deny("skills", `skill ${source} must pin a tag or commit, not a branch`);
  } else if (!source.startsWith("file://")) {
    deny("skills", `skill source ${source} must be oci://, git+https:// or file://`);
  }
}

export interface PolicyContext {
  user: string;
  runtimes: readonly RuntimeRequest[];
}

/**
 * Check a resolved spec against policy. Default deny: anything not matched by an allow rule fails
 * with `policy_denied` and its path. Returns the spec with policy-derived values filled in
 * (default network profile, clamped resources).
 */
export function checkPolicy(spec: ResolvedSpec, policy: Policy, context: PolicyContext): ResolvedSpec {
  const hangar = { ...spec.customizations.hangar };

  if (spec.image !== undefined && !globAny(policy.images.allow, spec.image)) {
    deny("image", `image ${spec.image} is not allowed by policy`);
  }
  for (const feature of Object.keys(spec.features ?? {})) {
    if (!globAny(policy.features.allow, feature)) deny(`features.${feature}`, `feature ${feature} is not allowed by policy`);
  }
  if (hangar.repo && !globAny(policy.repos.allow, hangar.repo.url)) {
    deny("customizations.hangar.repo.url", `repo ${hangar.repo.url} is not allowed by policy`);
  }

  hangar.network ??= defaultNetworkProfile(policy);
  if (hangar.network === undefined || !(hangar.network in policy.networkProfiles)) {
    deny("customizations.hangar.network", `network profile ${hangar.network ?? "(none)"} is not defined by policy`);
  }

  for (const name of hangar.secrets ?? []) {
    const secret = policy.secrets[name];
    if (!secret) deny("customizations.hangar.secrets", `secret ${name} is not defined by policy`);
    else if (!secret.allow.includes("*") && !secret.allow.includes(context.user)) {
      deny("customizations.hangar.secrets", `user ${context.user} may not use secret ${name}`);
    }
  }

  for (const [name, server] of Object.entries(hangar.mcp ?? {})) {
    if (!server) continue;
    const path = `customizations.hangar.mcp.${name}`;
    if (server.type === "http") {
      if (!globAny(policy.mcp.allowHttp, server.url)) deny(path, `MCP server ${name} (${server.url}) is not allowed by policy`);
    } else {
      const identity = stdioIdentity(server.command, server.args);
      if (!globAny(policy.mcp.allowStdio, identity)) deny(path, `MCP command ${identity} is not allowed by policy`);
    }
  }

  for (const skill of hangar.skills ?? []) {
    checkSkillRef(skill);
    if (!globAny(policy.skills.allow, skill.replace(/[#@:][^/]*$/, "")) && !globAny(policy.skills.allow, skill)) {
      deny("customizations.hangar.skills", `skill ${skill} is not allowed by policy`);
    }
  }

  for (const runtime of context.runtimes) {
    if (!globAny(policy.runtimes.allow, runtime.name)) deny("runtimes", `runtime ${runtime.name} is not allowed by policy`);
  }

  for (const host of hangar.forges ?? []) {
    if (!globAny(policy.forges.allow, host)) deny("customizations.hangar.forges", `forge ${host} is not allowed by policy`);
  }

  const lifecycle = lifecycleWithin(hangar.lifecycle ?? {}, policy);
  if (Object.keys(lifecycle).length) hangar.lifecycle = lifecycle;

  const hostRequirements = clampResources(spec.hostRequirements ?? {}, policy.limits.perEnv);
  return {
    ...spec,
    ...(Object.keys(hostRequirements).length ? { hostRequirements } : {}),
    customizations: { ...spec.customizations, hangar },
  };
}

type Lifecycle = NonNullable<ResolvedSpec["customizations"]["hangar"]["lifecycle"]>;

/** Fill the operator's default durations, clamp to the caps, then re-check ttl > idleTimeout across layers. */
function lifecycleWithin(requested: Lifecycle, policy: Policy): Lifecycle {
  const out = { ...requested };
  const { defaultIdleTimeout, defaultTtl } = policy.lifecycle;
  const { maxIdleTimeout, maxTtl } = policy.limits.perEnv;
  if (defaultIdleTimeout && out.idleTimeout === undefined) out.idleTimeout = defaultIdleTimeout;
  if (defaultTtl && out.ttl === undefined) out.ttl = defaultTtl;
  if (maxIdleTimeout && (!out.idleTimeout || parseDuration(out.idleTimeout) > parseDuration(maxIdleTimeout))) out.idleTimeout = maxIdleTimeout;
  if (maxTtl && (!out.ttl || parseDuration(out.ttl) > parseDuration(maxTtl))) out.ttl = maxTtl;
  if (out.idleTimeout && out.ttl && parseDuration(out.ttl) <= parseDuration(out.idleTimeout)) {
    throw new HangarError("invalid_spec", `lifecycle.ttl (${out.ttl}) must be longer than lifecycle.idleTimeout (${out.idleTimeout})`, {
      path: "customizations.hangar.lifecycle.ttl",
    });
  }
  return out;
}

function clampResources(
  requested: NonNullable<ResolvedSpec["hostRequirements"]>,
  limits: Policy["limits"]["perEnv"],
): NonNullable<ResolvedSpec["hostRequirements"]> {
  const out = { ...requested };
  if (limits.cpus !== undefined && (out.cpus ?? 0) > limits.cpus) out.cpus = limits.cpus;
  for (const key of ["memory", "storage"] as const) {
    const limit = limits[key];
    const value = out[key];
    if (limit !== undefined && value !== undefined && parseSize(value) > parseSize(limit)) out[key] = limit;
  }
  return out;
}
