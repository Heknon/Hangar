import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { HangarError, parseRuntimeRef, SpecCheckResponse, TemplateView, type Spec } from "@hangar/protocol";
import { checkPolicy, loadPolicy, parseSpecText, permissivePolicy, resolveSpec, specHash } from "@hangar/core";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { money, SOURCE } from "./common.ts";

/** This machine's user name: $USER or $LOGNAME, else the account's (Bun says `unknown` where it cannot tell). */
export function localOwner(env: Record<string, string | undefined>): string {
  if (env.USER || env.LOGNAME) return (env.USER || env.LOGNAME)!;
  try {
    const name = userInfo().username;
    if (name && name !== "unknown") return name;
  } catch {
    // no account entry: a container with an arbitrary uid
  }
  return "local";
}

const specUsage = `usage: hangar spec [options]

Resolve a spec as hangar new would (template, repository, your file), check it
against policy, and show which providers can run it and why others cannot.

  --template <name>       the template (hangar template list)
  --repo <url>            a repository whose devcontainer.json is read
  --ref <ref>             the branch, tag or commit of --repo
  --file <path>           a devcontainer.json (JSONC) layered over those
  --runtime <name@range>  a runtime to request (repeatable)
  --provider <name>       check this provider only
  --portable              check every provider you can use (the default)
  --resolved              print the resolved spec too
  --json                  print the API's answer as JSON

Offline, with no instance, it runs the resolver here instead:

  --offline               resolve and check policy on this machine
  --defaults <file>       the operator's default layer (JSONC)
  --template-dir <dir>    templates as the broker reads them: <dir>/<name>.json
  --overrides <file>      a per-user override layer (JSONC)
  --policy <file>         policy.yaml to check against (default: permissive)
  --user <name>           the user for policy's secret checks
`;

const readSpec = (ctx: Ctx, file: string): Spec => parseSpecText(readFileSync(resolvePath(ctx.cwd, file), "utf8"), file);

async function specCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      template: { type: "string" },
      repo: { type: "string" },
      ref: { type: "string" },
      file: { type: "string" },
      runtime: { type: "string", multiple: true },
      provider: { type: "string" },
      portable: { type: "boolean" },
      resolved: { type: "boolean" },
      json: { type: "boolean" },
      offline: { type: "boolean" },
      defaults: { type: "string" },
      "template-dir": { type: "string" },
      overrides: { type: "string" },
      policy: { type: "string" },
      user: { type: "string" },
    },
    specUsage,
  );
  positionals(rest, [], specUsage);
  if (values.ref && !values.repo) throw new UsageError("--ref needs --repo", specUsage);
  if (values.provider && values.portable) throw new UsageError("--provider and --portable are exclusive", specUsage);
  const offlineOnly = (["defaults", "template-dir", "overrides", "policy", "user"] as const).filter((flag) => values[flag] !== undefined);
  if (offlineOnly.length && !values.offline) throw new UsageError(`--${offlineOnly[0]} needs --offline`, specUsage);
  const runtimes = (values.runtime ?? []).map(parseRuntimeRef);
  const repo = values.repo ? { url: values.repo, ...(values.ref ? { ref: values.ref } : {}) } : undefined;

  if (values.offline) {
    if (values.provider) throw new UsageError("--provider needs an instance; --offline checks policy only", specUsage);
    let template: { name: string; spec: Spec } | undefined;
    const dir = values["template-dir"] ? resolvePath(ctx.cwd, values["template-dir"]) : undefined;
    if (values.template && !dir) throw new UsageError("--offline --template needs --template-dir", specUsage);
    if (dir) {
      const name = values.template ?? "default";
      const path = [`${name}.jsonc`, `${name}.json`].map((file) => join(dir, file)).find((p) => existsSync(p));
      if (path) template = { name, spec: parseSpecText(readFileSync(path, "utf8"), `${name} template`) };
      else if (values.template) throw new HangarError("not_found", `template ${name} not found in ${dir}`, { path: "template" });
    }
    const hangar = { ...(repo ? { repo } : {}), ...(runtimes.length ? { runtimes: values.runtime! } : {}) };
    const resolved = resolveSpec({
      defaults: values.defaults ? readSpec(ctx, values.defaults) : {},
      template,
      repo: values.file ? readSpec(ctx, values.file) : undefined,
      user: values.overrides ? readSpec(ctx, values.overrides) : undefined,
      ...(Object.keys(hangar).length ? { request: { customizations: { hangar } } } : {}),
    });
    const policy = values.policy ? loadPolicy(resolvePath(ctx.cwd, values.policy)) : permissivePolicy();
    const spec = checkPolicy(resolved.spec, policy, { user: values.user ?? localOwner(ctx.env), runtimes });
    const hash = specHash(spec);
    if (values.json) ctx.out(json({ spec, specHash: hash }));
    else ctx.out(`${JSON.stringify(spec, null, 2)}\nspecHash: ${hash}\n`);
    if (!values.policy) ctx.err("checked against a permissive policy; --policy policy.yaml checks a real one\n");
    return 0;
  }

  const answer = await clientFor(ctx).json(SpecCheckResponse.loose(), "POST", "/v1/specs:check", {
    body: {
      ...(values.template ? { template: values.template } : {}),
      ...(repo ? { repo } : {}),
      ...(values.file ? { spec: readSpec(ctx, values.file) } : {}),
      runtimes,
      ...(values.provider ? { provider: values.provider } : {}),
    },
  });
  if (values.json) {
    ctx.out(json(answer));
    return answer.ok ? 0 : 1;
  }
  if (answer.error) {
    ctx.out(`the spec does not resolve: ${answer.error.code}: ${answer.error.message}${answer.error.path ? ` (at ${answer.error.path})` : ""}\n`);
    return 1;
  }
  if (values.resolved) ctx.out(`${JSON.stringify(answer.resolved, null, 2)}\n\n`);
  ctx.out("the spec resolves and policy allows it\n");
  for (const note of answer.notes) ctx.out(`${note.severity}: ${note.text}\n`);
  if (answer.providers.length) {
    // What it would cost an hour on each, before anything is created (always an estimate).
    // The column shows only where something prices environments.
    const priced = answer.providers.some((p) => p.estimate);
    const estimate = (p: (typeof answer.providers)[number]) => (p.estimate ? [`${money(p.estimate.costHourly, p.estimate.currency, 4)}/hr`] : priced ? [p.ok ? "not priced" : ""] : []);
    ctx.out(
      `\n${table(
        ["provider", "runs it", ...(priced ? ["estimate"] : []), "why not"],
        answer.providers.flatMap((p) => {
          const reasons = p.error ? [p.error] : p.unsupported.map((u) => `${u.field}: ${u.reason}`);
          return [[p.provider, p.ok ? "yes" : "no", ...estimate(p), reasons[0] ?? ""], ...reasons.slice(1).map((reason) => ["", "", ...(priced ? [""] : []), reason])];
        }),
      )}`,
    );
    const labels = [...new Set(answer.providers.flatMap((p) => (p.estimate ? [p.estimate.label ?? SOURCE[p.estimate.pricingSource]] : [])))];
    if (labels.length) ctx.out(`estimates: ${labels.join("; ")}\n`);
  }
  const runs = answer.providers.find((p) => p.ok);
  ctx.out(next(runs ? `hangar new <name>${values.template ? ` --template ${values.template}` : ""}${repo ? ` --repo ${repo.url}` : ""}${values.provider ? ` --provider ${runs.provider}` : ""}` : undefined));
  return runs || !answer.providers.length ? 0 : 1;
}

const Templates = z.union([z.array(TemplateView.loose()), z.object({ items: z.array(TemplateView.loose()) }).transform((v) => v.items)]);

function templateImage(source: string, name: string): string {
  try {
    const spec = parseSpecText(source, name);
    return spec.image ?? (spec.build ? "(built)" : "-");
  } catch {
    return "(invalid)";
  }
}

const templateListUsage = `usage: hangar template list [--json]

The templates you can create from: the instance's and your own.
`;

async function templateList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, templateListUsage);
  positionals(rest, [], templateListUsage);
  const items = await clientFor(ctx).json(Templates, "GET", "/v1/templates");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`no templates\n${next("hangar template publish <file>")}`);
  else ctx.out(table(["name", "image", "description"], items.map((t) => [t.ref, templateImage(t.source, t.name), t.description ?? ""])) + next("hangar new <name> --template <template>"));
  return 0;
}

const templateShowUsage = `usage: hangar template show <name> [--json]

Print a template's devcontainer.json as it is stored, comments and all.
`;

async function templateShow(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, templateShowUsage);
  const [name] = positionals(rest, ["name"], templateShowUsage);
  const template = await clientFor(ctx).json(TemplateView.loose(), "GET", `/v1/templates/${encodeURIComponent(name!)}`);
  ctx.out(values.json ? json(template) : template.source.endsWith("\n") ? template.source : `${template.source}\n`);
  return 0;
}

const templatePublishUsage = `usage: hangar template publish <file> [options]

Save a devcontainer.json (JSONC) as one of your templates, or update it.

  --name <name>          its name (default: the file's name)
  --description <text>   one line saying what it is for
  --public               list it in the public catalog for everyone
  --json                 print the saved template as JSON
`;

async function templatePublish(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { name: { type: "string" }, description: { type: "string" }, public: { type: "boolean" }, json: { type: "boolean" } }, templatePublishUsage);
  const [file] = positionals(rest, ["file"], templatePublishUsage);
  const source = readFileSync(resolvePath(ctx.cwd, file!), "utf8");
  parseSpecText(source, file!);
  const name = values.name ?? file!.split("/").at(-1)!.replace(/\.jsonc?$/, "").replace(/^devcontainer$/, "");
  if (!name) throw new UsageError("name the template with --name", templatePublishUsage);
  const client = clientFor(ctx);
  const body = { name, source, ...(values.description ? { description: values.description } : {}), visibility: values.public ? "public" : "private" };
  const exists = await client.json(TemplateView.loose(), "GET", `/v1/templates/${encodeURIComponent(name)}`).then((t) => t.scope === "user", () => false);
  const saved = exists
    ? await client.json(TemplateView.loose(), "PUT", `/v1/templates/${encodeURIComponent(name)}`, { body })
    : await client.json(TemplateView.loose(), "POST", "/v1/templates", { body });
  ctx.out(values.json ? json(saved) : `template ${saved.ref} ${exists ? "updated" : "saved"}\n${next(`hangar new <name> --template ${saved.ref}`)}`);
  return 0;
}

const initUsage = `usage: hangar init [--image <image>] [--user <name>] [-y]

Write .hangar/devcontainer.json for the repository you are in, asking a few
questions. hangar new --repo then uses it, as does every environment made
for this repository once you commit it.

  --image <image>   the image (asked for on a terminal)
  --user <name>     the user commands run as (default: dev)
  -y, --yes         take the defaults without asking
`;

const DEFAULT_IMAGE = "mcr.microsoft.com/devcontainers/base:bookworm";

async function initCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { image: { type: "string" }, user: { type: "string" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, initUsage);
  positionals(rest, [], initUsage);
  let root = ctx.cwd;
  while (!existsSync(join(root, ".git")) && dirname(root) !== root) root = dirname(root);
  if (!existsSync(join(root, ".git"))) root = ctx.cwd;
  const path = join(root, ".hangar", "devcontainer.json");
  if (existsSync(path)) throw new HangarError("conflict", `${path} exists already; edit it, or remove it to start again`);
  const ask = async (question: string, fallback: string) => {
    if (values.yes || !interactive(ctx)) return fallback;
    return (await ctx.prompt(`${question} [${fallback}]: `)).trim() || fallback;
  };
  const image = values.image ?? (await ask("Image", DEFAULT_IMAGE));
  const user = values.user ?? (await ask("User commands run as", "dev"));
  const spec = { name: root.split("/").at(-1), image, remoteUser: user };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(spec, null, 2)}\n`);
  ctx.out(values.json ? json(spec) : `wrote ${path}\n${next("hangar spec --file .hangar/devcontainer.json, to check it", "hangar new <name> --file .hangar/devcontainer.json")}`);
  return 0;
}

export const projectGroups = { template: "what environments start from" };

export const projectCommands: Command[] = [
  { path: ["init"], section: "Project", summary: "write .hangar/devcontainer.json for this repository", usage: initUsage, run: initCommand },
  { path: ["spec"], section: "Project", summary: "resolve a spec; which providers can run it", usage: specUsage, run: specCommand },
  { path: ["template", "list"], section: "Project", summary: "the templates you can use", usage: templateListUsage, run: templateList },
  { path: ["template", "show"], args: "<name>", section: "Project", summary: "print a template", usage: templateShowUsage, run: templateShow },
  { path: ["template", "publish"], args: "<file>", section: "Project", summary: "save a file as your template", usage: templatePublishUsage, run: templatePublish },
];
