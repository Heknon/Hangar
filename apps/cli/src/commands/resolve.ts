import { existsSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { HangarError, parseRuntimeRef, type Spec } from "@hangar/protocol";
import { checkPolicy, loadPolicy, parseSpecText, permissivePolicy, resolveSpec, specHash } from "@hangar/core";
import { parse, positionals } from "../args.ts";
import { localOwner } from "../backend.ts";
import { json, UsageError, type Ctx } from "../io.ts";

export const resolveUsage = `usage: hangar resolve [options]

Run the resolver and policy check locally and print the resolved spec and its specHash.
Needs no broker; use it to debug templates, repo configs and policy.

  --defaults <file>       operator default layer (JSONC; default {})
  --template-dir <dir>    template catalog: <dir>/<name>.json[c], as the broker reads it
  --template <name>       template to apply (default: "default" if the catalog has one)
  -f, --file <file>       repo layer (devcontainer.json, JSONC)
  --overrides <file>      per-user override layer (JSONC)
  --repo <url> --ref <r>  request layer repo
  --runtime <name@range>  requested runtime (repeatable; checked against policy)
  --policy <policy.yaml>  policy to check against (default: permissive)
  --user <name>           user for secret policy checks (default: local user)
  --json                  print {spec, specHash} as JSON
`;

function readSpec(ctx: Ctx, file: string): Spec {
  return parseSpecText(readFileSync(resolvePath(ctx.cwd, file), "utf8"), file);
}

function findTemplate(dir: string, name: string): string | undefined {
  return [`${name}.jsonc`, `${name}.json`].map((file) => join(dir, file)).find((path) => existsSync(path));
}

export async function resolveCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      defaults: { type: "string" },
      "template-dir": { type: "string" },
      template: { type: "string" },
      file: { type: "string", short: "f" },
      overrides: { type: "string" },
      repo: { type: "string" },
      ref: { type: "string" },
      runtime: { type: "string", multiple: true },
      policy: { type: "string" },
      user: { type: "string" },
      json: { type: "boolean" },
    },
    resolveUsage,
  );
  positionals(rest, [], resolveUsage);

  let template: { name: string; spec: Spec } | undefined;
  const dir = values["template-dir"] ? resolvePath(ctx.cwd, values["template-dir"]) : undefined;
  if (values.template && !dir) throw new UsageError("--template needs --template-dir", resolveUsage);
  if (dir) {
    const name = values.template ?? "default";
    const path = findTemplate(dir, name);
    if (path) template = { name, spec: parseSpecText(readFileSync(path, "utf8"), `${name} template`) };
    else if (values.template) throw new HangarError("not_found", `template ${name} not found in ${dir}`, { path: "template" });
  }

  const runtimes = (values.runtime ?? []).map(parseRuntimeRef);
  const hangar = {
    ...(values.repo ? { repo: { url: values.repo, ...(values.ref ? { ref: values.ref } : {}) } } : {}),
    ...(runtimes.length ? { runtimes: values.runtime! } : {}),
  };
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
  if (!values.policy) ctx.err("checked against a permissive policy; pass --policy policy.yaml to check a real one\n");
  return 0;
}
