import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { fieldShown, fillSetup, ProviderKindList, providerInputFrom, ProviderTestResult, ProviderView, switchValue, type ProviderFormField, type ProviderKindView } from "@hangar/protocol";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";

/**
 * `hangar provider add <kind>`: the console wizard's form, on the command line. Like the wizard it knows no kind:
 * the fields, their checks, the setup steps and the permissions all come from GET /v1/provider-kinds, so a kind
 * the broker adds needs no change here.
 */
export const providerAddUsage = `usage: hangar provider add <kind> [<name>] [options]

Add a provider of your own: a cluster, or another kind this instance offers.
The fields come from the instance (hangar provider add lists the kinds; --setup
shows how to prepare one). Hangar tests the connection, then saves it.

  --set <key>=<value>   a field's value, e.g. --set namespace=dev or
                        --set auth.token=@token.txt (@ reads a file);
                        repeatable; lists are comma-separated
  --from-file <file>    the fields as a YAML or JSON object (--set wins)
  --description <text>  a description
  --setup               print the kind's fields, setup steps and permissions,
                        and stop (with --json: the kind, its steps filled in)
  -y, --yes             ask for nothing: what is missing is an error
  --json                print the saved provider
`;

const kindsPath = "/v1/provider-kinds";

/** A field as the usage of one kind lists it. */
const fieldLine = (field: ProviderFormField) =>
  [
    `  ${field.key}`,
    `${field.label}${field.required ? " (required)" : ""}`,
    field.type === "choice" ? `one of ${(field.options ?? []).map((o) => o.value).join(", ")}` : field.type === "list" ? "comma-separated" : field.type === "boolean" ? "true or false" : field.file ? "@file to read one" : "",
    field.when ? `when ${field.when.key} is ${field.when.in.join(" or ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");

function setupText(kind: ProviderKindView, values: Record<string, unknown>): string {
  let text = `${kind.label}: ${kind.description}\n\nFields (--set <key>=<value>):\n${kind.fields.map(fieldLine).join("\n")}\n`;
  if (kind.setup) {
    text += `\n${kind.setup.title}:\n`;
    kind.setup.steps.forEach((step, i) => {
      text += `${i + 1}. ${fillSetup(step.text, values, kind.setup?.defaults)}\n`;
      if (step.code) text += `${fillSetup(step.code, values, kind.setup?.defaults).replace(/^/gm, "     ")}\n`;
    });
    if (kind.setup.note) text += `${kind.setup.note}\n`;
  }
  if (kind.permissions.length) text += `\nWhat it needs there:\n${table(["permission", "need", "why"], kind.permissions.map((p) => [p.name, p.need, p.why]))}`;
  return text;
}

/** A file named with `@`: one that cannot be read is a usage error, naming it. */
function readNamed(path: string, ctx: Ctx): string {
  try {
    return readFileSync(resolve(ctx.cwd, path), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new UsageError(`cannot read ${path}: ${code === "ENOENT" ? "no such file" : code === "EISDIR" ? "it is a directory" : code === "EACCES" ? "permission denied" : "it could not be read"}`, providerAddUsage);
  }
}

/** `key=value`; a value of `@path` is the file's contents. */
function setValue(pair: string, ctx: Ctx): [string, string] {
  const at = pair.indexOf("=");
  if (at < 1) throw new UsageError(`--set takes <key>=<value>, not ${pair}`, providerAddUsage);
  const value = pair.slice(at + 1);
  return [pair.slice(0, at), value.startsWith("@") ? readNamed(value.slice(1), ctx) : value];
}

/** A file's fields, with `auth: { token }` read as `auth.token`. */
function fileValues(path: string, ctx: Ctx): Record<string, unknown> {
  const parsed: unknown = parseYaml(readNamed(path, ctx));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError(`${path} is not an object of fields`, providerAddUsage);
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "auth" && value && typeof value === "object" && !Array.isArray(value)) for (const [k, v] of Object.entries(value)) values[`auth.${k}`] = v;
    else values[key] = value;
  }
  return values;
}

/** Asks for one field at the terminal: its label, hint and default; a secret is not echoed. */
async function ask(ctx: Ctx, field: ProviderFormField, fallback: string | undefined): Promise<unknown> {
  // A switch's default is the answer an empty line gives, and the capital letter shows which.
  const on = switchValue(field.default, false);
  const options = field.type === "choice" ? ` (${(field.options ?? []).map((o) => o.value).join(", ")})` : field.type === "boolean" ? (on ? " (Y/n)" : " (y/N)") : "";
  const question = `${field.label}${options}${fallback ? ` [${fallback}]` : ""}${field.hint ? `\n  ${field.hint}\n ` : ""}: `;
  const secret = field.type === "secret" || field.masked;
  let answer = (secret ? await ctx.promptSecret(question) : await ctx.prompt(question)).trim();
  if (!answer && fallback) answer = fallback;
  if (field.file && answer.startsWith("@")) answer = readNamed(answer.slice(1), ctx);
  if (field.type === "boolean") return switchValue(answer, on);
  return answer || undefined;
}

/** What is wrong with a value, by the field's own rules (the broker checks again). */
function problem(field: ProviderFormField, value: unknown): string | undefined {
  if (value === undefined || value === "") return field.required ? `${field.label} is required: --set ${field.key}=...` : undefined;
  if (field.type === "choice" && !(field.options ?? []).some((o) => o.value === value)) return `${field.key} is one of ${(field.options ?? []).map((o) => o.value).join(", ")}`;
  if (field.pattern && typeof value === "string" && !new RegExp(field.pattern.regex).test(value.trim())) return `${field.key}: ${field.pattern.message}`;
  return undefined;
}

async function providerAdd(argv: string[], ctx: Ctx): Promise<number> {
  const { values: flags, positionals: rest } = parse(
    argv,
    { set: { type: "string", multiple: true }, "from-file": { type: "string" }, description: { type: "string" }, setup: { type: "boolean" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" } },
    providerAddUsage,
  );
  const client = clientFor(ctx);
  const kinds = (await client.json(ProviderKindList, "GET", kindsPath)).items;
  if (!rest.length) {
    if (!kinds.length) throw new UsageError("this instance offers no provider kinds of your own", providerAddUsage);
    ctx.err(table(["kind", "what"], kinds.map((k) => [k.kind, k.label])) + next(`hangar provider add ${kinds[0]!.kind} --setup`));
    throw new UsageError(`name a kind: ${kinds.map((k) => k.kind).join(", ")}`, providerAddUsage);
  }
  const [kindName, nameArg] = positionals(rest, ["kind", "name"], providerAddUsage, 1);
  const kind = kinds.find((k) => k.kind === kindName);
  if (!kind) throw new UsageError(`this instance has no provider kind ${kindName}; it offers ${kinds.map((k) => k.kind).join(", ") || "none"}`, providerAddUsage);

  const values: Record<string, unknown> = flags["from-file"] ? fileValues(flags["from-file"], ctx) : {};
  for (const pair of flags.set ?? []) {
    const [key, value] = setValue(pair, ctx);
    values[key] = value;
  }
  const known = new Set(["name", "description", ...kind.fields.map((f) => f.key)]);
  const unknown = Object.keys(values).filter((key) => !known.has(key));
  if (unknown.length) throw new UsageError(`${kind.kind} has no field ${unknown.join(", ")}; its fields are ${kind.fields.map((f) => f.key).join(", ")}`, providerAddUsage);
  if (flags.setup) {
    const filled = kind.setup && { ...kind.setup, steps: kind.setup.steps.map((step) => ({ ...step, text: fillSetup(step.text, values, kind.setup?.defaults), ...(step.code ? { code: fillSetup(step.code, values, kind.setup?.defaults) } : {}) })) };
    ctx.out(flags.json ? json({ ...kind, ...(filled ? { setup: filled } : {}) }) : setupText(kind, values));
    return 0;
  }

  const asking = !flags.yes && interactive(ctx);
  let name = nameArg ?? (typeof values.name === "string" ? values.name : undefined);
  if (asking) {
    ctx.err(`${setupText(kind, values)}\n`);
    name ??= (await ctx.prompt("Name for this provider: ")).trim() || undefined;
    // In the form's order, so a choice comes before the fields it shows; advanced ones only when required.
    for (const field of kind.fields) {
      if (values[field.key] !== undefined || !fieldShown(field, values) || (field.advanced && !field.required)) continue;
      const fallback = typeof field.default === "string" ? field.default : kind.setup?.defaults?.[field.key];
      values[field.key] = await ask(ctx, field, fallback);
    }
  }
  if (!name) throw new UsageError("missing the provider's name", providerAddUsage);
  const problems = kind.fields.filter((field) => fieldShown(field, values)).map((field) => problem(field, values[field.key])).filter(Boolean);
  if (problems.length) throw new UsageError(problems.join("\n"), providerAddUsage);

  const input = { ...providerInputFrom(kind.fields, values), name, kind: kind.kind, ...(flags.description ? { description: flags.description } : {}) };
  // Test first: nothing is saved that cannot be reached, signed in to, or lacks what it needs.
  const tested = await client.json(ProviderTestResult.loose(), "POST", "/v1/providers:test", { body: input });
  const checks = table(["check", "result", "message"], tested.checks.map((c) => [c.name, c.ok ? "ok" : c.warning ? "warning" : "FAILED", c.message]));
  if (!tested.ok) {
    if (flags.json) ctx.out(json(tested));
    else ctx.err(`${checks}${name} was not saved: a check failed\n${next(`fix what the failed check names, then hangar provider add ${kind.kind} ${name} again`)}`);
    return 1;
  }
  const saved = await client.json(ProviderView.loose(), "POST", "/v1/providers", { body: input });
  if (flags.json) ctx.out(json(saved));
  else ctx.out(`${checks}provider ${saved.name} added (${kind.label})\n${next(`hangar new <name> --provider ${saved.name}`)}`);
  return 0;
}

export const providerAddCommand: Command = { path: ["provider", "add"], args: "<kind>", section: "Administration", summary: "add a provider of your own", usage: providerAddUsage, run: providerAdd };
