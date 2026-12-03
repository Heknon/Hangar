import { z } from "zod";
import { Webhook, WebhookCreated, WebhookDelivery, WEBHOOK_EVENTS } from "@hangar/protocol";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { age, fields, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName } from "./common.ts";

const hookPath = (id: string, suffix = "") => `/v1/webhooks/${encodeURIComponent(id)}${suffix}`;
const Webhooks = z.object({ items: z.array(Webhook.loose()) });
const Deliveries = z.object({ items: z.array(WebhookDelivery.loose()) });

/** `--events a,b --events c` into a list, each one an event Hangar sends. */
function events(values: string[] | undefined, usage: string): string[] {
  const list = (values ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  if (!list.length) throw new UsageError("missing --events (env.ready, env.failed, ...)", usage);
  const unknown = list.filter((event) => !(WEBHOOK_EVENTS as readonly string[]).includes(event));
  if (unknown.length) throw new UsageError(`${unknown.join(", ")} ${unknown.length === 1 ? "is not an event" : "are not events"}; the events are ${WEBHOOK_EVENTS.join(", ")}`, usage);
  return [...new Set(list)];
}

/** What a delivery came to, in a few words. */
function outcome(delivery: z.infer<typeof WebhookDelivery>): string {
  const status = delivery.statusCode ? ` ${delivery.statusCode}` : "";
  if (delivery.state === "delivered") return `delivered${status}`;
  const why = delivery.error === "status" ? `answered${status}` : delivery.error === "refused" ? "address refused" : delivery.error === "timeout" ? "timed out" : delivery.error === "no-answer" ? "no answer" : "not sent yet";
  return delivery.state === "failed" ? `failed: ${why}` : `retrying: ${why}`;
}

/** Words wrapped to `width` columns, each line indented. */
function wrap(text: string, width: number, indent: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) (lines.push(line), (line = ""));
    line = line ? `${line} ${word}` : word;
  }
  return [...lines, line].map((each) => `${indent}${each}`).join("\n");
}

const addUsage = `usage: hangar webhook add <url> --events <event,...> [options]

Send events to a URL. Each delivery is signed with the webhook's secret
(printed once, now) and retried with backoff for about a day.

  --events <list>         comma-separated and repeatable; the events are
                          listed below
  --org <slug>            the org's webhook (its admins manage it, it gets the
                          org's events) instead of yours
  --description <text>    a note for whoever manages it
  --json                  print the webhook, its secret included

Events:
${wrap(WEBHOOK_EVENTS.join(", "), 76, "  ")}
`;

async function add(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { events: { type: "string", multiple: true }, org: { type: "string" }, description: { type: "string" }, json: { type: "boolean" } },
    addUsage,
  );
  const [url] = positionals(rest, ["url"], addUsage);
  const body = {
    url,
    events: events(values.events, addUsage),
    ...(values.org ? { org: values.org } : {}),
    ...(values.description ? { description: values.description } : {}),
  };
  const hook = await clientFor(ctx).json(WebhookCreated.loose(), "POST", "/v1/webhooks", { body });
  if (values.json) ctx.out(json(hook));
  else {
    ctx.out(
      `webhook ${hook.id} sends ${hook.events.join(", ")} to ${hook.url}\n` +
        `secret ${hook.secret}\n` +
        `This secret is shown once. Your receiver checks X-Hangar-Signature with it.\n` +
        next(`hangar webhook test ${hook.id}`),
    );
  }
  return 0;
}

const listUsage = `usage: hangar webhook list [--json]

Your webhooks, and those of the orgs you administer, with how each one's
latest delivery went.
`;

async function list(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, listUsage);
  positionals(rest, [], listUsage);
  const { items } = await clientFor(ctx).json(Webhooks, "GET", "/v1/webhooks");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`you have no webhooks\n${next("hangar webhook add <url> --events env.ready,env.failed")}`);
  else {
    ctx.out(
      table(
        ["id", "owner", "url", "events", "last delivery"],
        items.map((hook) => [
          hook.id,
          hook.org ? `org ${hook.org}` : hook.owner,
          hook.url,
          hook.enabled ? hook.events.join(",") : `paused (${hook.events.join(",")})`,
          hook.lastDelivery ? `${hook.lastDelivery.state}${hook.lastDelivery.statusCode ? ` ${hook.lastDelivery.statusCode}` : ""}, ${age(hook.lastDelivery.at)} ago` : "-",
        ]),
      ),
    );
  }
  return 0;
}

const testUsage = `usage: hangar webhook test <id> [--json]

Send a webhook.test event now, once, and print what the receiver answered.
Exits 1 when it was not delivered.
`;

async function test(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, testUsage);
  const [id] = positionals(rest, ["id"], testUsage);
  const delivery = await clientFor(ctx).json(WebhookDelivery.loose(), "POST", hookPath(id!, ":test"), { body: {} });
  const ok = delivery.state === "delivered";
  if (values.json) ctx.out(json(delivery));
  else {
    ctx.out(
      fields([
        ["delivery", delivery.id],
        ["result", outcome(delivery)],
        ["took", delivery.durationMs === undefined ? undefined : `${delivery.durationMs} ms`],
      ]) + (ok ? "" : next(delivery.error === "refused" ? "the URL must be a public address" : `check the receiver, then hangar webhook test ${id}`)),
    );
  }
  return ok ? 0 : 1;
}

const deliveriesUsage = `usage: hangar webhook deliveries <id> [--json]

A webhook's recent deliveries, newest first: each event, its attempts, and
how the last one went. Kept for 30 days.
`;

async function deliveries(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, deliveriesUsage);
  const [id] = positionals(rest, ["id"], deliveriesUsage);
  const { items } = await clientFor(ctx).json(Deliveries, "GET", hookPath(id!, "/deliveries"));
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`${id} has no deliveries yet\n${next(`hangar webhook test ${id}`)}`);
  else {
    ctx.out(table(["delivery", "event", "attempts", "result", "when"], items.map((each) => [each.id, each.type, String(each.attempts), outcome(each), `${age(each.lastAttemptAt ?? each.createdAt)} ago`])));
    // An event's delivery is sent again; a test is not (the broker refuses), a new one is sent instead.
    const stuck = items.find((each) => each.state !== "delivered" && each.type !== "webhook.test");
    if (stuck) ctx.out(next(`hangar webhook redeliver ${id} ${stuck.id}`));
    else if (items[0]?.state === "failed") ctx.out(next(`hangar webhook test ${id}`));
  }
  return 0;
}

const redeliverUsage = `usage: hangar webhook redeliver <id> <delivery> [--json]

Send a failed or waiting delivery again now. Exits 1 when it was not
delivered (a waiting one keeps retrying).
`;

async function redeliver(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, redeliverUsage);
  const [id, delivery] = positionals(rest, ["id", "delivery"], redeliverUsage);
  const sent = await clientFor(ctx).json(WebhookDelivery.loose(), "POST", hookPath(id!, `/deliveries/${encodeURIComponent(delivery!)}:redeliver`), { body: {} });
  ctx.out(values.json ? json(sent) : `${sent.id} ${outcome(sent)}\n`);
  return sent.state === "delivered" ? 0 : 1;
}

const rotateUsage = `usage: hangar webhook rotate <id> [--json]

Replace the webhook's signing secret. Deliveries from now on are signed with
the new one, printed once; give it to your receiver first.
`;

async function rotate(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, rotateUsage);
  const [id] = positionals(rest, ["id"], rotateUsage);
  const hook = await clientFor(ctx).json(WebhookCreated.loose(), "POST", hookPath(id!, ":rotate"), { body: {} });
  ctx.out(values.json ? json(hook) : `secret ${hook.secret}\nThis secret is shown once. Deliveries are signed with it from now on.\n`);
  return 0;
}

const removeUsage = `usage: hangar webhook remove <id> [-y] [--json]

Delete a webhook and its delivery log. Deliveries waiting to be retried are
dropped.

  -y, --yes   do not ask (needed without a terminal)
`;

async function remove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, removeUsage);
  const [id] = positionals(rest, ["id"], removeUsage);
  const client = clientFor(ctx);
  if (!values.yes && interactive(ctx)) {
    const hook = await client.json(Webhook.loose(), "GET", hookPath(id!));
    ctx.err(`This deletes the webhook to ${hook.url} (${hook.events.join(", ")}) and its delivery log.\n`);
  }
  await confirmByName(ctx, id!, values.yes, removeUsage, `hangar webhook remove ${id}`);
  await client.json(z.unknown(), "DELETE", hookPath(id!));
  ctx.out(values.json ? json({ id, removed: true }) : `webhook ${id} removed\n`);
  return 0;
}

export const webhookGroups = { webhook: "events sent to your URLs" };

export const webhookCommands: Command[] = [
  { path: ["webhook", "add"], args: "<url>", section: "Administration", summary: "send events to a URL", usage: addUsage, run: add },
  { path: ["webhook", "list"], section: "Administration", summary: "your webhooks and how they are doing", usage: listUsage, run: list },
  { path: ["webhook", "test"], args: "<id>", section: "Administration", summary: "send a test event now", usage: testUsage, run: test },
  { path: ["webhook", "deliveries"], args: "<id>", section: "Administration", summary: "a webhook's recent deliveries", usage: deliveriesUsage, run: deliveries },
  { path: ["webhook", "redeliver"], args: "<id> <delivery>", section: "Administration", summary: "send a delivery again now", usage: redeliverUsage, run: redeliver },
  { path: ["webhook", "rotate"], args: "<id>", section: "Administration", summary: "replace a webhook's secret", usage: rotateUsage, run: rotate },
  { path: ["webhook", "remove"], args: "<id>", section: "Administration", summary: "delete a webhook", usage: removeUsage, run: remove },
];
