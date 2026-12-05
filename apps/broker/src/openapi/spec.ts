import * as P from "@islet/protocol";
import { z } from "zod";
import { requiredScope } from "../broker/scopes.ts";
import brokerPackage from "../../package.json" with { type: "json" };
import { routeAuth } from "../broker/route-auth.ts";
import { LOCAL_SCHEMAS, ROUTE_DOCS, type RouteDoc } from "./routes.ts";

/**
 * The OpenAPI 3.1 document, built from the routes the router answers (API_ROUTES), the scope each needs
 * (scopes.ts) and the protocol's Zod schemas (routes.ts says which a route reads and answers). Nothing here lists
 * paths by hand: a route added to API_ROUTES appears on the next `bun run generate`, and the drift test fails until
 * the committed copy (docs/api/openapi.json) and the SDKs' generated code are regenerated.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export { routeAuth, type RouteAuth } from "../broker/route-auth.ts";

/** A path parameter's name, from the route word before it. */
const PARAM_NAMES: Record<string, string> = {
  environments: "env",
  zones: "zone",
  apps: "app",
  webhooks: "webhook",
  deliveries: "delivery",
  orgs: "org",
  members: "member",
  templates: "template",
  providers: "provider",
  gateways: "gateway",
  tokens: "token",
  credentials: "credential",
  forges: "host",
  images: "image",
  shares: "subject",
  "zone-requests": "request",
  tick: "job",
  oidc: "provider",
  snapshots: "snapshot",
};

const PARAM_DESCRIPTIONS: Record<string, string> = {
  env: "An envId, a name, or owner/name with its slash percent-encoded.",
  job: "A background job's name.",
  subject: "The user id or org the environment is shared with.",
  author: "The template's author.",
  name: "The published template's name.",
};

/** `network-ports` → `networkPort`: a path parameter's name for a route word PARAM_NAMES does not list. */
function singular(word: string): string {
  const camel = word.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
  return camel.endsWith("ies") ? `${camel.slice(0, -3)}y` : camel.endsWith("s") && !camel.endsWith("ss") ? camel.slice(0, -1) : camel;
}

/**
 * `/v1/environments/{id}/zones/{id}` → `/v1/environments/{env}/zones/{zone}` and its parameter names. A parameter is
 * named after the word before it (PARAM_NAMES, else that word made singular), and a name already taken in the path
 * gets a number (`/v1/budgets/{id}/{id}` → `{budget}/{budget2}`: a parameter right after another is named after it), so no path names a parameter twice.
 */
export function namedPath(template: string): { path: string; params: string[] } {
  const segments = template.split("/");
  const params: string[] = [];
  const out = segments.map((segment, i) => {
    const match = /^\{(id|port)\}(.*)$/.exec(segment);
    if (!match) return segment;
    const before = segments[i - 1] ?? "";
    let name = match[1] === "port" ? "port" : (PARAM_NAMES[before] ?? (/^[a-z][\w-]*$/.test(before) && before !== "v1" ? singular(before) : (params.at(-1) ?? "id")));
    if (segments[i - 2] === "catalog") name = "author";
    if (/^\{/.test(before) && segments[i - 3] === "catalog") name = "name";
    for (let n = 2; params.includes(name); n++) name = `${name.replace(/\d+$/, "")}${n}`;
    params.push(name);
    return `{${name}}${match[2]}`;
  });
  return { path: out.join("/"), params };
}

/** `POST /v1/foo/{id}:bar` → `postFooBar`: the operation id of a route nobody has documented yet. */
export function derivedOperationId(route: string): string {
  const [method, path] = route.split(" ") as [string, string];
  const words = path
    .split(/[/:.-]/)
    .filter((word) => word && !word.startsWith("{") && word !== "v1")
    .map((word) => word[0]!.toUpperCase() + word.slice(1));
  return method.toLowerCase() + words.join("");
}

const isSchema = (value: unknown): value is z.ZodType => typeof value === "object" && value !== null && "_zod" in value;

/** Every schema the protocol exports, by its export name, and the document's own. */
function namedSchemas(): Map<z.ZodType, string> {
  const names = new Map<z.ZodType, string>();
  for (const [name, value] of Object.entries({ ...P, ...LOCAL_SCHEMAS }).sort(([a], [b]) => a.localeCompare(b))) {
    if (isSchema(value) && !names.has(value) && /^[A-Z]/.test(name)) names.set(value, name);
  }
  return names;
}

const pascal = (id: string) => id[0]!.toUpperCase() + id.slice(1);

/** `{ items: [X] }` made in place (routes.ts, listOf) is named `XList` when X has a name. */
function listItem(schema: z.ZodType): z.ZodType | undefined {
  const def = (schema as z.ZodObject)._zod.def as { type: string; shape?: Record<string, z.ZodType> };
  if (def.type !== "object" || !def.shape || Object.keys(def.shape).length !== 1 || !def.shape.items) return undefined;
  const items = def.shape.items._zod.def as { type: string; element?: z.ZodType };
  return items.type === "array" ? items.element : undefined;
}

/** Walk `$ref`s from `roots` and keep only the schemas they reach. */
function reachable(schemas: Record<string, JsonObject>, roots: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const visit = (value: Json) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") {
        const name = child.slice(child.lastIndexOf("/") + 1);
        if (!seen.has(name) && schemas[name]) {
          seen.add(name);
          visit(schemas[name]!);
        }
      } else visit(child);
    }
  };
  for (const root of roots) visit({ $ref: `#/components/schemas/${root}` });
  return seen;
}

/** Rewrites `$ref`s to renamed components. */
function renameRefs(value: Json, renamed: Map<string, string>): Json {
  if (Array.isArray(value)) return value.map((each) => renameRefs(each, renamed));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string") {
        const name = child.slice(child.lastIndexOf("/") + 1);
        return [key, `#/components/schemas/${renamed.get(name) ?? name}`];
      }
      return [key, renameRefs(child, renamed)];
    }),
  );
}

/** JSON with object keys sorted, so the document is the same whatever order things were added in. */
function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key]!)]));
}

/** The JSON Schemas of every named schema, as requests read them (`input`) or responses carry them (`output`). */
function convert(registry: z.core.$ZodRegistry<{ id: string }>, io: "input" | "output"): Record<string, JsonObject> {
  const result = z.toJSONSchema(registry, { target: "draft-2020-12", io, unrepresentable: "any", uri: (id) => `#/components/schemas/${id}` }) as { schemas: Record<string, JsonObject> };
  for (const schema of Object.values(result.schemas)) {
    delete schema.$id;
    delete schema.id;
    delete schema.$schema;
    // Responses grow fields (protocol changes are additive): a client must not refuse one it does not know yet.
    if (io === "output") open(schema);
  }
  return result.schemas;
}

/** Drops `additionalProperties: false` everywhere in a schema. */
function open(value: Json): void {
  if (Array.isArray(value)) return value.forEach(open);
  if (!value || typeof value !== "object") return;
  if (value.additionalProperties === false) delete value.additionalProperties;
  Object.values(value).forEach(open);
}

const ERROR_RESPONSE = { description: "The error: its code, a message and whether retrying may help.", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } };

const SECURITY_SCHEMES: JsonObject = {
  bearerToken: {
    type: "http",
    scheme: "bearer",
    description:
      "An API token (`islet token create`, POST /v1/me/tokens), a session token from POST /v1/auth/login, a static token, or an OIDC access token. An API token does only what its scopes allow: each operation lists the scope it needs (also as `x-islet-scope`); `admin` covers everything its user can do.",
  },
  consoleSession: {
    type: "apiKey",
    in: "cookie",
    name: "islet_session",
    description: "The console's session cookie (`__Host-islet_session` on https), set by POST /v1/auth/session. Used only when there is no Authorization header.",
  },
  csrfToken: {
    type: "apiKey",
    in: "header",
    name: "X-Islet-CSRF",
    description: "With the session cookie, every request that changes something (not GET, HEAD or OPTIONS) carries the session's CSRF token (GET /v1/auth/session answers it).",
  },
  gatewaySecret: { type: "http", scheme: "bearer", description: "The deployment's gateway secret, or a registered gateway's own `islw_` token." },
  cronSecret: { type: "http", scheme: "bearer", description: "The deployment's cron secret (`background.cronSecretEnv`)." },
  environmentCredential: { type: "http", scheme: "bearer", description: "An environment's own `islv_` credential, given to it at start; never a user's." },
  agentCredential: { type: "http", scheme: "bearer", description: "An agent's own `isla_` credential, from enrolling with a one-time `isle_` token (which POST /v1/agent/enroll takes in its body)." },
  paddleSignature: {
    type: "apiKey",
    in: "header",
    name: "Paddle-Signature",
    description: "Paddle's HMAC signature of the body (cloud mode with payments): no credential, the signature is the only check.",
  },
};

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

function security(route: string, method: string): Json[] {
  switch (routeAuth(route)) {
    case "public":
      return [];
    case "cron":
      return [{ cronSecret: [] }];
    case "gateway":
      return [{ gatewaySecret: [] }];
    case "environment":
      return [{ environmentCredential: [] }];
    case "agent":
      return route === "POST /v1/agent/enroll" ? [] : [{ agentCredential: [] }];
    case "payment-provider":
      return [{ paddleSignature: [] }];
    case "signed-in": {
      const scope = requiredScope(method, route.slice(route.indexOf(" ") + 1));
      return [{ bearerToken: scope === "any" ? [] : [scope] }, SAFE.has(method) ? { consoleSession: [] } : { consoleSession: [], csrfToken: [] }];
    }
  }
}

export interface OpenApiOptions {
  /** The document's `info.version`; the broker's own (its package.json), as served and as committed. */
  version?: string;
  /** Also the routes only the deployment's own parts call (internalRoute): for tests, never served or committed. */
  internal?: boolean;
}

/** Routes only the deployment's own gateway and scheduler call, under /v1/internal/ and /internal/: not in the public document. */
export function internalRoute(route: string): boolean {
  const path = route.slice(route.indexOf(" ") + 1);
  return path.startsWith("/v1/internal/") || path.startsWith("/internal/");
}

/** The OpenAPI 3.1 document for `routes` (API_ROUTES), without the internal ones unless asked. */
export function openApiDocument(routes: Iterable<string>, options: OpenApiOptions = {}): JsonObject {
  const names = namedSchemas();
  const all = [...routes].filter((route) => options.internal || !internalRoute(route)).sort((a, b) => {
    const [ma, pa] = a.split(" ") as [string, string];
    const [mb, pb] = b.split(" ") as [string, string];
    return pa.localeCompare(pb) || ma.localeCompare(mb);
  });
  // Bodies and responses made in place get names: a list of a named schema `XList`, anything else after its operation.
  const requests = new Set<string>();
  const responses = new Set<string>();
  const extra = new Map<z.ZodType, string>();
  const nameOf = (schema: z.ZodType, fallback: string): string => {
    const known = names.get(schema) ?? extra.get(schema);
    if (known) return known;
    const item = listItem(schema);
    const itemName = item && names.get(item);
    let name = itemName ? `${itemName}List` : fallback;
    while ([...names.values(), ...extra.values()].includes(name)) name = `${name}_`;
    extra.set(schema, name);
    return name;
  };
  const docs = new Map<string, RouteDoc & { bodyName?: string; responseName?: string }>();
  for (const route of all) {
    const doc = ROUTE_DOCS[route];
    if (!doc) continue;
    const entry: RouteDoc & { bodyName?: string; responseName?: string } = { ...doc };
    if (doc.body) requests.add((entry.bodyName = nameOf(doc.body, `${pascal(doc.operationId)}Request`)));
    if (doc.response) responses.add((entry.responseName = nameOf(doc.response, `${pascal(doc.operationId)}Response`)));
    docs.set(route, entry);
  }
  responses.add("ErrorResponse");

  const registry = z.registry<{ id: string }>();
  for (const [schema, name] of [...names, ...extra]) if (!registry.has(schema)) registry.add(schema, { id: name });
  const input = convert(registry, "input");
  const output = convert(registry, "output");
  const keepIn = reachable(input, requests);
  const keepOut = reachable(output, responses);
  // A schema read and answered differently (a default fills a field in) is two components: `X` answered, `XInput` read.
  const renamed = new Map<string, string>();
  for (const name of keepIn) if (keepOut.has(name) && JSON.stringify(input[name]) !== JSON.stringify(output[name])) renamed.set(name, `${name}Input`);
  const schemas: Record<string, Json> = {};
  for (const name of keepOut) schemas[name] = output[name]!;
  for (const name of keepIn) if (!keepOut.has(name) || renamed.has(name)) schemas[renamed.get(name) ?? name] = renameRefs(input[name]!, renamed);
  const requestRef = (name: string) => ({ $ref: `#/components/schemas/${renamed.get(name) ?? name}` });
  const responseRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });

  const paths: Record<string, JsonObject> = {};
  const tags = new Set<string>();
  for (const route of all) {
    const [method, template] = route.split(" ") as [string, string];
    const doc = docs.get(route);
    const { path, params } = namedPath(template);
    const parameters: Json[] = params.map((name): Json => ({
      name,
      in: "path",
      required: true,
      schema: name === "port" ? { type: "integer", minimum: 1, maximum: 65535 } : { type: "string" },
      ...(PARAM_DESCRIPTIONS[name] ? { description: PARAM_DESCRIPTIONS[name] } : {}),
    }));
    if (doc?.query) {
      const query = z.toJSONSchema(doc.query, { target: "draft-2020-12", io: "input", unrepresentable: "any" }) as { properties?: Record<string, JsonObject> };
      for (const [name, schema] of Object.entries(query.properties ?? {})) {
        const { description, ...rest } = schema;
        parameters.push({ name, in: "query", required: false, schema: rest, ...(description ? { description } : {}) });
      }
    }
    const scope = routeAuth(route) === "signed-in" ? requiredScope(method, template) : undefined;
    const status = String(doc?.status ?? 200);
    const json = (schema: Json) => ({ "application/json": { schema } });
    let success: JsonObject;
    switch (doc?.content) {
      case "ndjson":
        success = { description: "Newline-delimited JSON, one event per line.", content: { "application/x-ndjson": { schema: responseRef(doc.responseName!), itemSchema: responseRef(doc.responseName!) } } };
        break;
      case "event-stream":
        success = { description: `Server-sent events${doc.responseName ? `; each event's data is a ${doc.responseName}` : ""}.`, content: { "text/event-stream": { schema: { type: "string" }, ...(doc.responseName ? { itemSchema: responseRef(doc.responseName) } : {}) } } };
        break;
      case "gzip":
        success = { description: "A gzip archive.", content: { "application/gzip": { schema: { type: "string", contentMediaType: "application/gzip" } } } };
        break;
      case "redirect":
        success = { description: "A redirect.", headers: { Location: { schema: { type: "string" } } } };
        break;
      case "websocket":
        success = { description: "Switching to a WebSocket." };
        break;
      case "html":
        success = { description: "An HTML page.", content: { "text/html": { schema: { type: "string" } } } };
        break;
      default:
        success = doc?.responseName ? { description: doc.summary, content: json(responseRef(doc.responseName)) } : { description: "A JSON object.", content: json({ type: "object" }) };
    }
    const successStatus = doc?.content === "redirect" ? "302" : doc?.content === "websocket" ? "101" : status;
    const operation: JsonObject = {
      operationId: doc?.operationId ?? derivedOperationId(route),
      summary: doc?.summary ?? `${method} ${template}`,
      tags: [doc?.tag ?? "Other"],
      ...(doc?.description ? { description: doc.description } : {}),
      ...(parameters.length ? { parameters } : {}),
      security: security(route, method),
      ...(scope ? { "x-islet-scope": scope } : {}),
      ...(doc ? {} : { "x-islet-undocumented": true }),
      responses: {
        [successStatus]: success,
        ...(doc?.also ? { [String(doc.also.status)]: { ...success, description: doc.also.description, "x-islet-also": true } } : {}),
        ...(route === "GET /v1/environment/snapshot" ? { "204": { description: "No snapshot to restore." }, "410": ERROR_RESPONSE } : {}),
        default: ERROR_RESPONSE,
      },
    };
    if (route === "PUT /v1/environment/snapshot") operation.requestBody = { required: true, content: { "application/gzip": { schema: { type: "string", contentMediaType: "application/gzip" } } } };
    else if (doc?.bodyName) {
      const schema = schemas[renamed.get(doc.bodyName) ?? doc.bodyName] as JsonObject | undefined;
      const required = Array.isArray(schema?.required) && schema.required.length > 0;
      operation.requestBody = { required, content: json(requestRef(doc.bodyName)) };
    } else if (!doc && ["POST", "PUT", "PATCH"].includes(method)) operation.requestBody = { required: false, content: json({ type: "object" }) };
    tags.add(String((operation.tags as Json[])[0]));
    (paths[path] ??= {})[method.toLowerCase()] = operation;
  }

  return sorted({
    openapi: "3.1.1",
    info: {
      title: "Islet API",
      version: options.version ?? brokerPackage.version,
      description:
        "The Islet broker's API. Generated from the broker's routes and the protocol's schemas: `bun run generate` writes this file and the SDKs' generated code, and `bun run check` fails when either is stale.",
    },
    jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
    servers: [{ url: "/", description: "The broker's public URL (GET /.well-known/islet answers its apiBase)." }],
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: { schemas, securitySchemes: SECURITY_SCHEMES },
  }) as JsonObject;
}
