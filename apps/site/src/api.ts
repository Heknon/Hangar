import { readFileSync } from "node:fs";
import { join } from "node:path";
import { html, raw, slug, type Raw } from "./html.ts";
import { codeBlock, type TocEntry } from "./markdown.ts";
import { BRAND } from "./site-config.ts";

/**
 * The API reference, rendered from docs/api/openapi.json: one page per tag, one section per operation, with
 * its parameters, body, answers and the same call in curl, the TypeScript SDK and the Python SDK. The document
 * is itself generated from the broker's routes and checked for drift (`bun run generate:check`), so these pages
 * follow the API without anyone writing them.
 */

export const SPEC_PATH = join(import.meta.dirname, "..", "..", "..", "docs", "api", "openapi.json");

type Schema = {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  description?: string;
  default?: unknown;
  format?: string;
  additionalProperties?: Schema | boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};
interface Parameter {
  name: string;
  in: "path" | "query";
  required?: boolean;
  description?: string;
  schema?: Schema;
}
interface Operation {
  operationId: string;
  summary?: string;
  tags?: string[];
  parameters?: Parameter[];
  requestBody?: { required?: boolean; content: Record<string, { schema?: Schema }> };
  responses: Record<string, { description?: string; content?: Record<string, { schema?: Schema; itemSchema?: Schema }> }>;
  security?: Record<string, string[]>[];
  "x-hangar-scope"?: string;
  "x-hangar-undocumented"?: boolean;
}
export interface OpenApi {
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema>; securitySchemes: Record<string, { description?: string }> };
  tags?: { name: string; description?: string }[];
}

export interface ApiPage {
  url: string;
  title: string;
  description: string;
  lead: string;
  body: string;
  toc: TocEntry[];
  /** The operation ids on the page, for the drift test. */
  operations: string[];
}

export const loadSpec = (path = SPEC_PATH): OpenApi => JSON.parse(readFileSync(path, "utf8")) as OpenApi;

const refName = (ref: string) => ref.replace("#/components/schemas/", "");

function resolve(spec: OpenApi, schema: Schema | undefined): Schema | undefined {
  let s = schema;
  for (let i = 0; s?.$ref && i < 10; i++) s = spec.components.schemas[refName(s.$ref)];
  return s;
}

/** A schema's type in a few words: `string`, `Environment`, `array of Snapshot`, `"stop" | "park"`. */
export function typeOf(spec: OpenApi, schema: Schema | undefined, depth = 0): string {
  if (!schema) return "any";
  if (schema.$ref) {
    const name = refName(schema.$ref);
    const target = spec.components.schemas[name];
    // A named scalar (EnvironmentName) reads better as what it is.
    if (target && !target.properties && depth < 2 && (target.type === "string" || target.enum)) return `${typeOf(spec, target, depth + 1)}`;
    return name;
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.length <= 6 ? schema.enum.map((e) => JSON.stringify(e)).join(" | ") : `one of ${schema.enum.length} values`;
  const options = schema.anyOf ?? schema.oneOf;
  if (options) {
    const nonNull = options.filter((o) => o.type !== "null");
    const text = [...new Set(nonNull.map((o) => typeOf(spec, o, depth + 1)))].join(" or ");
    return nonNull.length < options.length ? `${text}, or null` : text;
  }
  if (schema.allOf?.length === 1) return typeOf(spec, schema.allOf[0], depth);
  const type = Array.isArray(schema.type) ? schema.type.filter((t) => t !== "null").join(" or ") : schema.type;
  if (type === "array") return `array of ${typeOf(spec, schema.items, depth + 1)}`;
  if (type === "object" && !schema.properties && schema.additionalProperties && typeof schema.additionalProperties === "object") return `map of ${typeOf(spec, schema.additionalProperties, depth + 1)}`;
  if (type === "string" && schema.format) return `string (${schema.format})`;
  return type ?? "object";
}

/** Limits worth knowing: lengths, ranges, patterns, defaults. */
function limits(schema: Schema | undefined): string {
  if (!schema) return "";
  const parts: string[] = [];
  if (schema.minLength !== undefined || schema.maxLength !== undefined) parts.push(`${schema.minLength ?? 0} to ${schema.maxLength ?? "any"} characters`);
  if (schema.minimum !== undefined || schema.maximum !== undefined) parts.push(`${schema.minimum ?? "any"} to ${schema.maximum ?? "any"}`);
  if (schema.default !== undefined && JSON.stringify(schema.default).length < 40) parts.push(`default ${JSON.stringify(schema.default)}`);
  return parts.join("; ");
}

function propertiesTable(spec: OpenApi, schema: Schema | undefined): Raw {
  const s = resolve(spec, schema);
  if (!s?.properties) return html`<p class="muted">Type: <code>${typeOf(spec, schema)}</code></p>`;
  const required = new Set(s.required ?? []);
  return html`<div class="table-wrap"><table class="props">
<thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
<tbody>${Object.entries(s.properties).map(([name, prop]) => {
    const notes = [required.has(name) ? "required" : "", prop.description ?? resolve(spec, prop)?.description ?? "", limits(prop)].filter(Boolean).join(". ");
    return html`<tr><td><code>${name}</code></td><td><code>${typeOf(spec, prop)}</code></td><td>${notes}</td></tr>`;
  })}</tbody>
</table></div>`;
}

/** A small example body: the required fields (or the first two), with values from defaults, enums or types. */
export function exampleOf(spec: OpenApi, schema: Schema | undefined, name = "value", depth = 0): unknown {
  const s = resolve(spec, schema);
  if (!s || depth > 3) return {};
  if (s.default !== undefined && typeof s.default !== "object") return s.default;
  if (s.const !== undefined) return s.const;
  if (s.enum?.length) return s.enum[0];
  const options = s.anyOf ?? s.oneOf;
  if (options) return exampleOf(spec, options.find((o) => o.type !== "null") ?? options[0], name, depth);
  if (s.allOf?.length) return exampleOf(spec, s.allOf[0], name, depth);
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  if (type === "array") return [exampleOf(spec, s.items, name, depth + 1)];
  if (type === "boolean") return true;
  if (type === "integer" || type === "number") return s.minimum ?? 1;
  if (type === "string") return s.format === "date-time" ? "2026-12-01T00:00:00Z" : `<${name}>`;
  if (s.properties) {
    const required = s.required?.length ? s.required : Object.keys(s.properties).slice(0, 2);
    return Object.fromEntries(required.filter((k) => s.properties![k]).map((k) => [k, exampleOf(spec, s.properties![k], k, depth + 1)]));
  }
  return {};
}

const AUTH_WORDS: Record<string, string> = {
  bearerToken: "an API token",
  consoleSession: "the console's session cookie",
  environmentCredential: "an environment's own credential",
  gatewaySecret: "the gateway's secret",
  cronSecret: "the cron secret",
  paddleSignature: "Paddle's signature",
};

function authOf(op: Operation): Raw {
  const security = op.security ?? [];
  if (security.length === 0) return html`No credentials.`;
  const kinds = [...new Set(security.flatMap((s) => Object.keys(s)).filter((k) => k !== "csrfToken"))].map((k) => AUTH_WORDS[k] ?? k);
  const scope = op["x-hangar-scope"];
  return html`${kinds.join(", or ")}${scope ? html`, with the scope <code>${scope}</code>` : ""}.`;
}

/** The curl, TypeScript and Python versions of one call, as tabs (all three show without JavaScript). */
function samples(spec: OpenApi, path: string, method: string, op: Operation): Raw {
  const params = (op.parameters ?? []).filter((p) => p.in === "path");
  const query = (op.parameters ?? []).filter((p) => p.in === "query" && p.required);
  const bodySchema = op.requestBody?.content["application/json"]?.schema;
  const body = bodySchema ? exampleOf(spec, bodySchema) : undefined;
  const bearer = (op.security ?? []).some((s) => "bearerToken" in s);
  const json = JSON.stringify(body, null, 2);
  const ndjson = Object.values(op.responses).some((r) => r.content?.["application/x-ndjson"]);

  const shellPath = path.replace(/\{(\w+)\}/g, (_, name: string) => `$${name.toUpperCase()}`);
  const qs = query.length ? `?${query.map((q) => `${q.name}=<${q.name}>`).join("&")}` : "";
  const curl = [
    `curl${method === "get" ? "" : ` -X ${method.toUpperCase()}`} "$HANGAR_URL${shellPath}${qs}"`,
    ...(bearer ? [`  -H "Authorization: Bearer $HANGAR_TOKEN"`] : []),
    ...(body !== undefined ? [`  -H "Content-Type: application/json"`, `  -d '${JSON.stringify(body)}'`] : []),
  ].join(" \\\n");

  const tsArgs: string[] = [];
  if (params.length) tsArgs.push(`params: { ${params.map((p) => `${p.name}: "<${p.name}>"`).join(", ")} }`);
  if (query.length) tsArgs.push(`query: { ${query.map((q) => `${q.name}: "<${q.name}>"`).join(", ")} }`);
  if (body !== undefined) tsArgs.push(`body: ${json.replace(/\n/g, "\n  ")}`);
  const tsCall = `${ndjson ? "for await (const event of hangar.stream" : "await hangar.call"}("${op.operationId}"${tsArgs.length ? `, {\n  ${tsArgs.join(",\n  ")},\n}` : ""})${ndjson ? ") console.log(event);" : ";"}`;
  const ts = `import { Hangar } from "@hangar/sdk";\n\nconst hangar = new Hangar({ url: process.env.HANGAR_URL!, token: process.env.HANGAR_TOKEN });\n${ndjson ? tsCall : `const answer = ${tsCall}`}`;

  const pyArgs: string[] = [];
  if (params.length) pyArgs.push(`params={${params.map((p) => `"${p.name}": "<${p.name}>"`).join(", ")}}`);
  if (query.length) pyArgs.push(`query={${query.map((q) => `"${q.name}": "<${q.name}>"`).join(", ")}}`);
  if (body !== undefined) pyArgs.push(`body=${json.replace(/\btrue\b/g, "True").replace(/\bfalse\b/g, "False").replace(/\bnull\b/g, "None")}`);
  const pyCall = `hangar.${ndjson ? "stream" : "call"}("${op.operationId}"${pyArgs.length ? `, ${pyArgs.join(", ")}` : ""})`;
  const py = `import os\nfrom hangar_sdk import Hangar\n\nhangar = Hangar(os.environ["HANGAR_URL"], os.environ.get("HANGAR_TOKEN"))\n${ndjson ? `for event in ${pyCall}:\n    print(event)` : `answer = ${pyCall}`}`;

  const id = op.operationId;
  const tabs: [string, string, string][] = [
    ["curl", "sh", curl],
    ["TypeScript", "ts", ts],
    ["Python", "python", py],
  ];
  return html`<div class="tabs" data-tabs="api-lang">
<div class="tab-list" role="tablist" hidden>${tabs.map(([label], i) => html`<button type="button" role="tab" id="${id}-tab-${i}" aria-controls="${id}-panel-${i}" aria-selected="${i === 0 ? "true" : "false"}" data-tab="${label}">${label}</button>`)}</div>
${tabs.map(([label, lang, code], i) => html`<div class="tab-panel" role="tabpanel" id="${id}-panel-${i}" aria-labelledby="${id}-tab-${i}" data-tab="${label}"><p class="tab-label">${label}</p>${raw(codeBlock(code, lang))}</div>`)}
</div>`;
}

/** What a success status means, for an answer whose own description only repeats the operation's summary. */
const SUCCESS: Record<string, string> = {
  "200": "Done",
  "201": "Created",
  "202": "Accepted: the work goes on in the background",
  "204": "Done, with no body",
};

/** A response's description, unless it only repeats the operation's summary: then what its status means. */
export function answerText(status: string, description: string | undefined, summary: string | undefined): string {
  if (description && description !== summary) return description;
  return SUCCESS[status] ?? (description || "");
}

function responses(spec: OpenApi, op: Operation): Raw {
  const rows = Object.entries(op.responses).filter(([status]) => status !== "default");
  return html`<div class="table-wrap"><table class="responses"><thead><tr><th>Status</th><th>Answer</th></tr></thead><tbody>${rows.map(([status, r]) => {
    const [type, content] = Object.entries(r.content ?? {})[0] ?? [];
    const schema = content?.itemSchema ?? content?.schema;
    return html`<tr><td><code>${status}</code></td><td>${answerText(status, r.description, op.summary)}${type ? html` <span class="muted">(<code>${type}</code>${schema ? html`, <code>${typeOf(spec, schema)}</code>` : ""})</span>` : ""}</td></tr>`;
  })}<tr><td><code>4xx</code>, <code>5xx</code></td><td>An <code>ErrorResponse</code>: <code>{ "error": { "code", "message", "retryable" } }</code></td></tr></tbody></table></div>`;
}

function operationSection(spec: OpenApi, path: string, method: string, op: Operation): Raw {
  const params = op.parameters ?? [];
  const bodySchema = op.requestBody?.content["application/json"]?.schema;
  return html`<section class="op" aria-labelledby="${op.operationId}">
<h2 id="${op.operationId}">${op.summary ?? op.operationId}<a class="anchor" href="#${op.operationId}" aria-label="Link to this section">#</a></h2>
<p class="op-line"><span class="method method-${method}">${method.toUpperCase()}</span> <code>${path}</code></p>
<p class="op-meta"><span class="muted">Operation</span> <code>${op.operationId}</code> · <span class="muted">Credentials:</span> ${authOf(op)}</p>
${params.length ? html`<h3 id="${op.operationId}-parameters">Parameters</h3><div class="table-wrap"><table class="props"><thead><tr><th>Name</th><th>In</th><th>Type</th><th>Notes</th></tr></thead><tbody>${params.map((p) => html`<tr><td><code>${p.name}</code></td><td>${p.in}</td><td><code>${typeOf(spec, p.schema)}</code></td><td>${[p.required ? "required" : "", p.description ?? ""].filter(Boolean).join(". ")}</td></tr>`)}</tbody></table></div>` : ""}
${bodySchema ? html`<h3 id="${op.operationId}-body">Body${op.requestBody?.required ? "" : " (optional)"}: <code>${typeOf(spec, bodySchema)}</code></h3>${propertiesTable(spec, bodySchema)}` : ""}
<h3 id="${op.operationId}-answers">Answers</h3>
${responses(spec, op)}
${samples(spec, path, method, op)}
</section>`;
}

const METHODS = ["get", "post", "put", "patch", "delete"];

export function operationsByTag(spec: OpenApi): Map<string, { path: string; method: string; op: Operation }[]> {
  const byTag = new Map<string, { path: string; method: string; op: Operation }[]>();
  for (const tag of spec.tags ?? []) byTag.set(tag.name, []);
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const op = ops[method];
      if (!op) continue;
      const tag = op.tags?.[0] ?? "Other";
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag)!.push({ path, method, op });
    }
  }
  for (const [tag, list] of byTag) if (!list.length) byTag.delete(tag);
  return byTag;
}

export function buildApi(spec: OpenApi = loadSpec()): { index: ApiPage; tags: ApiPage[] } {
  const byTag = operationsByTag(spec);
  const tags: ApiPage[] = [];
  for (const [tag, list] of byTag) {
    const url = `/docs/api/${slug(tag)}`;
    const body = list.map(({ path, method, op }) => operationSection(spec, path, method, op).value).join("\n");
    tags.push({
      url,
      title: tag,
      description: `The ${BRAND} API's ${tag} operations: parameters, bodies, answers and examples in curl, TypeScript and Python.`,
      lead: `${list.length} operation${list.length === 1 ? "" : "s"}, from the API document (version ${spec.info.version}).`,
      body,
      toc: list.map(({ op }) => ({ level: 2 as const, id: op.operationId, text: op.summary ?? op.operationId })),
      operations: list.map(({ op }) => op.operationId),
    });
  }
  const schemes = spec.components.securitySchemes;
  const index = html`<p>Every operation the broker answers, generated from its route table. The document itself is served by every broker at <code>GET /v1/openapi.json</code> and kept in the repository as <code>docs/api/openapi.json</code>; the TypeScript and Python SDKs and the Terraform provider's client are generated from it.</p>
<h2 id="calling-the-api">Calling the API<a class="anchor" href="#calling-the-api" aria-label="Link to this section">#</a></h2>
<p>The base URL is your broker's public URL; <code>GET /.well-known/hangar</code> answers it as <code>apiBase</code>. Send an API token as a bearer token. Make one with <code>hangar token create</code> and give it only the scopes it needs; each operation below names its scope.</p>
${raw(codeBlock('export HANGAR_URL=https://hangar.example.com\nexport HANGAR_TOKEN=hgr_...\ncurl "$HANGAR_URL/v1/environments" -H "Authorization: Bearer $HANGAR_TOKEN"', "sh"))}
<p>Errors are JSON with a stable code, a message and whether retrying may help. Every answer carries an <code>X-Request-Id</code> header; quote it when you report a problem.</p>
${raw(codeBlock('{ "error": { "code": "not_found", "message": "environment api not found", "retryable": false } }', "json"))}
<h2 id="credentials">Credentials<a class="anchor" href="#credentials" aria-label="Link to this section">#</a></h2>
<div class="table-wrap"><table><thead><tr><th>Scheme</th><th>What it is</th></tr></thead><tbody>${Object.entries(schemes).map(([name, s]) => html`<tr><td><code>${name}</code></td><td>${s.description ?? ""}</td></tr>`)}</tbody></table></div>
<h2 id="groups">Groups<a class="anchor" href="#groups" aria-label="Link to this section">#</a></h2>
<div class="table-wrap"><table><thead><tr><th>Group</th><th>Operations</th></tr></thead><tbody>${tags.map((t) => html`<tr><td><a href="${t.url}">${t.title}</a></td><td>${t.operations.length}</td></tr>`)}</tbody></table></div>`;
  return {
    index: {
      url: "/docs/api/",
      title: "API reference",
      description: `The ${BRAND} API: every operation, its credentials, parameters, bodies and answers, with curl, TypeScript and Python examples.`,
      lead: `${spec.info.title} ${spec.info.version}: ${[...byTag.values()].reduce((n, l) => n + l.length, 0)} operations in ${tags.length} groups.`,
      body: index.value,
      toc: [
        { level: 2, id: "calling-the-api", text: "Calling the API" },
        { level: 2, id: "credentials", text: "Credentials" },
        { level: 2, id: "groups", text: "Groups" },
      ],
      operations: [],
    },
    tags,
  };
}
