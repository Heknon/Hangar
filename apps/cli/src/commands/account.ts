import { controlPlaneHeaders } from "@islet/core";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { ApiToken, IsletError, HelloResponse, LoginResponse, Me, PROTOCOL, TokenScope } from "@islet/protocol";
import { parseSpecText } from "@islet/core";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { deviceLogin, discover } from "../auth.ts";
import { BrokerClient, errorFrom } from "../broker.ts";
import { configPath, loadConfig, updateConfig, type InstanceEntry } from "../config.ts";
import { fields, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName } from "./common.ts";

export const CLIENT = { name: "islet-cli", version: "0.1.0" };

export function hello(client: BrokerClient, runtimes: string[] = []) {
  return client.json(HelloResponse, "POST", "/v1/hello", { body: { client: CLIENT, protocols: [PROTOCOL], runtimes } });
}

const loginUsage = `usage: islet login [<url>] [options]

Sign in. With a URL, Islet adds that instance and makes it the current one;
without one, it signs in to the current instance again.

An instance that signs in through your company's identity provider prints a
code to enter in your browser. Others take a token or a password:

  --token <token>    sign in with an API token (or give it on stdin)
  --username <user>  sign in with a password, asked for on the terminal
  --password-stdin   read the password from stdin
  --provider <id>    which sign-in provider checks the password (an LDAP
                     directory or Islet's own accounts; default: the first)
  --name <name>      what to call the instance here (default: its host)
  --json             print the instance and user as JSON
`;

async function passwordLogin(apiRoot: string, username: string, password: string, provider?: string): Promise<InstanceEntry> {
  let response: Response;
  try {
    response = await fetch(`${apiRoot}/v1/auth/login`, {
      method: "POST",
      headers: { ...controlPlaneHeaders(process.env), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username, password, ...(provider ? { provider } : {}) }),
    });
  } catch (error) {
    throw new IsletError("backend_unavailable", `cannot reach ${apiRoot}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw await errorFrom(response, "POST /v1/auth/login");
  const session = LoginResponse.parse(await response.json());
  return { url: apiRoot, token: session.token, expiresAt: session.expiresAt };
}

async function readSecret(ctx: Ctx, prompt: string): Promise<string> {
  if (ctx.stdinIsTTY && ctx.json) throw new UsageError(`--json asks nothing: give the ${prompt.replace(/: $/, "")} on stdin`);
  const value = ctx.stdinIsTTY ? await ctx.promptSecret(prompt) : (await ctx.readStdin()).replace(/\r?\n$/, "");
  if (!value) throw new UsageError("no value given");
  return value;
}

async function login(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { token: { type: "string" }, username: { type: "string" }, "password-stdin": { type: "boolean" }, provider: { type: "string" }, name: { type: "string" }, json: { type: "boolean" } },
    loginUsage,
  );
  let [url] = positionals(rest, ["url"], loginUsage, 1);
  const path = configPath(ctx.env);
  let name = values.name;
  if (!url) {
    const config = loadConfig(path);
    name ??= ctx.instance ?? ctx.env.ISLET_INSTANCE ?? config.current;
    url = name ? config.instances[name]?.url : undefined;
    if (!url) throw new UsageError(name ? `this CLI knows no instance named ${name}` : "missing <url>: this CLI knows no instance yet", loginUsage);
  }
  const { wellKnown, apiRoot } = await discover(url);
  if (!wellKnown.protocols.includes(PROTOCOL)) {
    throw new IsletError("unsupported_protocol", `the instance speaks ${wellKnown.protocols.join(", ")}; this CLI speaks ${PROTOCOL}`);
  }
  let entry: InstanceEntry;
  if (values.provider !== undefined && values.username === undefined) throw new UsageError("--provider picks who checks a password: give --username too", loginUsage);
  if (values.username !== undefined) {
    const password = values["password-stdin"] ? (await ctx.readStdin()).replace(/\r?\n$/, "") : await readSecret(ctx, "password: ");
    if (!password) throw new UsageError("no password given");
    entry = await passwordLogin(apiRoot, values.username, password, values.provider);
  } else if (values.token !== undefined || wellKnown.auth.kind === "token") {
    entry = { url: apiRoot, token: values.token ?? (await readSecret(ctx, "token: ")) };
  } else {
    const { issuer, clientId } = wellKnown.auth;
    if (!issuer || !clientId) throw new IsletError("backend_unavailable", "the instance signs in with OIDC but does not publish auth.issuer and auth.clientId");
    const tokens = await deviceLogin(issuer, clientId, {
      onCode: (a) => {
        ctx.err(`To sign in, open ${a.verification_uri} and enter the code ${a.user_code}\n`);
        if (a.verification_uri_complete) ctx.err(`(or open ${a.verification_uri_complete})\n`);
        ctx.err("waiting for you to approve it in the browser…\n");
      },
    });
    entry = { url: apiRoot, ...tokens, issuer, clientId };
  }

  name ??= new URL(url).host;
  let saved = entry;
  const client = new BrokerClient({ name, entry, save: (next) => (saved = next) });
  const greeting = await hello(client);
  updateConfig(path, (config) => {
    config.instances[name!] = saved;
    config.current = name;
  });
  const user = greeting.user.name ? `${greeting.user.name} (${greeting.user.id})` : greeting.user.id;
  ctx.out(values.json ? json({ instance: name, url: apiRoot, user: greeting.user }) : `signed in to ${wellKnown.instanceName} as ${user}; this CLI calls it ${name}\n${next("islet new <name>")}`);
  return 0;
}

const logoutUsage = `usage: islet logout [<instance>]

Forget your sign-in to an instance (default: the current one). The instance
stays known: islet login signs in again, islet instance remove forgets it.
`;

async function logout(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, logoutUsage);
  const [given] = positionals(rest, ["instance"], logoutUsage, 1);
  const path = configPath(ctx.env);
  const { name, entry } = updateConfig(path, (config) => {
    const name = given ?? ctx.instance ?? ctx.env.ISLET_INSTANCE ?? config.current;
    const entry = name ? config.instances[name] : undefined;
    if (!name || !entry) throw new IsletError("not_found", name ? `this CLI knows no instance named ${name}` : "not signed in to any instance");
    config.instances[name] = { url: entry.url };
    return { name, entry };
  });
  ctx.out(values.json ? json({ instance: name, url: entry.url, signedIn: false }) : `signed out of ${name}\n${next(`islet login, to sign in to ${name} again`)}`);
  return 0;
}

const whoamiUsage = `usage: islet whoami [--json]

Who you are on the current instance, and how many environments you may run.
`;

async function whoami(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, whoamiUsage);
  positionals(rest, [], whoamiUsage);
  const client = clientFor(ctx);
  const me = await client.json(Me.loose(), "GET", "/v1/me");
  if (values.json) {
    ctx.out(json(me));
    return 0;
  }
  const { quotas } = await hello(client);
  ctx.out(
    fields([
      ["user", me.name ? `${me.name} (${me.id})` : me.id],
      ["instance", `${client.instance.name} (${client.url})`],
      ["admin", me.admin ? "yes" : undefined],
      ["running", `${quotas.used.running} of ${quotas.running}`],
      ["total", `${quotas.used.total} of ${quotas.total}`],
    ]),
  );
  return 0;
}

const instanceListUsage = `usage: islet instance list [--json]

The Islet instances this CLI knows, and which one commands use.
`;

async function instanceList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, instanceListUsage);
  positionals(rest, [], instanceListUsage);
  const config = loadConfig(configPath(ctx.env));
  const names = Object.keys(config.instances);
  if (values.json) {
    ctx.out(json({ items: names.map((name) => ({ name, url: config.instances[name]!.url, current: name === config.current, signedIn: !!config.instances[name]!.token })) }));
    return 0;
  }
  if (!names.length) {
    ctx.err(`this CLI knows no instance yet\n${next("islet login <url>")}`);
    return 0;
  }
  ctx.out(table(["", "name", "url", "signed in"], names.map((name) => [name === config.current ? "*" : "", name, config.instances[name]!.url, config.instances[name]!.token ? "yes" : "no"])));
  return 0;
}

const instanceUseUsage = `usage: islet instance use <name>

Make <name> the instance commands use. --instance <name> picks one for a
single command.
`;

async function instanceUse(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, instanceUseUsage);
  const [name] = positionals(rest, ["name"], instanceUseUsage);
  const path = configPath(ctx.env);
  const entry = updateConfig(path, (config) => {
    if (!config.instances[name!]) throw new IsletError("not_found", `this CLI knows no instance named ${name}; islet instance list shows the ones it knows`);
    config.current = name;
    return config.instances[name!]!;
  });
  ctx.out(values.json ? json({ name, url: entry.url, current: true, signedIn: !!entry.token }) : `now using ${name} (${entry.url})\n${next("islet list")}`);
  return 0;
}

const instanceRemoveUsage = `usage: islet instance remove <name> [-y]

Forget an instance and your sign-in to it. Nothing on the instance changes.

  -y, --yes   do not ask (needed without a terminal)
`;

async function instanceRemove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, instanceRemoveUsage);
  const [name] = positionals(rest, ["name"], instanceRemoveUsage);
  const path = configPath(ctx.env);
  const config = loadConfig(path);
  if (!config.instances[name!]) throw new IsletError("not_found", `this CLI knows no instance named ${name}`);
  if (!values.yes && interactive(ctx)) ctx.err(`This forgets ${name} (${config.instances[name!]!.url}) and your sign-in to it.\n`);
  await confirmByName(ctx, name!, values.yes, instanceRemoveUsage, `islet instance remove ${name}`);
  const current = updateConfig(path, (fresh) => {
    delete fresh.instances[name!];
    if (fresh.current === name) {
      const other = Object.keys(fresh.instances)[0];
      if (other) fresh.current = other;
      else delete fresh.current;
    }
    return fresh.current;
  });
  ctx.out(values.json ? json({ name, removed: true, current: current ?? null }) : `forgot ${name}\n${next(current ? `islet instance list (now using ${current})` : "islet login <url>")}`);
  return 0;
}

const Tokens = z.union([z.array(ApiToken.loose()), z.object({ items: z.array(ApiToken.loose()) }).transform((v) => v.items)]);

const tokenCreateUsage = `usage: islet token create [<name>] [--scope <s,...>] [options] [--json]

Create an API token for scripts and CI. It is printed once; store it then.

  --scope <s,...>      what it may do (repeatable): envs:read, envs:create,
                       envs:run, envs:pause, envs:delete, snapshots:write,
                       zones:request, webhooks:manage, admin (default)
  --template <name>    it creates environments only from this template
  --provider <name>    it creates environments only on this provider
  --names <prefix>*    it touches only environments named so, like ci-*
  --expires <n>d       it stops working after n days (default: the longest
                       policy allows)
  --json               print the token and its details as JSON

A token for CI jobs that create, run in and delete ci-* environments:
  islet token create ci --scope envs:create,envs:run,envs:delete --names 'ci-*'
`;

async function tokenCreate(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { scope: { type: "string", multiple: true }, template: { type: "string" }, provider: { type: "string" }, names: { type: "string" }, expires: { type: "string" }, json: { type: "boolean" } },
    tokenCreateUsage,
  );
  const [given] = positionals(rest, ["name"], tokenCreateUsage, 1);
  const name = given ?? `token-${new Date().toISOString().slice(0, 10)}`;
  const days = values.expires === undefined ? undefined : /^(\d+)d$/.exec(values.expires)?.[1];
  if (values.expires !== undefined && !days) throw new UsageError("--expires is a number of days, like 7d", tokenCreateUsage);
  const scopes = (values.scope ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const unknown = scopes.filter((s) => !TokenScope.safeParse(s).success);
  if (unknown.length) throw new UsageError(`--scope is one of ${TokenScope.options.join(", ")}; not ${unknown.join(", ")}`, tokenCreateUsage);
  if (values.names !== undefined && !/^[a-z0-9][a-z0-9-]{0,37}\*$/.test(values.names)) throw new UsageError("--names is a name prefix ending in *, like ci-*", tokenCreateUsage);
  const limits = { ...(values.template ? { template: values.template } : {}), ...(values.provider ? { provider: values.provider } : {}), ...(values.names ? { name: values.names } : {}) };
  const body = { name, ...(days ? { expiresInDays: Number(days) } : {}), ...(scopes.length ? { scopes } : {}), ...(Object.keys(limits).length ? { limits } : {}) };
  const created = await clientFor(ctx).json(ApiToken.extend({ token: z.string() }).loose(), "POST", "/v1/me/tokens", { body });
  if (values.json) ctx.out(json(created));
  else ctx.out(`${created.token}\n`), ctx.err(`token ${created.id} created${created.expiresAt ? `, works until ${created.expiresAt}` : ""}; it is not shown again\n${next("ISLET_URL=<url> ISLET_TOKEN=<token> islet list, in your script")}`);
  return 0;
}

const tokenListUsage = `usage: islet token list [--json]

Your API tokens. Their values are never shown again.
`;

async function tokenList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, tokenListUsage);
  positionals(rest, [], tokenListUsage);
  const items = await clientFor(ctx).json(Tokens, "GET", "/v1/me/tokens");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`no API tokens\n${next("islet token create <name>")}`);
  else {
    const limited = (t: (typeof items)[number]) => [t.limits?.template && `template ${t.limits.template}`, t.limits?.provider && `provider ${t.limits.provider}`, t.limits?.name && `names ${t.limits.name}`].filter(Boolean).join(", ") || "-";
    ctx.out(table(["id", "name", "scopes", "limits", "last used", "expires"], items.map((t) => [t.id, t.name, (t.scopes ?? ["admin"]).join(","), limited(t), t.lastUsedAt?.slice(0, 10) ?? "never", t.expiresAt?.slice(0, 10) ?? "never"])));
  }
  return 0;
}

const tokenRevokeUsage = `usage: islet token revoke <id> [-y] [--json]

Revoke an API token: it stops working at once, for every script using it.

  -y, --yes   do not ask (needed without a terminal)
`;

async function tokenRevoke(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, tokenRevokeUsage);
  const [id] = positionals(rest, ["id"], tokenRevokeUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This revokes the API token ${id}: every script that uses it stops working.\n`);
  await confirmByName(ctx, id!, values.yes, tokenRevokeUsage, `islet token revoke ${id}`);
  await clientFor(ctx).json(z.unknown(), "DELETE", `/v1/me/tokens/${encodeURIComponent(id!)}`);
  ctx.out(values.json ? json({ id, revoked: true }) : `token ${id} revoked\n${next("islet token list")}`);
  return 0;
}

const Credential = z.looseObject({ name: z.string(), updatedAt: z.string().optional() });
const Credentials = z.union([z.array(Credential), z.object({ items: z.array(Credential) }).transform((v) => v.items)]);
const credentialPath = (name: string) => `/v1/me/credentials/${encodeURIComponent(name)}`;

const credentialListUsage = `usage: islet credential list [--json]

Your credentials: secrets your environments get when policy names them
(from: user:<name>). Their values are never shown.
`;

async function credentialList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, credentialListUsage);
  positionals(rest, [], credentialListUsage);
  const items = await clientFor(ctx).json(Credentials, "GET", "/v1/me/credentials");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`no credentials\n${next("islet credential set <name>")}`);
  else ctx.out(table(["name", "updated"], items.map((c) => [c.name, c.updatedAt ?? "-"])));
  return 0;
}

const credentialSetUsage = `usage: islet credential set <name> [--value-stdin]

Save a credential. The value is asked for on the terminal, or read from stdin.

  --value-stdin   read the value from stdin
`;

async function credentialSet(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "value-stdin": { type: "boolean" }, json: { type: "boolean" } }, credentialSetUsage);
  const [name] = positionals(rest, ["name"], credentialSetUsage);
  const value = values["value-stdin"] ? (await ctx.readStdin()).replace(/\r?\n$/, "") : await readSecret(ctx, `${name}: `);
  if (!value) throw new UsageError("the credential value is empty");
  await clientFor(ctx).json(z.unknown(), "PUT", credentialPath(name!), { body: { value } });
  ctx.out(values.json ? json({ name, saved: true }) : `credential ${name} saved; environments created from now on get it\n`);
  return 0;
}

const credentialDeleteUsage = `usage: islet credential delete <name> [-y] [--json]

Delete a credential. Running environments keep the value they have; new ones
that need it fail to start until it is set again.

  -y, --yes   do not ask (needed without a terminal)
`;

async function credentialDelete(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, credentialDeleteUsage);
  const [name] = positionals(rest, ["name"], credentialDeleteUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This deletes the credential ${name}; its value cannot be shown or brought back.\n`);
  await confirmByName(ctx, name!, values.yes, credentialDeleteUsage, `islet credential delete ${name}`);
  await clientFor(ctx).json(z.unknown(), "DELETE", credentialPath(name!));
  ctx.out(values.json ? json({ name, deleted: true }) : `credential ${name} deleted\n${next(`islet credential set ${name}, to set it again`)}`);
  return 0;
}


const overrideShowUsage = `usage: islet override show

Your overrides: a devcontainer partial applied over every environment you
create, after the repository's. It may set customizations.islet.mcp,
customizations.islet.skills and remoteEnv. Printed as JSON.
`;

async function overrideShow(argv: string[], ctx: Ctx): Promise<number> {
  const { positionals: rest } = parse(argv, { json: { type: "boolean" } }, overrideShowUsage);
  positionals(rest, [], overrideShowUsage);
  ctx.out(json(await clientFor(ctx).json(z.unknown(), "GET", "/v1/me/overrides")));
  return 0;
}

const overrideSetUsage = `usage: islet override set --file <path> [--json]

Replace your overrides with a devcontainer partial (JSONC).
`;

async function overrideSet(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { file: { type: "string" }, json: { type: "boolean" } }, overrideSetUsage);
  positionals(rest, [], overrideSetUsage);
  if (!values.file) throw new UsageError("missing --file <path>", overrideSetUsage);
  const spec = parseSpecText(await readFile(resolve(ctx.cwd, values.file), "utf8"), values.file);
  const saved = await clientFor(ctx).json(z.unknown(), "PUT", "/v1/me/overrides", { body: spec });
  ctx.out(values.json ? json(saved) : `overrides saved; environments created from now on get them\n`);
  return 0;
}

const overrideClearUsage = `usage: islet override clear [-y] [--json]

Remove your overrides. Environments that exist keep what they got.

  -y, --yes   do not ask (needed without a terminal)
`;

async function overrideClear(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, overrideClearUsage);
  positionals(rest, [], overrideClearUsage);
  if (!values.yes && interactive(ctx)) ctx.err("This removes your overrides; islet override show prints them first if you want a copy.\n");
  await confirmByName(ctx, "overrides", values.yes, overrideClearUsage, "islet override clear");
  await clientFor(ctx).json(z.unknown(), "DELETE", "/v1/me/overrides");
  ctx.out(values.json ? json({ cleared: true }) : "overrides cleared\n");
  return 0;
}


export const accountGroups = {
  instance: "the instances this CLI knows",
  token: "API tokens for scripts and CI",
  credential: "secrets your environments get",
  override: "your additions to every spec",
};

export const accountCommands: Command[] = [
  { path: ["login"], args: "[<url>]", section: "Account", summary: "sign in; with a URL, add that instance", usage: loginUsage, run: login },
  { path: ["logout"], section: "Account", summary: "forget your sign-in to this instance", usage: logoutUsage, run: logout },
  { path: ["whoami"], section: "Account", summary: "who you are here, and your quotas", usage: whoamiUsage, run: whoami },
  { path: ["instance", "list"], section: "Account", summary: "the instances this CLI knows", usage: instanceListUsage, run: instanceList },
  { path: ["instance", "use"], args: "<name>", section: "Account", summary: "make one the current instance", usage: instanceUseUsage, run: instanceUse },
  { path: ["instance", "remove"], args: "<name>", section: "Account", summary: "forget an instance", usage: instanceRemoveUsage, run: instanceRemove },
  { path: ["token", "create"], args: "[<name>]", section: "Account", summary: "create a scoped API token", usage: tokenCreateUsage, run: tokenCreate },
  { path: ["token", "list"], section: "Account", summary: "your API tokens", usage: tokenListUsage, run: tokenList },
  { path: ["token", "revoke"], args: "<id>", section: "Account", summary: "revoke an API token", usage: tokenRevokeUsage, run: tokenRevoke },
  { path: ["credential", "list"], section: "Account", summary: "your credentials", usage: credentialListUsage, run: credentialList },
  { path: ["credential", "set"], args: "<name>", section: "Account", summary: "save a credential", usage: credentialSetUsage, run: credentialSet },
  { path: ["credential", "delete"], args: "<name>", section: "Account", summary: "delete a credential", usage: credentialDeleteUsage, run: credentialDelete },
  { path: ["override", "show"], section: "Account", summary: "show your overrides", usage: overrideShowUsage, run: overrideShow },
  { path: ["override", "set"], section: "Account", summary: "replace your overrides from a file", usage: overrideSetUsage, run: overrideSet },
  { path: ["override", "clear"], section: "Account", summary: "remove your overrides", usage: overrideClearUsage, run: overrideClear },
];
