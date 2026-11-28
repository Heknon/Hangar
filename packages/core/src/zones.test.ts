import { describe, expect, it } from "vitest";
import type { ZoneCeiling } from "@hangar/protocol";
import { parsePolicyText } from "./policy.ts";
import { resolveSpec } from "./resolve.ts";
import { canApprove, checkZoneNarrowing, decideExtend, decideZone, type CountedZone, type ZoneContext } from "./zones.ts";

const policy = parsePolicyText(`
apiVersion: hangar/1
kind: Policy
zones:
  approvers: [platform-lead]
  rules:
    - name: payments
      match: { users: ["alice", "pay-*"], templates: [perf] }
      targets:
        - { mode: dynamic, maxPerEnv: 2, quota: { cpus: 8, memory: 16gb } }
        - { mode: fixed, namespace: payments-perf, exclusive: true }
      budget: { cpus: 20 }
      approvers: [bob]
      maxLifetime: 24h
    - name: platform
      match: { users: [carol] }
      targets: [{ mode: any }]
      approval: none
    - name: strict
      match: { users: [dave] }
      targets: [{ mode: dynamic }]
      approval: always
`);
const allowAll = parsePolicyText(`
apiVersion: hangar/1
kind: Policy
zones: { default: allow }
`);

const ceiling: ZoneCeiling = { kinds: ["namespace"], max: { cpus: 32, memory: "64gb", count: 3 } };
const zone = (over: Partial<CountedZone> = {}): CountedZone => ({ zoneId: "z-a", envId: "env-a", rule: "payments", target: { mode: "dynamic" }, size: { cpus: 4, memory: "8gb" }, ...over });
const ctx = (over: Partial<ZoneContext> = {}): ZoneContext => ({ user: "alice", template: "perf", ceiling, envZones: [], ruleZones: () => [], inNamespace: () => undefined, ...over });
const dynamic = (cpus: number, memory = "8gb", duration?: string) => ({ kind: "namespace", target: { mode: "dynamic" as const }, size: { cpus, memory }, ...(duration ? { duration } : {}) });

describe("zone decisions", () => {
  it("grants within the target's quota, with the rule's lifetime as the checkpoint", () => {
    expect(decideZone(policy, ctx(), dynamic(4))).toMatchObject({ decision: "grant", rule: { name: "payments" }, expiresIn: "24h" });
  });

  it("sends growth past the quota, the per-env count, the budget or the lifetime to the rule's and policy's approvers", () => {
    expect(decideZone(policy, ctx(), dynamic(12))).toMatchObject({ decision: "approve", exceeds: "12 CPUs is over the 8 granted without approval", approvers: ["bob", "platform-lead"] });
    expect(decideZone(policy, ctx({ envZones: [zone(), zone({ zoneId: "z-b" })] }), dynamic(2))).toMatchObject({ decision: "approve", exceeds: expect.stringContaining("3 zones of this target is over the 2 per environment") });
    expect(decideZone(policy, ctx({ ruleZones: () => [zone({ size: { cpus: 18, memory: "8gb" } })] }), dynamic(4))).toMatchObject({ decision: "approve", exceeds: expect.stringContaining("22 of its 20 CPU budget") });
    // Long work declared up front is approved before it starts, not cut off later.
    expect(decideZone(policy, ctx(), dynamic(4, "8gb", "30h"))).toMatchObject({ decision: "approve", exceeds: expect.stringContaining("30h is longer than the 24h"), expiresIn: "30h" });
  });

  it("the template's ceiling is hard: past it is denied, not approved", () => {
    expect(decideZone(policy, ctx({ ceiling: undefined, template: "dev" }), dynamic(1))).toMatchObject({ decision: "deny", code: "policy_denied", reason: "this environment's template (dev) does not allow zones" });
    expect(decideZone(policy, ctx(), dynamic(40))).toMatchObject({ decision: "deny", code: "quota_exceeded", reason: expect.stringContaining("template's ceiling") });
    expect(decideZone(policy, ctx({ envZones: [zone(), zone(), zone()] }), dynamic(1))).toMatchObject({ decision: "deny", code: "quota_exceeded" });
  });

  it("default deny: no matching rule, or a target the rule does not list, is refused", () => {
    expect(decideZone(policy, ctx({ user: "mallory" }), dynamic(1))).toMatchObject({ decision: "deny", reason: "no zone rule in policy matches user mallory and template perf" });
    expect(decideZone(policy, ctx({ template: "dev" }), dynamic(1))).toMatchObject({ decision: "deny", code: "policy_denied" });
    expect(decideZone(policy, ctx(), { kind: "namespace", target: { mode: "fixed", namespace: "prod" }, size: { cpus: 1, memory: "1gb" } })).toMatchObject({
      decision: "deny",
      reason: "zone rule payments does not allow namespace prod",
    });
  });

  it("an exclusive fixed namespace takes one zone at a time", () => {
    const fixed = { kind: "namespace", target: { mode: "fixed" as const, namespace: "payments-perf" }, size: { cpus: 2, memory: "4gb" } };
    expect(decideZone(policy, ctx(), fixed)).toMatchObject({ decision: "grant" });
    expect(decideZone(policy, ctx({ inNamespace: () => zone({ zoneId: "z-other", envId: "env-b" }) }), fixed)).toMatchObject({
      decision: "deny",
      code: "conflict",
      reason: "namespace payments-perf takes one zone at a time, and zone z-other (environment env-b) has it",
    });
  });

  it("approval: none denies past the limits; always asks every time; default allow allows all", () => {
    expect(decideZone(policy, ctx({ user: "carol", template: "x" }), { kind: "namespace", target: { mode: "fixed", namespace: "anything" }, size: { cpus: 2, memory: "1gb" } })).toMatchObject({ decision: "grant", rule: { name: "platform" } });
    expect(decideZone(policy, ctx({ user: "carol", template: "x", envZones: [zone({ rule: "platform" }), zone({ rule: "platform" })] }), dynamic(1))).toMatchObject({ decision: "grant" });
    expect(decideZone(policy, ctx({ user: "dave", template: "x" }), dynamic(1))).toMatchObject({ decision: "approve", exceeds: "rule strict approves every zone" });
    expect(decideZone(allowAll, ctx({ user: "anyone", template: undefined }), dynamic(30))).toMatchObject({ decision: "grant", rule: { name: "default" } });
  });

  it("extending: within maxLifetime from creation is granted, past it approved", () => {
    const created = "2026-11-01T00:00:00.000Z";
    expect(decideExtend(policy, "payments", created, "2026-11-01T20:00:00.000Z")).toMatchObject({ decision: "grant" });
    expect(decideExtend(policy, "payments", created, "2026-11-02T06:00:00.000Z")).toMatchObject({ decision: "approve", exceeds: "a lifetime of 30h is longer than the 24h granted without approval" });
    expect(decideExtend(policy, "gone", created, "2026-11-02T06:00:00.000Z")).toMatchObject({ decision: "deny" });
  });

  it("approvers: the rule's, policy's, and admins", () => {
    expect(canApprove(policy, "payments", "bob", false)).toBe(true);
    expect(canApprove(policy, "payments", "platform-lead", false)).toBe(true);
    expect(canApprove(policy, "payments", "eve", false)).toBe(false);
    expect(canApprove(policy, "payments", "eve", true)).toBe(true);
  });
});

describe("zones in resolution", () => {
  const resolve = (template: object | undefined, repo?: object) =>
    resolveSpec({
      defaults: { image: "img" },
      ...(template ? { template: { name: "perf", spec: { customizations: { hangar: { zones: template } } } } } : {}),
      ...(repo ? { repo: { customizations: { hangar: { zones: repo } } } } : {}),
    } as Parameters<typeof resolveSpec>[0]).spec.customizations.hangar.zones;

  it("come from the template; later layers can only narrow them", () => {
    expect(resolve({ max: { cpus: 16, memory: "32gb", count: 2 } })).toEqual({ kinds: ["namespace", "compose"], max: { cpus: 16, memory: "32gb", count: 2 } });
    expect(resolve({ max: { cpus: 16, memory: "32gb", count: 2 } }, { max: { cpus: 4, memory: "8gb", count: 1 } })).toEqual({ kinds: ["namespace", "compose"], max: { cpus: 4, memory: "8gb", count: 1 } });
    expect(() => resolve({ max: { cpus: 16, memory: "32gb", count: 2 } }, { max: { cpus: 64, memory: "32gb", count: 2 } })).toThrow(/can only narrow its zones/);
    expect(() => resolve(undefined, { max: { cpus: 1, memory: "1gb" } })).toThrow(/zones come from the template/);
    expect(resolve(undefined)).toBeUndefined();
    expect(checkZoneNarrowing(undefined, undefined)).toBeUndefined();
  });
});
