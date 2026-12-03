import { describe, expect, it } from "bun:test";
import { PlanFeature } from "@hangar/protocol";
import { decide, ENTERPRISE_FEATURES, EVERY_PLAN, quota, standing, TEAM_FEATURES, type Payments, type Subscription } from "./plans.ts";

/** The entitlement matrix (billing.md): per plan and status, every feature, grace and the read-only downgrade. */

const NOW = new Date("2027-03-01T12:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const beta: Payments = { provider: "none", requiredFrom: undefined, graceDays: 7 };
const paid: Payments = { provider: "paddle", requiredFrom: at(-1), graceDays: 7 };
const notice: Payments = { provider: "paddle", requiredFrom: at(20), graceDays: 7 };
const sub = (extra: Partial<Subscription> = {}): Subscription => ({ status: "active", graceUntil: undefined, stateAt: at(-3), ...extra });
const PLANS = { team: { hostedStorageGbPerSeat: 25 }, personal: { hostedStorageGb: 1, webhookEndpoints: 2 } };
const GB = 1024 ** 3;

describe("the entitlement matrix", () => {
  it("names every feature once, as Team's or Enterprise's", () => {
    expect([...TEAM_FEATURES, ...ENTERPRISE_FEATURES, ...EVERY_PLAN].sort()).toEqual([...PlanFeature.options].sort());
  });

  const cases: [string, Parameters<typeof standing>[0], { plan: string; status: string }][] = [
    ["the beta, a person with no org", { payments: beta, now: NOW, enterprise: false, subscription: undefined }, { plan: "team", status: "beta" }],
    ["the beta, an org that once subscribed and canceled", { payments: beta, now: NOW, enterprise: false, subscription: sub({ status: "canceled" }) }, { plan: "team", status: "beta" }],
    ["an Enterprise agreement, payments on", { payments: paid, now: NOW, enterprise: true, subscription: undefined }, { plan: "enterprise", status: "enterprise" }],
    ["the notice period, no subscription", { payments: notice, now: NOW, enterprise: false, subscription: undefined }, { plan: "team", status: "notice" }],
    ["the notice period, a canceled one", { payments: notice, now: NOW, enterprise: false, subscription: sub({ status: "canceled" }) }, { plan: "team", status: "notice" }],
    ["the notice period, subscribed", { payments: notice, now: NOW, enterprise: false, subscription: sub() }, { plan: "team", status: "active" }],
    ["payments required, no subscription", { payments: paid, now: NOW, enterprise: false, subscription: undefined }, { plan: "personal", status: "none" }],
    ["active", { payments: paid, now: NOW, enterprise: false, subscription: sub() }, { plan: "team", status: "active" }],
    ["trialing", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "trialing" }) }, { plan: "team", status: "active" }],
    ["a failed payment, within grace", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "past_due", graceUntil: at(2) }) }, { plan: "team", status: "grace" }],
    ["a failed payment, grace over", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "past_due", graceUntil: at(-1) }) }, { plan: "personal", status: "lapsed" }],
    ["past due with no failed payment seen: grace from when it was said", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "past_due", stateAt: at(-2) }) }, { plan: "team", status: "grace" }],
    ["past due for longer than grace, none seen", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "past_due", stateAt: at(-8) }) }, { plan: "personal", status: "lapsed" }],
    ["paused", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "paused" }) }, { plan: "personal", status: "paused" }],
    ["canceled", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "canceled" }) }, { plan: "personal", status: "canceled" }],
    ["canceled with a grace still on record", { payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "canceled", graceUntil: at(3) }) }, { plan: "personal", status: "canceled" }],
    ["lapsed grace, but the notice is not over: nothing changes yet", { payments: notice, now: NOW, enterprise: false, subscription: sub({ status: "past_due", graceUntil: at(-1) }) }, { plan: "team", status: "notice" }],
  ];
  for (const [name, input, expected] of cases) {
    it(`stands: ${name}`, () => expect(standing(input)).toMatchObject(expected));
  }

  it("Team has the Team features and not Enterprise's; Personal has only what every plan has (webhooks, up to its quota); Enterprise all", () => {
    for (const feature of PlanFeature.options) {
      const everyPlan = EVERY_PLAN.has(feature);
      expect(decide({ plan: "enterprise", status: "enterprise" }, feature), feature).toEqual({ allowed: true });
      expect(decide({ plan: "team", status: "active" }, feature).allowed, feature).toBe(everyPlan || TEAM_FEATURES.has(feature));
      expect(decide({ plan: "team", status: "beta" }, feature).allowed, feature).toBe(everyPlan || TEAM_FEATURES.has(feature));
      expect(decide({ plan: "personal", status: "none" }, feature), feature).toEqual(everyPlan ? { allowed: true } : { allowed: false, reason: "plan" });
    }
    // Webhooks are Personal's too: what a lapse takes is the endpoints beyond Personal's quota (billing.md).
    expect([...EVERY_PLAN]).toEqual(["webhooks"]);
    expect(TEAM_FEATURES.has("webhooks")).toBe(false);
  });

  it("says grace ran out, rather than no plan, once a payment's grace is over (the read-only downgrade)", () => {
    const lapsed = standing({ payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "past_due", graceUntil: at(-1) }) });
    expect(decide(lapsed, "shared_envs")).toEqual({ allowed: false, reason: "grace_expired" });
    expect(decide(lapsed, "zones")).toEqual({ allowed: false, reason: "grace_expired" });
    const canceled = standing({ payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "canceled" }) });
    expect(decide(canceled, "shared_templates")).toEqual({ allowed: false, reason: "plan" });
    expect(decide(canceled, "webhooks")).toEqual({ allowed: true });
    expect(quota(canceled, "webhook_endpoints", 3, PLANS)).toBe(2);
    // Paused at the provider: Personal, and said so (not "canceled").
    const paused = standing({ payments: paid, now: NOW, enterprise: false, subscription: sub({ status: "paused" }) });
    expect(paused).toEqual({ plan: "personal", status: "paused" });
    expect(decide(paused, "zones")).toEqual({ allowed: false, reason: "plan" });
    // Paying again restores everything.
    expect(decide(standing({ payments: paid, now: NOW, enterprise: false, subscription: sub() }), "shared_envs")).toEqual({ allowed: true });
  });

  it("sets quotas: Personal 1 GB and 2 webhooks, Team 25 GB per seat pooled and unlimited webhooks, Enterprise unlimited", () => {
    expect(quota({ plan: "personal", status: "none" }, "hosted_storage_bytes", 4, PLANS)).toBe(1 * GB);
    expect(quota({ plan: "personal", status: "none" }, "webhook_endpoints", 4, PLANS)).toBe(2);
    expect(quota({ plan: "team", status: "active" }, "hosted_storage_bytes", 4, PLANS)).toBe(100 * GB);
    // In the beta each user gets the Team per-seat quota: an org of none still has one seat's.
    expect(quota({ plan: "team", status: "beta" }, "hosted_storage_bytes", 0, PLANS)).toBe(25 * GB);
    expect(quota({ plan: "team", status: "beta" }, "webhook_endpoints", 1, PLANS)).toBe(Infinity);
    expect(quota({ plan: "enterprise", status: "enterprise" }, "hosted_storage_bytes", 3, PLANS)).toBe(Infinity);
  });
});
