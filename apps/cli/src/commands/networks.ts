import { z } from "zod";
import { MoveResult, Network, NetworkList, NetworkPortList, type NetworkMember, type NetworkPair } from "@hangar/protocol";
import { clientFor, environments } from "../api.ts";
import { parse, parseSeconds, positionals } from "../args.ts";
import { age, fields, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName, describe, envArg, waitFor, workNext } from "./common.ts";

/**
 * `hangar network` and `hangar move` (next.md sections 2 and 19): environments on any providers that reach
 * each other by name, and moving an environment to another provider with its envId, name, shares and networks.
 */

const networkPath = (ref: string, suffix = "") => `/v1/networks/${encodeURIComponent(ref)}${suffix}`;
const portsPath = (env: string, port?: number, network?: string) =>
  `/v1/environments/${encodeURIComponent(env)}/network-ports${port === undefined ? "" : `/${port}`}${network === undefined ? "" : `?network=${encodeURIComponent(network)}`}`;

const createUsage = `usage: hangar network create <name> [--org <slug>] [--json]

Make an environment network: its members, on any providers, reach each other
by name (<env>.<network>.hangar), only on the ports each one exposes.

  --org <slug>   make it the org's (needs the org's admin role); only the
                 org's environments may join it
`;

async function networkCreate(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { org: { type: "string" }, json: { type: "boolean" } }, createUsage);
  const [name] = positionals(rest, ["name"], createUsage);
  const network = await clientFor(ctx).json(Network, "POST", "/v1/networks", { body: { name, ...(values.org ? { org: values.org } : {}) } });
  if (values.json) ctx.out(json(network));
  else ctx.out(`made network ${network.name}${network.org ? ` (org ${network.org})` : ""}\n${next(`hangar network add ${network.name} <env>`)}`);
  return 0;
}

const listUsage = `usage: hangar network list [--json]

The networks you can see: yours, your orgs', and those your environments are in.
`;

async function networkList(argv: string[], ctx: Ctx): Promise<number> {
  const { values } = parse(argv, { json: { type: "boolean" } }, listUsage);
  const list = await clientFor(ctx).json(NetworkList, "GET", "/v1/networks");
  if (values.json) ctx.out(json(list));
  else if (!list.items.length) ctx.err(`no networks yet\n${next("hangar network create <name>")}`);
  else ctx.out(table(["network", "owner", "members", "since"], list.items.map((n) => [n.name, n.org ? `org:${n.org}` : n.owner, String(n.members.length), `${age(n.createdAt)} ago`])));
  return 0;
}

const deleteUsage = `usage: hangar network delete <network> [-y] [--json]

Delete a network. Its members stop reaching each other by name; the
environments themselves are not touched.

  -y, --yes   do not ask (needed without a terminal)
`;

async function networkDelete(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, deleteUsage);
  const [ref] = positionals(rest, ["network"], deleteUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This deletes network ${ref}; its members stop reaching each other.\n`);
  await confirmByName(ctx, ref!, values.yes, deleteUsage, `hangar network delete ${ref}`);
  await clientFor(ctx).json(z.unknown(), "DELETE", networkPath(ref!));
  ctx.out(values.json ? json({ network: ref, deleted: true }) : `deleted network ${ref}\n`);
  return 0;
}

const addUsage = `usage: hangar network add <network> <env> [--json]

Put an environment in a network. It needs the admin role on the environment
(owner/name for someone else's). Its peers can reach it by name within a few
seconds, on the ports it exposes (hangar network expose).
`;

async function networkAdd(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, addUsage);
  const [ref, env] = positionals(rest, ["network", "env"], addUsage);
  const network = await clientFor(ctx).json(Network, "POST", networkPath(ref!, "/members"), { body: { env } });
  const member = network.members.find((m) => m.ref === env || m.name === env || m.envId === env);
  if (values.json) ctx.out(json(network));
  else ctx.out(`${env} is in network ${network.name}${member ? ` as ${member.host}` : ""}\n${next(member && !member.ports.length ? `hangar network expose ${env} <port>, so its peers can reach a port` : undefined, `hangar network status ${network.name}`)}`);
  return 0;
}

const removeUsage = `usage: hangar network remove <network> <env> [-y] [--json]

Take an environment out of a network. Relayed connections to and from it end
at once; its peers forget its name within a few seconds.

  -y, --yes   do not ask (needed without a terminal)
`;

async function networkRemove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, removeUsage);
  const [ref, env] = positionals(rest, ["network", "env"], removeUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This takes ${env} out of network ${ref}.\n`);
  await confirmByName(ctx, env!, values.yes, removeUsage, `hangar network remove ${ref} ${env}`);
  await clientFor(ctx).json(z.unknown(), "DELETE", networkPath(ref!, `/members/${encodeURIComponent(env!)}`));
  ctx.out(values.json ? json({ network: ref, env, removed: true }) : `${env} is no longer in network ${ref}\n`);
  return 0;
}

const exposeUsage = `usage: hangar network expose [<env>] <port> [--network <network>] [--json]

Let the other members of one of the environment's networks reach <port> on
it, by its name. Members of its other networks cannot: a port is exposed to
one network at a time. --network may be left out when the environment is in
one network only. Nothing is made public: only members can reach it, and
only exposed ports.
`;

const unexposeUsage = `usage: hangar network unexpose [<env>] <port> [--network <network>] [--json]

Stop letting the members of <network> (without --network: of every network)
reach <port>. New connections are refused, and open ones are cut.
`;

function envAndPort(rest: readonly string[], usage: string): { env: string | undefined; port: number } {
  const [first, second] = positionals(rest, ["env", "port"], usage, 1);
  const [env, text] = second === undefined ? [undefined, first] : [first, second];
  const port = Number(text);
  if (!/^[0-9]{1,5}$/.test(text ?? "") || port < 1 || port > 65535) throw new UsageError(`${text} is not a port (1-65535)`, usage);
  return { env, port };
}

const exposeCommand = (verb: "expose" | "unexpose", usage: string) => async (argv: string[], ctx: Ctx): Promise<number> => {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" }, network: { type: "string" } }, usage);
  const { env: given, port } = envAndPort(rest, usage);
  const api = environments(clientFor(ctx));
  const env = await envArg(ctx, given ?? ctx.env.HANGAR_ENV_ID, usage, api);
  const network = values.network;
  const ports =
    verb === "expose"
      ? await api.client.json(NetworkPortList, "POST", portsPath(env), { body: { port, ...(network !== undefined ? { network } : {}) } })
      : await api.client.json(NetworkPortList, "DELETE", portsPath(env, port, network));
  if (values.json) return ctx.out(json({ env, ports: ports.items, networks: ports.networks })), 0;
  const where = network ?? (ports.networks.length === 1 ? ports.networks[0]!.name : undefined);
  const exposed = ports.networks.filter((n) => n.ports.length).map((n) => `${n.org ? `${n.org}/` : ""}${n.name}: ${n.ports.join(", ")}`);
  ctx.out(`${env} ${verb === "expose" ? "exposes" : "no longer exposes"} port ${port} to ${where ? `network ${where}` : "its networks"}; exposed: ${exposed.length ? exposed.join("; ") : "none"}\n`);
  return 0;
};

const statusUsage = `usage: hangar network status <network> [--json]

A network's members (their names inside it, exposed ports, provider, and
whether each has joined), and each pair that has talked: its path, direct
over a private network both providers share or relayed through Hangar's
gateway, and the round trip it measured.
`;

/** How a member's names reach its programs: /etc/hosts, or only the HANGAR_PEERS file (restricted platforms). */
const namesText = (member: NetworkMember) => (member.names === "file" ? "HANGAR_PEERS" : member.names === "hosts" ? "/etc/hosts" : "-");

function pairRows(network: Network, pairs: readonly NetworkPair[]): string[][] {
  const name = (envId: string) => network.members.find((m) => m.envId === envId)?.ref ?? envId;
  return pairs.map((p) => [name(p.from), name(p.to), p.path, p.latencyMs === undefined ? "-" : `${Math.round(p.latencyMs)} ms`, p.reason ?? ""]);
}

async function networkStatus(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, statusUsage);
  const [ref] = positionals(rest, ["network"], statusUsage);
  const network = await clientFor(ctx).json(Network, "GET", networkPath(ref!));
  if (values.json) {
    ctx.out(json(network));
    return 0;
  }
  ctx.out(fields([["network", network.name], ["owner", network.org ? `org:${network.org}` : network.owner], ["since", `${age(network.createdAt)} ago`]]));
  if (!network.members.length) {
    ctx.out(`\nno members yet\n${next(`hangar network add ${network.name} <env>`)}`);
    return 0;
  }
  ctx.out(`\n${table(["member", "name inside", "ports", "provider", "joined", "names in"], network.members.map((m) => [m.ref, m.host, m.ports.join(",") || "-", m.provider, m.joined ? "yes" : "not yet", namesText(m)]))}`);
  const pairs = network.pairs ?? [];
  if (pairs.length) ctx.out(`\n${table(["from", "to", "path", "latency", "why"], pairRows(network, pairs))}`);
  return 0;
}

const moveUsage = `usage: hangar move [<env>] --provider <name> [--region <region>] [options]

Move an environment to another provider (or region): it keeps its envId,
name, shares, exposed ports, networks and identity subject. Hangar takes a
light snapshot (the repository's files, uncommitted work included, and agent
history), starts the environment from it on the target, and deletes it from
the source once the target is ready. If the target fails, it stays where it
was, as it was. Running programs and anything outside the workspace and the
declared state paths are not carried; --dry-run says what will be.

  --provider <name>     the provider to move it to (required)
  --region <region>     a region there
  --dry-run             say what would happen, without moving
  -y, --yes             do not ask (needed without a terminal)
  --no-wait             return once the move has been asked for
  --timeout <seconds>   how long to wait until it is ready (default 900)
  --json                print the result as JSON
`;

async function moveCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { provider: { type: "string" }, region: { type: "string" }, "dry-run": { type: "boolean" }, yes: { type: "boolean", short: "y" }, "no-wait": { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } },
    moveUsage,
  );
  const [given] = positionals(rest, ["env"], moveUsage, 1);
  if (!values.provider) throw new UsageError("--provider names the provider to move it to", moveUsage);
  const timeoutMs = parseSeconds(values.timeout, 900, "timeout");
  const api = environments(clientFor(ctx));
  const ref = await envArg(ctx, given ?? ctx.env.HANGAR_ENV_ID, moveUsage, api);
  const body = { provider: values.provider, ...(values.region ? { overrides: { region: values.region } } : {}) };
  const path = `/v1/environments/${encodeURIComponent(ref)}:move`;
  const plan = await api.client.json(MoveResult, "POST", path, { body: { ...body, dryRun: true } });
  if (values["dry-run"]) {
    ctx.out(values.json ? json(plan) : `${planText(plan)}${next(`hangar move ${ref} --provider ${values.provider}${values.region ? ` --region ${values.region}` : ""}`)}`);
    return 0;
  }
  if (!values.json) ctx.err(planText(plan));
  if (!values.yes && interactive(ctx)) ctx.err("Programs running in it stop; it starts again on the target.\n");
  await confirmByName(ctx, plan.name, values.yes, moveUsage, `hangar move ${ref} --provider ${values.provider}`);
  const moved = await api.client.json(MoveResult, "POST", path, { body });
  let env = await api.get(moved.envId);
  if (!values["no-wait"]) env = await waitFor(ctx, api, moved.envId, ["ready"], `moving ${moved.name} to ${moved.to}`, timeoutMs);
  if (values.json) {
    ctx.out(json({ ...moved, environment: env }));
    return 0;
  }
  const head = env.state === "ready" ? `${moved.name} is ready on ${moved.to} (it was on ${moved.from}), with the same envId ${moved.envId}` : describe(env);
  ctx.out(`${head}\n${next(env.state === "ready" ? await workNext(env, api.client) : `hangar status ${moved.name} --watch`)}`);
  return 0;
}

function planText(plan: MoveResult): string {
  return `${plan.dryRun ? "would move" : "moving"} ${plan.name} from ${plan.from} to ${plan.to}: it carries the repository's files, uncommitted work included, and agent history\n${plan.notes.map((note) => `  ${note}\n`).join("")}`;
}

export const moveCommandEntry: Command = { path: ["move"], args: "<env> --provider <name>", section: "Environments", summary: "move to another provider, keeping its envId", usage: moveUsage, run: moveCommand };

export const networkCommands: Command[] = [
  { path: ["network", "create"], args: "<name>", section: "Networks", summary: "make an environment network", usage: createUsage, run: networkCreate },
  { path: ["network", "list"], args: "", section: "Networks", summary: "the networks you can see", usage: listUsage, run: networkList },
  { path: ["network", "delete"], args: "<network>", section: "Networks", summary: "delete a network", usage: deleteUsage, run: networkDelete },
  { path: ["network", "add"], args: "<network> <env>", section: "Networks", summary: "put an environment in a network", usage: addUsage, run: networkAdd },
  { path: ["network", "remove"], args: "<network> <env>", section: "Networks", summary: "take an environment out of a network", usage: removeUsage, run: networkRemove },
  { path: ["network", "expose"], args: "<env> <port>", section: "Networks", summary: "let its network peers reach a port", usage: exposeUsage, run: exposeCommand("expose", exposeUsage) },
  { path: ["network", "unexpose"], args: "<env> <port>", section: "Networks", summary: "stop letting peers reach a port", usage: unexposeUsage, run: exposeCommand("unexpose", unexposeUsage) },
  { path: ["network", "status"], args: "<network>", section: "Networks", summary: "members, names, and each pair's path", usage: statusUsage, run: networkStatus },
];
