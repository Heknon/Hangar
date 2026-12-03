import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ConnectResponse,
  Environment,
  EnvironmentPage,
  environmentsQueryString,
  ForkResponse,
  HangarError,
  Resumable,
  Snapshot,
  type PauseLevel,
  type SnapshotKind,
  type RuntimeRequest,
  type Spec,
} from "@hangar/protocol";
import { BrokerClient } from "./broker.ts";
import { selectInstance } from "./config.ts";
import type { Ctx } from "./io.ts";

/**
 * The broker's environment API, as the commands use it. Results are the API's own objects: `--json` prints
 * them as they came (an environment keeps fields this CLI does not model, such as its resolved spec).
 */

/** An environment as the broker returns it: the protocol's fields, and whatever else it sent. */
export const ApiEnvironment = Environment.loose();
export type ApiEnvironment = z.infer<typeof ApiEnvironment> & { spec?: ResolvedView };
/** The parts of an environment's resolved spec the CLI shows. */
export interface ResolvedView {
  image?: string;
  hostRequirements?: { cpus?: number; memory?: string; storage?: string };
  customizations?: { hangar?: { lifecycle?: { idleTimeout?: string; ttl?: string }; region?: string; arch?: string } };
}

export interface CreateInput {
  name?: string | undefined;
  template?: string | undefined;
  spec?: Spec | undefined;
  repo?: { url: string; ref?: string } | undefined;
  useRepoConfig?: boolean | undefined;
  runtimes: RuntimeRequest[];
  labels: Record<string, string>;
  provider?: string | undefined;
}

/** `GET /v1/environments` filters, as the CLI passes them. */
export interface ListInput {
  all?: boolean | undefined;
  /** `own`: the caller's and their orgs'; `shared`: shared with them; `any` (the API's default): both. */
  scope?: "own" | "shared" | "any" | undefined;
  deleted?: boolean | undefined;
  state?: string[] | undefined;
  template?: string | undefined;
  provider?: string | undefined;
  label?: string[] | undefined;
  q?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const timedOut = (ref: string, last: Environment | undefined) =>
  new HangarError("internal", `timed out waiting for ${last?.name ?? ref}${last ? `; it is still ${last.state}` : ""}`, { retryable: true });

const envPath = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
const One = z.union([z.object({ environment: ApiEnvironment }).transform((v) => v.environment), ApiEnvironment]);
const Page = z.union([z.array(ApiEnvironment).transform((items) => ({ items })), EnvironmentPage.extend({ items: z.array(ApiEnvironment) })]);
const Items = <T extends z.ZodType>(item: T) => z.union([z.array(item), z.object({ items: z.array(item) }).transform((v) => v.items)]);

/** The broker client for the instance this command talks to; the config is read on the first request. */
export const clientFor = (ctx: Ctx) => new BrokerClient(() => selectInstance(ctx.env, ctx.instance));

export function environments(client: BrokerClient) {
  const get = (ref: string) => client.json(One, "GET", envPath(ref)) as Promise<ApiEnvironment>;
  return {
    client,
    get,
    create: (input: CreateInput) =>
      client.json(One, "POST", "/v1/environments", {
        body: {
          ...(input.name ? { name: input.name } : {}),
          requestId: randomUUID(),
          ...(input.template ? { template: input.template } : {}),
          ...(input.spec ? { spec: input.spec } : {}),
          ...(input.repo ? { repo: input.repo } : {}),
          ...(input.useRepoConfig === undefined ? {} : { useRepoConfig: input.useRepoConfig }),
          runtimes: input.runtimes,
          labels: input.labels,
          ...(input.provider ? { provider: input.provider } : {}),
        },
      }) as Promise<ApiEnvironment>,
    list: (input: ListInput) => client.json(Page, "GET", `/v1/environments${environmentsQueryString(input)}`) as Promise<{ items: ApiEnvironment[]; nextCursor?: string }>,
    resumable: () => client.json(Items(Resumable), "GET", "/v1/environments:resumable"),
    snapshots: (ref: string) => client.json(Items(Snapshot), "GET", envPath(ref, "/snapshots")),
    pause: (ref: string, level?: PauseLevel) => client.json(One, "POST", envPath(ref, ":pause"), { body: level ? { level } : {} }) as Promise<ApiEnvironment>,
    resume: (ref: string) => client.json(One, "POST", envPath(ref, ":resume"), { body: {} }) as Promise<ApiEnvironment>,
    rename: (ref: string, name: string) => client.json(One, "PATCH", envPath(ref), { body: { name } }) as Promise<ApiEnvironment>,
    delete: (ref: string, options: { keepDisk?: boolean | undefined; keepSnapshots?: boolean | undefined } = {}) =>
      client.json(One, "DELETE", envPath(ref), { query: { keepDisk: options.keepDisk ? "1" : undefined, keepSnapshots: options.keepSnapshots ? "1" : undefined } }) as Promise<ApiEnvironment>,
    saveSnapshot: (ref: string, name: string, kind: SnapshotKind) => client.json(Snapshot, "POST", envPath(ref, "/snapshots"), { body: { name, kind } }),
    restore: (ref: string, snapshot: string) => client.json(One, "POST", envPath(ref, ":restore"), { body: { snapshot } }) as Promise<ApiEnvironment>,
    deleteSnapshot: (id: string, options: { forget?: boolean } = {}) =>
      client.json(z.object({ message: z.string().optional() }).loose(), "DELETE", `/v1/snapshots/${encodeURIComponent(id)}`, { query: { forget: options.forget ? "true" : undefined } }),
    fork: (ref: string, name: string, options: { snapshot?: string | undefined; dryRun?: boolean; personal?: boolean | undefined; provider?: string | undefined; region?: string | undefined } = {}) =>
      client.json(ForkResponse.extend({ environment: ApiEnvironment.optional() }), "POST", envPath(ref, ":fork"), {
        body: {
          name,
          ...(options.snapshot ? { snapshot: options.snapshot } : {}),
          ...(options.dryRun ? { dryRun: true } : {}),
          ...(options.personal ? { personal: true } : {}),
          ...(options.provider ? { provider: options.provider } : {}),
          ...(options.region ? { overrides: { region: options.region } } : {}),
        },
      }),
    connect: (ref: string) => client.json(ConnectResponse, "POST", envPath(ref, ":connect")),
    /** Feed status changes to `done` until it returns true (it may throw to abort). */
    async follow(ref: string, done: (env: ApiEnvironment) => boolean, timeoutMs: number): Promise<ApiEnvironment> {
      const deadline = Date.now() + timeoutMs;
      let last: ApiEnvironment | undefined;
      const check = (env: ApiEnvironment) => {
        last = env;
        return done(env);
      };
      const initial = await get(ref);
      if (check(initial)) return initial;
      // Follow by envId from here: a rename while waiting must not lose the environment.
      const envId = initial.envId;
      for (;;) {
        const controller = new AbortController();
        const timer = Number.isFinite(deadline) ? setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now())) : undefined;
        try {
          if ((await client.events(envId, (env) => check(env as ApiEnvironment), controller.signal)) === "stopped") return last ?? initial;
        } catch (error) {
          if (controller.signal.aborted) throw timedOut(ref, last);
          throw error;
        } finally {
          clearTimeout(timer);
        }
        const env = await get(envId);
        if (check(env)) return env;
        if (Date.now() > deadline) throw timedOut(ref, last);
        await sleep(500);
      }
    },
  };
}
export type Environments = ReturnType<typeof environments>;
