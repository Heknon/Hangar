import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { startBroker, type RunningBroker } from "../server.ts";
import { tempDir, testConfig, testDb, testPolicy, testTemplates } from "../testkit.ts";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { API_ROUTES } from "../broker/http.ts";
import { requiredScope } from "../broker/scopes.ts";
import { operations, typescript, type Document } from "./codegen.ts";
import { generated, stale } from "./generate.ts";
import { ROUTE_DOCS } from "./routes.ts";
import { derivedOperationId, internalRoute, namedPath, openApiDocument, routeAuth } from "./spec.ts";
import brokerPackage from "../../package.json" with { type: "json" };

type Operation = { operationId: string; security: Record<string, string[]>[]; "x-islet-scope"?: string; "x-islet-undocumented"?: boolean; parameters?: { name: string; in: string }[]; requestBody?: unknown; responses: Record<string, unknown> };
type Doc = { openapi: string; paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> } };

/** Every route, the internal ones too (what the tests check); `published` is what is served and committed. */
const doc = openApiDocument(API_ROUTES, { internal: true }) as unknown as Doc;
const published = openApiDocument(API_ROUTES) as unknown as Doc & { info: { version: string } };
const PUBLIC_ROUTES = [...API_ROUTES].filter((route) => !internalRoute(route));
const methods = (path: string) => Object.entries(doc.paths[path] ?? {});

describe("the OpenAPI document", () => {
  it("has every route the router answers, once, and nothing else", () => {
    const listed = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`));
    const expected = [...API_ROUTES].map((route) => {
      const [method, template] = route.split(" ") as [string, string];
      return `${method} ${namedPath(template).path}`;
    });
    expect(listed.sort()).toEqual(expected.sort());
    expect(doc.openapi).toBe("3.1.1");
  });

  it("documents only routes the router answers, with unique operation ids", () => {
    expect(Object.keys(ROUTE_DOCS).filter((route) => !API_ROUTES.has(route))).toEqual([]);
    const ids = Object.values(doc.paths).flatMap((ops) => Object.values(ops).map((op) => op.operationId));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lists the routes nobody has documented in routes.ts yet (they are in the document all the same)", () => {
    const undocumented = [...API_ROUTES].filter((route) => !ROUTE_DOCS[route]);
    if (undocumented.length) console.warn(`Routes with no ROUTE_DOCS entry (openapi/routes.ts), documented with a generated summary:\n${undocumented.map((route) => `  ${route}`).join("\n")}`);
    for (const route of undocumented) {
      const [method, template] = route.split(" ") as [string, string];
      expect(doc.paths[namedPath(template).path]![method.toLowerCase()], route).toMatchObject({ "x-islet-undocumented": true, tags: ["Other"] });
    }
  });

  it("takes routes added elsewhere without an edit here: summaries, unique parameter names, public discovery documents", () => {
    // Routes shaped like those other tracks added (the reviewers' list, documented since): none is in ROUTE_DOCS.
    const added = [
      "GET /.well-known/example-configuration",
      "GET /.well-known/example-keys.json",
      "GET /v1/environment/example",
      "POST /v1/environment/example-token",
      "DELETE /v1/groups/{id}/members/{id}",
      "GET /v1/orgs/{id}/receipts/{id}",
      "PUT /v1/quotas/{id}/{id}",
      "GET /v1/example-kinds",
      "GET /v1/environments/{id}/example-ports",
      "DELETE /v1/environments/{id}/example-ports/{port}",
    ];
    const more = openApiDocument([...API_ROUTES, ...added]) as unknown as Doc;
    const ops = operations(more as unknown as Document);
    expect(ops.length).toBe(PUBLIC_ROUTES.length + added.length);
    expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
    for (const route of added) {
      const [method, template] = route.split(" ") as [string, string];
      const { path, params } = namedPath(template);
      expect(new Set(params).size, route).toBe(params.length);
      const op = more.paths[path]![method.toLowerCase()]! as Operation & { summary: string };
      expect(op.summary, route).toContain(template);
      expect((op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name), route).toEqual(params);
    }
    expect(namedPath("/v1/budgets/{id}/{id}").path).toBe("/v1/budgets/{budget}/{budget2}");
    expect(namedPath("/v1/networks/{id}/members/{id}").path).toBe("/v1/networks/{network}/members/{member}");
    expect(namedPath("/v1/orgs/{id}/billing/invoices/{id}").path).toBe("/v1/orgs/{org}/billing/invoices/{invoice}");
    expect(namedPath("/v1/environments/{id}/network-ports/{port}").path).toBe("/v1/environments/{env}/network-ports/{port}");
    // Discovery documents are public, as the router answers them; the environment's own routes take its credential.
    expect(added.map((route) => [route, routeAuth(route)]).slice(0, 4)).toEqual([
      ["GET /.well-known/example-configuration", "public"],
      ["GET /.well-known/example-keys.json", "public"],
      ["GET /v1/environment/example", "environment"],
      ["POST /v1/environment/example-token", "environment"],
    ]);
    expect(more.paths["/.well-known/example-configuration"]!.get!.security).toEqual([]);
  });

  it("names every path parameter after what it is, and none twice", () => {
    expect(namedPath("/v1/environments/{id}/zones/{id}/apps/{id}/logs")).toEqual({ path: "/v1/environments/{env}/zones/{zone}/apps/{app}/logs", params: ["env", "zone", "app"] });
    expect(namedPath("/v1/catalog/templates/{id}/{id}:copy")).toEqual({ path: "/v1/catalog/templates/{author}/{name}:copy", params: ["author", "name"] });
    expect(namedPath("/v1/webhooks/{id}/deliveries/{id}:redeliver").path).toBe("/v1/webhooks/{webhook}/deliveries/{delivery}:redeliver");
    for (const [path, ops] of Object.entries(doc.paths)) {
      const names = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      expect(new Set(names).size, path).toBe(names.length);
      for (const [, op] of Object.entries(ops)) expect((op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name), path).toEqual(names);
    }
  });

  it("describes who may call each route: bearer tokens with the scope scopes.ts asks, the console's cookie with its CSRF header", () => {
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(["agentCredential", "bearerToken", "consoleSession", "cronSecret", "csrfToken", "environmentCredential", "gatewaySecret", "paddleSignature"]);
    for (const route of API_ROUTES) {
      const [method, template] = route.split(" ") as [string, string];
      const op = doc.paths[namedPath(template).path]![method.toLowerCase()]!;
      const who = routeAuth(route);
      if (who === "public") expect(op.security, route).toEqual([]);
      else if (who === "signed-in") {
        const scope = requiredScope(method, template);
        expect(op.security[0], route).toEqual({ bearerToken: scope === "any" ? [] : [scope] });
        expect(op.security[1], route).toEqual(["GET", "HEAD"].includes(method) ? { consoleSession: [] } : { consoleSession: [], csrfToken: [] });
        expect(op["x-islet-scope"], route).toBe(scope);
      } else if (route === "POST /v1/agent/enroll") expect(op.security, route).toEqual([]);
      else expect(op.security, route).toEqual([{ [{ gateway: "gatewaySecret", cron: "cronSecret", environment: "environmentCredential", "payment-provider": "paddleSignature", agent: "agentCredential" }[who]]: [] }]);
    }
    expect(methods("/v1/webhooks").map(([, op]) => op["x-islet-scope"])).toEqual(["webhooks:manage", "webhooks:manage"]);
  });

  it("resolves every $ref, and answers errors as ErrorResponse", () => {
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.filter((name) => !doc.components.schemas[name])).toEqual([]);
    for (const ops of Object.values(doc.paths)) for (const op of Object.values(ops)) expect(op.responses.default).toMatchObject({ content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } });
  });

  it("reads requests as their schemas take them (defaults optional) and answers responses as they come (open to new fields)", () => {
    const schemas = doc.components.schemas as Record<string, { required?: string[]; additionalProperties?: unknown; properties?: Record<string, unknown> }>;
    expect(schemas.WebhookRequest!.required).toEqual(["url", "events"]);
    expect(schemas.Webhook!.required).toContain("enabled");
    expect(JSON.stringify(Object.values(schemas).filter((s) => s.additionalProperties === false).map((s) => s))).not.toContain("envId");
    expect(doc.paths["/v1/webhooks"]!.post!.requestBody).toEqual({ required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookRequest" } } } });
    expect(doc.paths["/v1/environments/{env}:run"]!.post!.responses["200"]).toMatchObject({ content: { "application/x-ndjson": { itemSchema: { $ref: "#/components/schemas/RunEvent" } } } });
  });

  it("puts a route nobody documented yet in, with an operation id from its path", () => {
    const more = openApiDocument([...API_ROUTES, "POST /v1/widgets/{id}:polish"]) as unknown as Doc;
    const op = more.paths["/v1/widgets/{widget}:polish"]!.post!;
    expect(op).toMatchObject({ operationId: "postWidgetsPolish", "x-islet-undocumented": true, "x-islet-scope": "admin" });
    // The TypeScript SDK takes any object as its body, and none at all.
    expect(typescript(more as unknown as Document)).toContain("postWidgetsPolish: { params: { widget: string }; query: {}; body: Record<string, unknown>; bodyRequired: false;");
    expect(derivedOperationId("GET /v1/environments/{id}/zones")).toBe("getEnvironmentsZones");
  });

  it("publishes every route but those only the deployment's own gateway and scheduler call, with the broker's version", () => {
    const listed = Object.entries(published.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`));
    expect(listed.sort()).toEqual(PUBLIC_ROUTES.map((route) => `${route.split(" ")[0]} ${namedPath(route.split(" ")[1]!).path}`).sort());
    expect([...API_ROUTES].filter(internalRoute).sort()).toEqual([
      "GET /internal/tick/{id}",
      "GET /v1/internal/revocations",
      "GET /v1/internal/telemetry-key",
      "POST /internal/tick/{id}",
      "POST /v1/internal/activity",
      "POST /v1/internal/preview-links",
    ]);
    expect(JSON.stringify(published)).not.toContain("/internal/");
    expect(published.info.version).toBe(brokerPackage.version);
  });

  it("describes what every published route answers: no operation answers just any JSON object", () => {
    const vague: string[] = [];
    for (const [path, ops] of Object.entries(published.paths))
      for (const [method, op] of Object.entries(ops))
        for (const [status, answer] of Object.entries(op.responses as Record<string, { content?: Record<string, { schema?: unknown }> }>))
          if (status !== "default" && JSON.stringify(answer.content?.["application/json"]?.schema) === JSON.stringify({ type: "object" })) vague.push(`${method.toUpperCase()} ${path}`);
    expect(vague).toEqual([]);
    expect(published.paths["/v1/secrets"]!.get!.responses["200"]).toMatchObject({ content: { "application/json": { schema: { $ref: "#/components/schemas/SecretSourceList" } } } });
    expect(published.paths["/v1/zone-requests/{request}:approve"]!.post!).toMatchObject({ requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ZoneDecision" } } } }, responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/ZoneApproval" } } } } } });
  });

  it("says a fork answers 202, or 200 for a dry run, and the SDKs keep 202", () => {
    const fork = published.paths["/v1/environments/{env}:fork"]!.post!;
    expect(Object.keys(fork.responses).sort()).toEqual(["200", "202", "default"]);
    expect(fork.responses["200"]).toMatchObject({ description: expect.stringContaining("dry run"), "x-islet-also": true, content: { "application/json": { schema: { $ref: "#/components/schemas/ForkResponse" } } } });
    expect(operations(published as unknown as Document).find((op) => op.id === "forkEnvironment")).toMatchObject({ status: 202, response: "ForkResponse" });
  });

  it("reads the environment list's query from the protocol's own schema: label and state repeat", () => {
    const query = Object.fromEntries((published.paths["/v1/environments"]!.get!.parameters ?? []).filter((p) => p.in === "query").map((p) => [p.name, p as unknown as { schema: { type: string; items?: unknown; default?: unknown } }]));
    expect(Object.keys(query).sort()).toEqual(["all", "cursor", "deleted", "label", "limit", "provider", "q", "scope", "state", "template"]);
    expect(query.label!.schema).toEqual({ type: "array", items: { type: "string", pattern: "^[^=]+=" } });
    expect(query.state!.schema.type).toBe("array");
    expect(query.limit!.schema.default).toBe(50);
  });

  it("gives the SDKs one operation per published route", () => {
    expect(operations(doc as unknown as Document).length).toBe(API_ROUTES.size);
    const ops = operations(published as unknown as Document);
    expect(ops.length).toBe(PUBLIC_ROUTES.length);
    expect(ops.find((op) => op.id === "createWebhook")).toMatchObject({ method: "POST", path: "/v1/webhooks", status: 201, body: "WebhookRequest", response: "WebhookCreated", bodyRequired: true, scope: "webhooks:manage" });
    expect(ops.find((op) => op.id === "runCommand")).toMatchObject({ content: "ndjson", response: "RunEvent", params: ["env"] });
  });

  it("is committed as generated, with the SDKs' generated code (run `bun run generate`)", () => {
    expect(stale(generated()), "stale generated files: run `bun run generate`").toEqual([]);
  });
});

describe("GET /v1/openapi.json", () => {
  let broker: RunningBroker;
  beforeAll(async () => {
    broker = await startBroker(testConfig(tempDir()), { db: testDb(), providers: { local: inProcessClient(memoryProvider()) }, policy: testPolicy(), templates: testTemplates(), reaper: false, logger: silentLogger });
  }, 30_000);
  afterAll(() => broker?.close());

  it("answers the document, without credentials", async () => {
    const response = await fetch(`${broker.url}/v1/openapi.json`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(JSON.parse(generated()["docs/api/openapi.json"]!));
  });
});
