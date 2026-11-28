import { durationMs, HangarError, type Policy, type ZoneCeiling, type ZonePolicyTarget, type ZoneRule, type ZoneSize, type ZoneTarget } from "@hangar/protocol";
import { globAny, parseSize } from "./util.ts";

/** A zone counted against limits: the environment's own, a rule's budget, or a fixed namespace. */
export interface CountedZone {
  zoneId: string;
  envId: string;
  rule: string;
  target: ZoneTarget;
  size: ZoneSize;
}

export interface ZoneContext {
  user: string;
  template: string | undefined;
  /** The resolved spec's `customizations.hangar.zones`. */
  ceiling: ZoneCeiling | undefined;
  /** The environment's live zones, the one being changed excluded. */
  envZones: CountedZone[];
  /** Every live zone a rule granted, the one being changed excluded. */
  ruleZones: (rule: string) => CountedZone[];
  /** A live zone already in this fixed namespace, the one being changed excluded. */
  inNamespace: (namespace: string) => CountedZone | undefined;
}

export interface ZoneAsk {
  kind: string;
  target: ZoneTarget;
  size: ZoneSize;
  duration?: string | undefined;
}

export type ZoneDecision =
  | { decision: "grant"; rule: ZoneRule; target?: ZonePolicyTarget; expiresIn?: string | undefined }
  | { decision: "approve"; rule: ZoneRule; target?: ZonePolicyTarget; exceeds: string; approvers: string[]; expiresIn?: string | undefined }
  | { decision: "deny"; code: "policy_denied" | "quota_exceeded" | "conflict"; reason: string; path?: string };

/** Policy's `default: allow`: one rule that allows everything, granted without asking. */
const ALLOW_ALL: ZoneRule = {
  name: "default",
  match: {},
  targets: [{ mode: "any", maxPerEnv: 4 }],
  budget: {},
  approval: "none",
  approvers: [],
  ownerMayApprove: false,
  onMaxLifetime: { agentResponse: "15m", approvalResponse: "4h" },
};

export function matchZoneRule(policy: Policy, user: string, template: string | undefined): ZoneRule | undefined {
  const rule = policy.zones.rules.find(
    (r) => (!r.match.users || globAny(r.match.users, user)) && (!r.match.templates || (template !== undefined && globAny(r.match.templates, template))),
  );
  return rule ?? (policy.zones.default === "allow" ? ALLOW_ALL : undefined);
}

export function zoneRuleByName(policy: Policy, name: string): ZoneRule | undefined {
  return policy.zones.rules.find((r) => r.name === name) ?? (name === "default" && policy.zones.default === "allow" ? ALLOW_ALL : undefined);
}

/** A size as numbers per dimension: `cpus`, `memory` (bytes), `pods`, and one per unit. Absent dimensions are absent. */
type Dims = Record<string, number>;
type Limit = { cpus?: number | undefined; memory?: string | undefined; pods?: number | undefined; units?: Record<string, number> | undefined };

export function sizeDims(size: Limit): Dims {
  const out: Dims = {};
  if (size.cpus !== undefined) out.cpus = size.cpus;
  if (size.memory !== undefined) out.memory = parseSize(size.memory);
  if (size.pods !== undefined) out.pods = size.pods;
  for (const [unit, n] of Object.entries(size.units ?? {})) out[unit] = n;
  return out;
}

const totals = (zones: readonly { size: ZoneSize }[]): Dims => {
  const out: Dims = {};
  for (const z of zones) for (const [k, v] of Object.entries(sizeDims(z.size))) out[k] = (out[k] ?? 0) + v;
  return out;
};

/** `16gb` → `16 GB`, for messages people read. */
const human = (size: string) => size.replace(/^(\d+(?:\.\d+)?)\s*(kb|mb|gb|tb)$/i, (_, n: string, u: string) => `${n} ${u.toUpperCase()}`);

/** One dimension's amount, for messages: `4 CPUs`, `16 GB`, `2 devices`. */
function amount(dim: string, n: number, raw?: string): string {
  if (dim === "cpus") return `${n} CPUs`;
  if (dim === "memory") return raw ? human(raw) : `${Math.ceil(n / 1e9)} GB`;
  if (dim === "pods") return `${n} pod${n === 1 ? "" : "s"}`;
  return `${n} ${n === 1 ? dim.replace(/s$/, "") : dim}`;
}

/** The dimensions where `have` goes over `limit`; a dimension the limit leaves out is not limited. */
function over(have: Dims, limit: Limit): { dim: string; have: number; limit: number; raw?: string }[] {
  const lim = sizeDims(limit);
  return Object.entries(lim)
    .filter(([dim, max]) => (have[dim] ?? 0) > max)
    .map(([dim, max]) => ({ dim, have: have[dim] ?? 0, limit: max, ...(dim === "memory" && limit.memory ? { raw: limit.memory } : {}) }));
}

/** Everything a limit names, in words: `2 zone(s), 4 CPUs and 16 GB`. */
function limitText(limit: Limit, count?: number): string {
  const parts = [...(count !== undefined ? [`${count} zone(s)`] : []), ...Object.entries(sizeDims(limit)).map(([d, n]) => amount(d, n, d === "memory" ? limit.memory : undefined))];
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "nothing");
}

const describe = (target: ZoneTarget) => (target.mode === "dynamic" ? "a dynamic namespace" : `namespace ${target.namespace}`);

/** The rule's target for this ask: its mode (and namespace) and its kinds must fit. */
export function targetFor(rule: ZoneRule, target: ZoneTarget, kind: string): ZonePolicyTarget | undefined {
  const targets = rule.targets.filter((t) => !t.kinds || t.kinds.includes(kind));
  if (target.mode === "dynamic") return targets.find((t) => t.mode === "dynamic") ?? targets.find((t) => t.mode === "any");
  return targets.find((t) => t.mode === "fixed" && t.namespace === target.namespace) ?? targets.find((t) => t.mode === "any");
}

const sameTarget = (a: ZoneTarget, b: ZoneTarget) => a.mode === b.mode && (a.mode === "dynamic" || (b.mode === "fixed" && a.namespace === b.namespace));

/**
 * Whether a zone request (or a resize, with the zone itself left out of `ctx`) is granted, needs an
 * approver, or is denied. The template is a hard ceiling; policy's limits are where approval starts.
 */
export function decideZone(policy: Policy, ctx: ZoneContext, ask: ZoneAsk): ZoneDecision {
  const path = "customizations.hangar.zones";
  if (!ctx.ceiling) return { decision: "deny", code: "policy_denied", reason: `this environment's template${ctx.template ? ` (${ctx.template})` : ""} does not allow zones`, path };
  const kinds = ctx.ceiling.kinds;
  if (kinds && !kinds.includes(ask.kind)) return { decision: "deny", code: "policy_denied", reason: `the template allows zones of kind ${kinds.join(", ")}, not ${ask.kind}`, path };

  const env = totals([...ctx.envZones, { size: ask.size }]);
  const max = ctx.ceiling.max;
  const count = ctx.envZones.length + 1;
  const past = over(env, max);
  if (count > max.count || past.length) {
    const would = [`${count} zone(s)`, ...past.map((p) => amount(p.dim, p.have))].join(", ");
    return { decision: "deny", code: "quota_exceeded", reason: `beyond the template's ceiling of ${limitText(max, max.count)} for this environment (it would have ${would})`, path };
  }

  const rule = matchZoneRule(policy, ctx.user, ctx.template);
  if (!rule) return { decision: "deny", code: "policy_denied", reason: `no zone rule in policy matches user ${ctx.user}${ctx.template ? ` and template ${ctx.template}` : ""}` };
  const target = targetFor(rule, ask.target, ask.kind);
  if (!target) return { decision: "deny", code: "policy_denied", reason: `zone rule ${rule.name} does not allow ${describe(ask.target)} for ${ask.kind} zones` };

  if (ask.target.mode === "fixed") {
    const exclusive = target.mode === "fixed" ? target.exclusive : true;
    const busy = ctx.inNamespace(ask.target.namespace);
    if (exclusive && busy) return { decision: "deny", code: "conflict", reason: `namespace ${ask.target.namespace} takes one zone at a time, and zone ${busy.zoneId} (environment ${busy.envId}) has it` };
  }

  const exceeds: string[] = [];
  const quota = target.quota;
  if (quota) {
    const asked = sizeDims(ask.size);
    // A pod limit left out of the ask is unlimited, which is over any pod quota.
    if (quota.pods !== undefined && asked.pods === undefined) exceeds.push(`unlimited pods is over the ${quota.pods} granted without approval`);
    for (const p of over(asked, quota)) exceeds.push(`${amount(p.dim, p.have, p.dim === "memory" ? ask.size.memory : undefined)} is over the ${amount(p.dim, p.limit, p.raw)} granted without approval`);
  }
  const sameKind = ctx.envZones.filter((z) => sameTarget(z.target, ask.target) || (target.mode === "any" && z.rule === rule.name)).length + 1;
  if (sameKind > target.maxPerEnv) exceeds.push(`${sameKind} zones of this target is over the ${target.maxPerEnv} per environment`);
  const ruleZones = ctx.ruleZones(rule.name);
  const team = totals([...ruleZones, { size: ask.size }]);
  const budget = rule.budget;
  for (const p of over(team, budget)) exceeds.push(`rule ${rule.name}'s zones would use ${amount(p.dim, p.have)} of its ${amount(p.dim, p.limit, p.raw)} budget`);
  if (budget.count !== undefined && ruleZones.length + 1 > budget.count) exceeds.push(`rule ${rule.name} would have ${ruleZones.length + 1} of its ${budget.count} zones`);
  if (ask.duration && rule.maxLifetime && durationMs(ask.duration) > durationMs(rule.maxLifetime)) exceeds.push(`${ask.duration} is longer than the ${rule.maxLifetime} lifetime granted without approval`);

  const expiresIn = ask.duration ?? rule.maxLifetime;
  const approvers = [...new Set([...rule.approvers, ...policy.zones.approvers])];
  const life = expiresIn ? { expiresIn } : {};
  if (rule.approval === "always") return { decision: "approve", rule, target, exceeds: exceeds.join("; ") || `rule ${rule.name} approves every zone`, approvers, ...life };
  if (!exceeds.length) return { decision: "grant", rule, target, ...life };
  if (rule.approval === "none") return { decision: "deny", code: "quota_exceeded", reason: exceeds.join("; ") };
  return { decision: "approve", rule, target, exceeds: exceeds.join("; "), approvers, ...life };
}

/** Moving a zone's checkpoint to `until`: within the rule's maxLifetime (from creation) it is granted, past it approved, or denied. */
export function decideExtend(policy: Policy, ruleName: string, createdAt: string, until: string): ZoneDecision {
  const rule = zoneRuleByName(policy, ruleName);
  if (!rule) return { decision: "deny", code: "policy_denied", reason: `zone rule ${ruleName} is no longer in policy` };
  if (!rule.maxLifetime) return { decision: "grant", rule };
  const asked = Date.parse(until) - Date.parse(createdAt);
  if (asked <= durationMs(rule.maxLifetime)) return { decision: "grant", rule };
  const exceeds = `a lifetime of ${Math.ceil(asked / 3_600_000)}h is longer than the ${rule.maxLifetime} granted without approval`;
  if (rule.approval === "none") return { decision: "deny", code: "quota_exceeded", reason: exceeds };
  return { decision: "approve", rule, exceeds, approvers: [...new Set([...rule.approvers, ...policy.zones.approvers])] };
}

/**
 * May this user decide this request? Admins always may; the environment's owner only where the rule
 * says `ownerMayApprove`; anyone else when they are one of the rule's (or policy's) approvers.
 */
export function mayDecide(policy: Policy, request: { rule: string; owner: string }, user: string, admin: boolean): boolean {
  if (admin) return true;
  if (request.owner === user) return zoneRuleByName(policy, request.rule)?.ownerMayApprove === true;
  return canApprove(policy, request.rule, user, false);
}

/** May this user approve requests under this rule? Admins always may. */
export function canApprove(policy: Policy, ruleName: string, user: string, admin: boolean): boolean {
  if (admin) return true;
  const rule = zoneRuleByName(policy, ruleName);
  return globAny([...(rule?.approvers ?? []), ...policy.zones.approvers], user);
}

/**
 * Zones come from the template: a repo, user or request layer can narrow its ceiling (fewer kinds, lower
 * maxima) but never widen it, and a template without zones gives none.
 */
export function checkZoneNarrowing(templateCeiling: ZoneCeiling | undefined, resolved: ZoneCeiling | undefined): ZoneCeiling | undefined {
  if (!resolved) return undefined;
  const path = "customizations.hangar.zones";
  if (!templateCeiling) throw new HangarError("locked_field", "zones come from the template: this one allows none, and another layer cannot add them", { path });
  const outer = sizeDims(templateCeiling.max);
  const inner = sizeDims(resolved.max);
  const wider =
    (templateCeiling.kinds !== undefined && (resolved.kinds === undefined || resolved.kinds.some((k) => !templateCeiling.kinds!.includes(k)))) ||
    // Every dimension the template caps stays capped, at most as high.
    Object.entries(outer).some(([dim, max]) => inner[dim] === undefined || inner[dim]! > max) ||
    resolved.max.count > templateCeiling.max.count;
  if (wider) throw new HangarError("locked_field", "a layer after the template can only narrow its zones (fewer kinds, lower maxima)", { path });
  return resolved;
}
