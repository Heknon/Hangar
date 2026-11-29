import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { HangarError, OS_ECOSYSTEMS, Policy, type ResolvedVolume, type ArtifactoryEcosystems, type Ecosystem, type OperatorEnvironment, type PackageOverrides, type ResolvedSpec, type RuntimeRequest } from "@hangar/protocol";
import { joinInstructions, operatorInstructions } from "./instructions.ts";
import { parseOrThrow } from "./parse.ts";
import { CONTROL_RUNTIME } from "./runtimes.ts";
import { globAny, parseDuration, parseSize } from "./util.ts";

/** Loads policy.yaml; certificate and key fields that are not inline PEM are read as paths relative to it. */
export function loadPolicy(path: string): Policy {
  const policy = parsePolicyText(readFileSync(path, "utf8"), path);
  const read = (value: string | undefined) => (value === undefined || value.includes("-----BEGIN") ? value : readFileSync(resolve(dirname(path), value), "utf8"));
  const artifactory = policy.artifactory;
  const ecosystems = artifactory?.ecosystems;
  return {
    ...policy,
    ...(policy.ca ? { ca: read(policy.ca) } : {}),
    ...(artifactory
      ? {
          artifactory: {
            ...artifactory,
            ...(artifactory.ca ? { ca: read(artifactory.ca) } : {}),
            ecosystems: {
              ...ecosystems,
              ...(ecosystems?.apt ? { apt: { ...ecosystems.apt, ...(ecosystems.apt.signingKey ? { signingKey: read(ecosystems.apt.signingKey) } : {}) } } : {}),
              ...(ecosystems?.rpm ? { rpm: { ...ecosystems.rpm, ...(ecosystems.rpm.gpgKey ? { gpgKey: read(ecosystems.rpm.gpgKey) } : {}) } } : {}),
            },
          },
        }
      : {}),
  };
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
    // Control is in every environment: it is how Hangar itself reaches one, not a runtime policy chooses.
    if (runtime.name === CONTROL_RUNTIME) continue;
    if (!globAny(policy.runtimes.allow, runtime.name)) deny("runtimes", `runtime ${runtime.name} is not allowed by policy`);
  }

  for (const host of hangar.forges ?? []) {
    if (!globAny(policy.forges.allow, host)) deny("customizations.hangar.forges", `forge ${host} is not allowed by policy`);
  }

  // The volume and snapshot settings are policy's to describe: whatever a layer wrote there is replaced.
  delete hangar.volume;
  delete hangar.snapshots;
  if (policy.snapshots.enabled) {
    parseSize(policy.snapshots.maxSize);
    hangar.snapshots = { interval: policy.snapshots.interval, maxSize: policy.snapshots.maxSize };
  }
  if (hangar.storage !== undefined) hangar.volume = resolveVolume(hangar.storage, hangar.template, policy, context.user);

  const operator = operatorEnvironment(policy, hangar.packages);
  delete hangar.packages;
  if (operator) hangar.operator = operator;
  else delete hangar.operator;
  const joined = joinInstructions(operatorInstructions(policy), hangar.instructions);
  const instructions = hangar.zones ? [joined, zonesInstructions(hangar.zones)].filter(Boolean).join("\n\n") : joined;
  if (instructions) hangar.instructions = instructions;
  else delete hangar.instructions;

  const lifecycle = lifecycleWithin(hangar.lifecycle ?? {}, policy);
  if (Object.keys(lifecycle).length) hangar.lifecycle = lifecycle;

  const hostRequirements = clampResources(spec.hostRequirements ?? {}, policy.limits.perEnv);
  return {
    ...spec,
    ...(Object.keys(hostRequirements).length ? { hostRequirements } : {}),
    customizations: { ...spec.customizations, hangar },
  };
}

/** What agents read about zones when their template allows them. */
function zonesInstructions(ceiling: NonNullable<ResolvedSpec["customizations"]["hangar"]["zones"]>): string {
  const caps = [
    `${ceiling.max.count} zone(s)`,
    ...(ceiling.max.cpus !== undefined ? [`${ceiling.max.cpus} CPUs`] : []),
    ...(ceiling.max.memory !== undefined ? [ceiling.max.memory] : []),
    ...Object.entries(ceiling.max.units ?? {}).map(([unit, n]) => `${n} ${unit}`),
  ].join(", ");
  const kinds = ceiling.kinds ? ` (kinds: ${ceiling.kinds.join(", ")})` : "";
  return `## Zones

This environment can request zones${kinds}: a place of its own to deploy into, test against or debug in, such as a Kubernetes namespace, a Docker network for compose apps, or VMs and devices from a lab. Up to ${caps} in total. Run \`hangar-zone kinds\` to see what you may ask for here, then \`hangar-zone --help\`. Small requests are granted at once; larger ones wait for a human approver, so give a real reason.

\`hangar-zone connect <zone>\` writes what reaches the zone (a kubeconfig, SSH keys, a device address) and prints the variables to export. For kinds that hold apps, deploy with \`hangar-zone deploy <zone> <app> -f <file>\` (Kubernetes manifests, or a compose file; \`-f -\` for stdin, e.g. \`helm template … | hangar-zone deploy <zone> <app> -f -\`). Hangar is the only writer there, so it removes exactly what you deployed when you remove the app or the zone goes; your own credentials can read, follow logs, exec and port-forward, but not write. A zone in state \`checkpoint\` must be extended (\`hangar-zone extend <zone> --by 4h --reason …\`) or released before its deadline, or it is released for you. Release zones when you are done.`;
}

/** The volume a spec's `storage` names, keyed for its scope. */
function resolveVolume(name: string, template: string | undefined, policy: Policy, user: string): ResolvedVolume {
  const path = "customizations.hangar.storage";
  const volume = policy.storage[name];
  if (!volume) return deny(path, `storage volume ${name} is not defined by policy`);
  if (!volume.allow.includes("*") && !volume.allow.includes(user)) deny(path, `user ${user} may not use storage volume ${name}`);
  if (volume.scope === "template" && template === undefined) deny(path, `storage volume ${name} is shared per template, and this environment has none`);
  if (volume.size !== undefined) parseSize(volume.size);
  const key = volume.scope === "template" ? template : volume.scope === "user" ? user : undefined;
  return {
    name,
    scope: volume.scope,
    ...(key ? { key } : {}),
    ...(volume.size ? { size: volume.size } : {}),
    access: volume.access,
    ...(volume.class ? { class: volume.class } : {}),
  };
}

type Lifecycle = NonNullable<ResolvedSpec["customizations"]["hangar"]["lifecycle"]>;

/**
 * Fill the operator's defaults, clamp to the caps, keep `idleTimeout` equal to the first pause step's `idle`
 * (its shorthand), then re-check ttl > idleTimeout across layers.
 */
function lifecycleWithin(requested: Lifecycle, policy: Policy): Lifecycle {
  const out = { ...requested };
  const { defaultIdleTimeout, defaultTtl, defaultPause } = policy.lifecycle;
  const { maxIdleTimeout, maxTtl } = policy.limits.perEnv;
  if (out.idleTimeout === undefined && out.pause === undefined) {
    if (defaultPause) out.pause = defaultPause;
    else if (defaultIdleTimeout) out.idleTimeout = defaultIdleTimeout;
  }
  if (out.pause) out.idleTimeout = out.pause[0]!.idle!;
  if (defaultTtl && out.ttl === undefined) out.ttl = defaultTtl;
  if (maxIdleTimeout && (!out.idleTimeout || parseDuration(out.idleTimeout) > parseDuration(maxIdleTimeout))) out.idleTimeout = maxIdleTimeout;
  if (out.pause && out.idleTimeout !== out.pause[0]!.idle) out.pause = [{ ...out.pause[0]!, idle: out.idleTimeout }, ...out.pause.slice(1)];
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

const overrideRepos = (value: { default: string | Record<string, string> } | undefined): string[] =>
  value === undefined ? [] : typeof value.default === "string" ? [value.default] : Object.values(value.default);

/**
 * What policy gives the environment: Artifactory with each ecosystem's effective default (a template's
 * override, when allowRepos permits it), the OS package rule and the trusted CAs. Undefined when policy sets none.
 */
export function operatorEnvironment(policy: Policy, overrides: PackageOverrides | undefined): OperatorEnvironment | undefined {
  const artifactory = policy.artifactory;
  const requested = Object.entries(overrides ?? {}) as [Ecosystem, { default: string | Record<string, string> } | undefined][];
  if (requested.length && !artifactory) deny("customizations.hangar.packages", "package sources need Artifactory, which policy does not configure");
  const ecosystems: ArtifactoryEcosystems = { ...artifactory?.ecosystems };
  for (const [ecosystem, override] of requested) {
    for (const repo of overrideRepos(override)) {
      if (!globAny(artifactory!.allowRepos, repo)) deny(`customizations.hangar.packages.${ecosystem}.default`, `repository ${repo} is not allowed by policy (artifactory.allowRepos)`);
    }
    if (!override) continue;
    const base = ecosystems[ecosystem] as Record<string, unknown> | undefined;
    const value = OS_ECOSYSTEMS.includes(ecosystem)
      ? { ...base, default: { ...(base?.default as Record<string, string> | undefined), ...(override.default as Record<string, string>) } }
      : { ...base, default: override.default };
    (ecosystems as Record<string, unknown>)[ecosystem] = value;
  }
  const ca = [policy.ca, artifactory?.ca].filter((pem): pem is string => !!pem?.trim()).map((pem) => pem.trim()).join("\n");
  const out: OperatorEnvironment = {
    ...(artifactory ? { artifactory: { url: artifactory.url.replace(/\/+$/, ""), ecosystems } } : {}),
    ...(policy.osPackages === "allow" ? { osPackages: "allow" as const } : {}),
    ...(ca ? { ca: `${ca}\n` } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}
