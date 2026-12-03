import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, mock } from "bun:test";
import { WEBHOOK_EVENTS, type Webhook, type WebhookDelivery } from "@hangar/protocol";
import { createClient } from "../lib/api.ts";
import { DeliveryList, EVENT_GROUPS, PausedNotice, WebhookTable, deliveryOutcome } from "./Webhooks.tsx";

const NOW = Date.parse("2026-11-01T10:00:00Z");
const noop = () => {};
const actions = { onTest: noop, onDeliveries: noop, onRotate: noop, onToggle: noop, onRemove: noop };
const hooks: Webhook[] = [
  { id: "wh-ci", owner: "alice", url: "https://ci.example.com/hangar", events: ["env.ready", "env.failed"], description: "CI", enabled: true, createdAt: "2026-10-01T00:00:00Z", lastDelivery: { at: "2026-11-01T09:58:00Z", state: "delivered", statusCode: 204 } },
  { id: "wh-ops", owner: "platform", org: "platform", url: "https://chat.example.com/in", events: ["env.ready", "env.failed", "env.deleted", "zone.requested", "budget.exceeded"], enabled: false, createdAt: "2026-10-01T00:00:00Z", lastDelivery: { at: "2026-11-01T07:00:00Z", state: "failed", statusCode: 503 } },
  { id: "wh-new", owner: "alice", url: "https://new.example.com/", events: ["env.ready"], enabled: true, createdAt: "2026-11-01T09:00:00Z" },
];
const row = (html: string, id: string) => html.split("<tr>").find((each) => each.includes(`>${id}<`)) ?? "";

describe("webhooks page", () => {
  it("lists each webhook with its URL, events, owner, state and last delivery", () => {
    const html = renderToStaticMarkup(<WebhookTable hooks={hooks} now={NOW} {...actions} />);
    const ci = row(html, "wh-ci");
    expect(ci).toContain("https://ci.example.com/hangar");
    expect(ci).toContain("env.ready, env.failed");
    expect(ci).toContain("delivered 204");
    expect(ci).toContain(" · CI");
    expect(ci).not.toContain("Paused");

    const ops = row(html, "wh-ops");
    expect(ops).toContain("org platform");
    expect(ops).toContain("Paused");
    expect(ops).toContain("env.ready, env.failed, env.deleted +2");
    expect(ops).toContain("failed 503");

    expect(row(html, "wh-new")).toContain("No deliveries yet");
    // The secret is never part of the list.
    expect(html).not.toContain("whsec_");
  });

  it("shows who made an org's webhook, and why Hangar paused one", () => {
    const paused: Webhook = {
      ...hooks[1]!,
      id: "wh-left",
      createdBy: "bob",
      paused: { reason: "maker_left", at: "2026-11-01T08:00:00Z", message: "Paused because bob, who made it, left the org: its URL is theirs." },
    };
    const html = renderToStaticMarkup(<WebhookTable hooks={[hooks[0]!, paused]} now={NOW} {...actions} />);
    expect(row(html, "wh-left")).toContain("by bob");
    expect(row(html, "wh-left")).toContain("Paused because bob, who made it, left the org");
    expect(row(html, "wh-left")).toContain("webhook-paused");
    // A webhook someone paused themselves, or a personal one, says neither.
    expect(row(renderToStaticMarkup(<WebhookTable hooks={hooks} now={NOW} {...actions} />), "wh-ops")).not.toContain("webhook-paused");
    expect(row(html, "wh-ci")).not.toContain("by ");
  });

  it("says on the page, with no email, when Hangar paused webhooks whose deliveries kept failing", () => {
    const failing: Webhook = { ...hooks[0]!, id: "wh-gone", enabled: false, paused: { reason: "failing", at: "2026-11-01T08:00:00Z", message: "Paused because 3 events in a row could not be delivered." } };
    expect(renderToStaticMarkup(<PausedNotice hooks={hooks} />)).toBe("");
    const notice = renderToStaticMarkup(<PausedNotice hooks={[failing, hooks[1]!]} />);
    expect(notice).toContain("Hangar paused a webhook");
    expect(notice).toContain("Its deliveries kept failing.");
    expect(notice).toContain("callout-warn");
    expect(row(renderToStaticMarkup(<WebhookTable hooks={[failing]} now={NOW} {...actions} />), "wh-gone")).toContain("3 events in a row could not be delivered");
  });

  it("says until when the old secret signs too after a rotation", () => {
    const rotated: Webhook = { ...hooks[0]!, previousSecretExpiresAt: "2026-11-02T10:00:00Z" };
    expect(row(renderToStaticMarkup(<WebhookTable hooks={[rotated]} now={NOW} {...actions} />), "wh-ci")).toContain("The old secret signs too until");
    expect(row(renderToStaticMarkup(<WebhookTable hooks={hooks} now={NOW} {...actions} />), "wh-ci")).not.toContain("old secret");
  });

  it("says what each delivery came to and offers to send the events that did not arrive again, not tests", () => {
    const deliveries: WebhookDelivery[] = [
      { id: "whd-1", eventId: "evt-1", type: "env.ready", state: "delivered", attempts: 1, createdAt: "2026-11-01T09:59:00Z", lastAttemptAt: "2026-11-01T09:59:00Z", statusCode: 200, durationMs: 41 },
      { id: "whd-2", eventId: "evt-2", type: "env.failed", state: "pending", attempts: 2, createdAt: "2026-11-01T09:00:00Z", lastAttemptAt: "2026-11-01T09:30:00Z", nextAttemptAt: "2026-11-01T10:30:00Z", error: "timeout" },
      { id: "whd-3", eventId: "evt-3", type: "webhook.test", state: "failed", attempts: 1, createdAt: "2026-11-01T08:00:00Z", error: "refused" },
    ];
    const html = renderToStaticMarkup(<DeliveryList deliveries={deliveries} now={NOW} onRedeliver={noop} />);
    const items = html.split("<li").slice(1);
    expect(items[0]).toContain("delivered 200");
    expect(items[0]).toContain("41 ms");
    expect(items[0]).not.toContain("Send again");
    expect(items[1]).toContain("retrying: timed out");
    expect(items[1]).toContain("2 attempts");
    expect(items[1]).toContain("next try in 30 minutes");
    expect(items[1]).toContain("Send again");
    expect(items[2]).toContain("failed: address refused");
    expect(items[2]).not.toContain("Send again");
    expect(renderToStaticMarkup(<DeliveryList deliveries={[]} now={NOW} onRedeliver={noop} />)).toContain("No deliveries yet");
  });

  it("words outcomes as the CLI does", () => {
    expect(deliveryOutcome({ state: "delivered", statusCode: 204 })).toBe("delivered 204");
    expect(deliveryOutcome({ state: "failed", statusCode: 500, error: "status" })).toBe("failed: answered 500");
    expect(deliveryOutcome({ state: "pending", error: "no-answer" })).toBe("retrying: no answer");
    expect(deliveryOutcome({ state: "pending" })).toBe("retrying: not sent yet");
  });

  it("offers every event exactly once", () => {
    expect(EVENT_GROUPS.flatMap((group) => group.events).sort()).toEqual([...WEBHOOK_EVENTS].sort());
  });

  it("calls the webhook routes", async () => {
    const delivery = { id: "whd-1", eventId: "evt-1", type: "webhook.test", state: "delivered", attempts: 1, createdAt: "2026-11-01T09:59:00Z" };
    const fetch = mock(async () => new Response(JSON.stringify(delivery), { status: 200 }));
    const client = createClient({ fetch, token: () => "hgs_x" });
    expect(await client.webhooks.test("wh-1")).toMatchObject({ state: "delivered" });
    expect(fetch).toHaveBeenLastCalledWith("/v1/webhooks/wh-1:test", expect.objectContaining({ method: "POST" }));
    await client.webhooks.redeliver("wh-1", "whd-1");
    expect(fetch).toHaveBeenLastCalledWith("/v1/webhooks/wh-1/deliveries/whd-1:redeliver", expect.objectContaining({ method: "POST" }));
    const hook = { ...hooks[0], enabled: false };
    fetch.mockImplementation(async () => new Response(JSON.stringify(hook), { status: 200 }));
    await client.webhooks.update("wh-ci", { enabled: false });
    expect(fetch).toHaveBeenLastCalledWith("/v1/webhooks/wh-ci", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: false }) }));
  });
});
