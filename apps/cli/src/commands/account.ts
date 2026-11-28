import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { HangarError, HelloResponse, LoginResponse, PROTOCOL, Template } from "@hangar/protocol";
import { parseSpecText } from "@hangar/core";
import { parse, positionals } from "../args.ts";
import { deviceLogin, discover } from "../auth.ts";
import { BrokerClient, errorFrom } from "../broker.ts";
import { configPath, loadConfig, saveConfig, type ServerEntry } from "../config.ts";
import { fields, json, table, UsageError, type Ctx } from "../io.ts";

export const CLIENT = { name: "hangar-cli", version: "0.1.0" };

export function hello(client: BrokerClient, runtimes: string[] = []) {
  return client.json(HelloResponse, "POST", "/v1/hello", { body: { client: CLIENT, protocols: [PROTOCOL], runtimes } });
}

export const loginUsage = `usage: hangar login <url> [--token <token> | --username <user> [--password-stdin]] [--name <name>]

Discover the broker at <url> and sign in. Token brokers take --token (or read it from stdin or a prompt);
OIDC brokers run the device authorization flow and print a code to enter in your browser.
--username signs in with a password (LDAP); it is prompted for, or read from stdin with --password-stdin.
`;

async function passwordLogin(apiRoot: string, username: string, password: string): Promise<ServerEntry> {
  let response: Response;
  try {
    response = await fetch(`${apiRoot}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username, password }),
    });
  } catch (error) {
    throw new HangarError("backend_unavailable", `cannot reach ${apiRoot}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw await errorFrom(response, "POST /v1/auth/login");
  const session = LoginResponse.parse(await response.json());
  return { url: apiRoot, token: session.token, expiresAt: session.expiresAt };
}

async function readSecret(ctx: Ctx, prompt: string): Promise<string> {
  const value = ctx.stdinIsTTY ? await ctx.promptSecret(prompt) : (await ctx.readStdin()).replace(/\r?\n$/, "");
  if (!value) throw new UsageError("no value given");
  return value;
}

export async function login(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { token: { type: "string" }, username: { type: "string" }, "password-stdin": { type: "boolean" }, name: { type: "string" }, json: { type: "boolean" } },
    loginUsage,
  );
  const [url] = positionals(rest, ["url"], loginUsage);
  const { wellKnown, apiRoot } = await discover(url!);
  if (!wellKnown.protocols.includes(PROTOCOL)) {
    throw new HangarError("unsupported_protocol", `broker speaks ${wellKnown.protocols.join(", ")}; this CLI speaks ${PROTOCOL}`);
  }
  let entry: ServerEntry;
  if (values.username !== undefined) {
    const password = values["password-stdin"] ? (await ctx.readStdin()).replace(/\r?\n$/, "") : await readSecret(ctx, "password: ");
    if (!password) throw new UsageError("no password given");
    entry = await passwordLogin(apiRoot, values.username, password);
  } else if (values.token !== undefined || wellKnown.auth.kind === "token") {
    entry = { url: apiRoot, token: values.token ?? (await readSecret(ctx, "token: ")) };
  } else {
    const { issuer, clientId } = wellKnown.auth;
    if (!issuer || !clientId) throw new HangarError("backend_unavailable", "the broker uses OIDC but does not publish auth.issuer and auth.clientId");
    const tokens = await deviceLogin(issuer, clientId, {
      onCode: (a) => {
        ctx.err(`To sign in, open ${a.verification_uri} and enter the code ${a.user_code}\n`);
        if (a.verification_uri_complete) ctx.err(`(or open ${a.verification_uri_complete})\n`);
        ctx.err("waiting for approval…\n");
      },
    });
    entry = { url: apiRoot, ...tokens, issuer, clientId };
  }

  const name = values.name ?? new URL(url!).host;
  let saved = entry;
  const client = new BrokerClient({ name, entry, save: (next) => (saved = next) });
  const greeting = await hello(client);
  const path = configPath(ctx.env);
  const config = loadConfig(path);
  config.servers[name] = saved;
  config.current = name;
  saveConfig(path, config);
  const user = greeting.user.name ? `${greeting.user.name} (${greeting.user.id})` : greeting.user.id;
  ctx.out(values.json ? json({ server: name, url: apiRoot, user: greeting.user }) : `logged in to ${wellKnown.instanceName} as ${user} (server ${name})\n`);
  return 0;
}

export const logoutUsage = `usage: hangar logout [<name>]

Forget the stored tokens for a server (default: the current one).
`;

export async function logout(argv: string[], ctx: Ctx, serverName: string | undefined): Promise<number> {
  const { positionals: rest } = parse(argv, {}, logoutUsage);
  const [given] = positionals(rest, ["name"], logoutUsage, 1);
  const path = configPath(ctx.env);
  const config = loadConfig(path);
  const name = given ?? serverName ?? ctx.env.HANGAR_SERVER ?? config.current;
  if (!name || !config.servers[name]) throw new HangarError("not_found", name ? `no server named ${name}` : "not logged in");
  delete config.servers[name];
  if (config.current === name) {
    const next = Object.keys(config.servers)[0];
    if (next) config.current = next;
    else delete config.current;
  }
  saveConfig(path, config);
  ctx.out(`logged out of ${name}\n`);
  return 0;
}

export const helloUsage = `usage: hangar hello [--runtime <name>…] [--json]

Show the broker's protocol, who you are, your quotas and the runtimes it offers.
`;

export async function helloCommand(argv: string[], ctx: Ctx, client: BrokerClient): Promise<number> {
  const { values, positionals: rest } = parse(argv, { runtime: { type: "string", multiple: true }, json: { type: "boolean" } }, helloUsage);
  positionals(rest, [], helloUsage);
  const response = await hello(client, values.runtime ?? []);
  if (values.json) {
    ctx.out(json(response));
    return 0;
  }
  const { quotas } = response;
  ctx.out(
    fields([
      ["server", client.url],
      ["protocol", response.protocol],
      ["user", response.user.name ? `${response.user.name} (${response.user.id})` : response.user.id],
      ["running", `${quotas.used.running}/${quotas.running}`],
      ["total", `${quotas.used.total}/${quotas.total}`],
    ]),
  );
  if (response.runtimes.length) ctx.out(`\n${table(["runtime", "version", "kind"], response.runtimes.map((r) => [r.name, r.version, r.kind]))}`);
  return 0;
}

/** TemplateView items (current brokers carry `source`; older ones only `spec`). */
const TemplateItem = z.looseObject({ name: z.string(), description: z.string().optional(), ref: z.string().optional(), source: z.string().optional(), spec: Template.shape.spec.optional() });
const Templates = z.union([z.array(TemplateItem), z.object({ items: z.array(TemplateItem) }).transform((v) => v.items)]);

function templateImage(template: z.infer<typeof TemplateItem>): string {
  let spec = template.spec;
  if (!spec && template.source) {
    try {
      spec = parseSpecText(template.source, template.name);
    } catch {
      return "(invalid)";
    }
  }
  return spec?.image ?? (spec?.build ? "(build)" : "-");
}

export const templatesUsage = `usage: hangar templates [--json]\n`;

export async function templates(argv: string[], ctx: Ctx, client: BrokerClient): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, templatesUsage);
  positionals(rest, [], templatesUsage);
  const items = await client.json(Templates, "GET", "/v1/templates");
  if (values.json) ctx.out(json(items));
  else if (!items.length) ctx.err("no templates\n");
  else ctx.out(table(["name", "image", "description"], items.map((t) => [t.ref ?? t.name, templateImage(t), t.description ?? ""])));
  return 0;
}

export const overridesUsage = `usage: hangar overrides get [--json]
       hangar overrides set -f <file>
       hangar overrides clear

Per-user overrides are a devcontainer partial applied after the repo layer. They may only change
customizations.hangar.mcp, customizations.hangar.skills and remoteEnv.
`;

export async function overrides(argv: string[], ctx: Ctx, client: BrokerClient): Promise<number> {
  const { values, positionals: rest } = parse(argv, { file: { type: "string", short: "f" }, json: { type: "boolean" } }, overridesUsage);
  const [action] = positionals(rest, ["get|set|clear"], overridesUsage);
  if (action === "get") {
    ctx.out(json(await client.json(z.unknown(), "GET", "/v1/me/overrides")));
  } else if (action === "set") {
    if (!values.file) throw new UsageError("overrides set needs -f <file>", overridesUsage);
    const spec = parseSpecText(await readFile(resolve(ctx.cwd, values.file), "utf8"), values.file);
    const saved = await client.json(z.unknown(), "PUT", "/v1/me/overrides", { body: spec });
    ctx.out(values.json ? json(saved) : "overrides saved\n");
  } else if (action === "clear") {
    await client.json(z.unknown(), "DELETE", "/v1/me/overrides");
    ctx.out("overrides cleared\n");
  } else {
    throw new UsageError(`unknown overrides action ${action}`, overridesUsage);
  }
  return 0;
}

const Credential = z.looseObject({ name: z.string(), updatedAt: z.string().optional() });
const Credentials = z.union([z.array(Credential), z.object({ items: z.array(Credential) }).transform((v) => v.items)]);

export const credentialsUsage = `usage: hangar credentials list [--json]
       hangar credentials set <name> [--value-stdin]
       hangar credentials delete <name>

Per-user credentials (policy secrets with from: user:<name>). Values are write-only.
set prompts for the value on a terminal, or reads it from stdin.
`;

export async function credentials(argv: string[], ctx: Ctx, client: BrokerClient): Promise<number> {
  const { values, positionals: rest } = parse(argv, { "value-stdin": { type: "boolean" }, json: { type: "boolean" } }, credentialsUsage);
  const action = rest[0];
  const path = (name: string) => `/v1/me/credentials/${encodeURIComponent(name)}`;
  if (action === "list") {
    positionals(rest, ["list"], credentialsUsage);
    const items = await client.json(Credentials, "GET", "/v1/me/credentials");
    if (values.json) ctx.out(json(items));
    else if (!items.length) ctx.err("no credentials\n");
    else ctx.out(table(["name", "updated"], items.map((c) => [c.name, c.updatedAt ?? "-"])));
  } else if (action === "set") {
    const [, name] = positionals(rest, ["set", "name"], credentialsUsage);
    const value = values["value-stdin"] ? (await ctx.readStdin()).replace(/\r?\n$/, "") : await readSecret(ctx, `${name}: `);
    if (!value) throw new UsageError("the credential value is empty");
    await client.json(z.unknown(), "PUT", path(name!), { body: { value } });
    ctx.out(`credential ${name} saved\n`);
  } else if (action === "delete") {
    const [, name] = positionals(rest, ["delete", "name"], credentialsUsage);
    await client.json(z.unknown(), "DELETE", path(name!));
    ctx.out(`credential ${name} deleted\n`);
  } else {
    throw new UsageError(action ? `unknown credentials action ${action}` : "missing action", credentialsUsage);
  }
  return 0;
}

