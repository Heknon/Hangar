import { z } from "zod";
import { ShareList, ShareRole } from "@hangar/protocol";
import { clientFor, environments } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { age, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName, envArg } from "./common.ts";

/** next.md section 2 and 17: who else may use an environment, and at which role. */

const sharesPath = (ref: string, user?: string) => `/v1/environments/${encodeURIComponent(ref)}/shares${user === undefined ? "" : `/${encodeURIComponent(user)}`}`;

const shareAddUsage = `usage: hangar share add <env> <user> --role viewer|user|admin [--json]

Share an environment with someone who has signed in here, or with every
member of an org (org:<slug>). Sharing again changes the role.

  --role viewer   see its status and events
  --role user     also shell, run, ssh, ports, and open its runtimes
  --role admin    also pause, resume, snapshots, share (up to user), delete

The broker's notes, printed after sharing, say what the role lets them do.
`;

async function shareAdd(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { role: { type: "string" }, json: { type: "boolean" } }, shareAddUsage);
  const [ref, user] = positionals(rest, ["env", "user"], shareAddUsage);
  if (values.role === undefined) throw new UsageError("--role is one of viewer, user, admin", shareAddUsage);
  const role = ShareRole.safeParse(values.role);
  if (!role.success) throw new UsageError("--role is one of viewer, user, admin", shareAddUsage);
  const list = await clientFor(ctx).json(ShareList, "POST", sharesPath(ref!), { body: { with: user, role: role.data } });
  if (values.json) ctx.out(json(list));
  else ctx.out(`${ref} is shared with ${user} as ${role.data}\n${list.notes.map((note) => `note: ${note}\n`).join("")}${next(`hangar share list ${ref}`)}`);
  return 0;
}

const shareListUsage = `usage: hangar share list [<env>] [--json]

Who an environment is shared with, at which role, and since when.
`;

async function shareList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, shareListUsage);
  const [given] = positionals(rest, ["env"], shareListUsage, 1);
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given, shareListUsage, api);
  const list = await api.client.json(ShareList, "GET", sharesPath(ref));
  if (values.json) ctx.out(json(list));
  else if (!list.items.length) ctx.err(`${ref} is shared with no one\n${next(`hangar share add ${ref} <user> --role user`)}`);
  else ctx.out(table(["with", "role", "by", "since"], list.items.map((s) => [s.with, s.role, s.grantedBy, `${age(s.createdAt)} ago`])));
  return 0;
}

const shareRemoveUsage = `usage: hangar share remove <env> <user> [-y] [--json]

Stop sharing an environment with someone (or org:<slug>). Their connections
end when their tokens expire, within minutes.

  -y, --yes   do not ask (needed without a terminal)
`;

async function shareRemove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, shareRemoveUsage);
  const [ref, user] = positionals(rest, ["env", "user"], shareRemoveUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This stops sharing ${ref} with ${user}.\n`);
  await confirmByName(ctx, user!, values.yes, shareRemoveUsage, `hangar share remove ${ref} ${user}`);
  await clientFor(ctx).json(z.unknown(), "DELETE", sharesPath(ref!, user));
  ctx.out(values.json ? json({ env: ref, with: user, removed: true }) : `${ref} is no longer shared with ${user}\n${next(`hangar share list ${ref}`)}`);
  return 0;
}

export const shareCommands: Command[] = [
  { path: ["share", "add"], args: "<env> <user>", section: "Sharing", summary: "share an environment at a role", usage: shareAddUsage, run: shareAdd },
  { path: ["share", "list"], args: "[<env>]", section: "Sharing", summary: "who an environment is shared with", usage: shareListUsage, run: shareList },
  { path: ["share", "remove"], args: "<env> <user>", section: "Sharing", summary: "stop sharing an environment", usage: shareRemoveUsage, run: shareRemove },
];
