import { userInfo } from "node:os";
import { z } from "zod";
import {
  ConnectResponse,
  Environment,
  EnvironmentPage,
  environmentsQueryString,
  HangarError,
  type RuntimeRequest,
  type Spec,
  type Status,
} from "@hangar/protocol";
import { checkPolicy, permissivePolicy, resolveSpec, specHash } from "@hangar/core";
import { cliClient, type ProviderClient } from "@hangar/provider-kit";
import { randomUUID } from "node:crypto";
import type { BrokerClient } from "./broker.ts";
import { UsageError } from "./io.ts";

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
  all: boolean;
  deleted?: boolean | undefined;
  state?: string[] | undefined;
  template?: string | undefined;
  provider?: string | undefined;
  label?: string[] | undefined;
  q?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** What the environment commands need, served by a broker or by a provider called directly. */
export interface Backend {
  readonly mode: "broker" | "direct";
  create(input: CreateInput): Promise<Environment>;
  list(input: ListInput): Promise<EnvironmentPage>;
  /** A new environment from a recently deleted one (broker only). */
  recreate(envId: string): Promise<Environment>;
  status(envId: string): Promise<Environment>;
  start(envId: string): Promise<void>;
  stop(envId: string): Promise<void>;
  /** The environment it deleted: `envId` may be a name. */
  delete(envId: string, keepDisk: boolean): Promise<{ envId: string; name?: string }>;
  connect(envId: string): Promise<ConnectResponse>;
  /** Feed status changes to `done` until it returns true (it may throw to abort). */
  follow(envId: string, done: (env: Environment) => boolean, timeoutMs: number): Promise<Environment>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const timedOut = (envId: string, last: Environment | undefined) =>
  new HangarError("internal", `timed out waiting for ${envId}${last ? `; last state ${last.state}` : ""}`, { retryable: true });

const envPath = (envId: string, suffix = "") => `/v1/environments/${encodeURIComponent(envId)}${suffix}`;
const OneEnvironment = z.union([z.object({ environment: Environment }).transform((v) => v.environment), Environment]);
const Page = z.union([z.array(Environment).transform((items) => ({ items })), EnvironmentPage]);

export function brokerBackend(client: BrokerClient): Backend {
  const status = (envId: string) => client.json(OneEnvironment, "GET", envPath(envId));
  return {
    mode: "broker",
    create: (input) =>
      client.json(OneEnvironment, "POST", "/v1/environments", {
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
      }),
    list: (input) => client.json(Page, "GET", `/v1/environments${environmentsQueryString(input)}`),
    recreate: (envId) => client.json(OneEnvironment, "POST", envPath(envId, ":recreate")),
    status,
    start: async (envId) => void (await client.json(z.unknown(), "POST", envPath(envId, ":resume"))),
    stop: async (envId) => void (await client.json(z.unknown(), "POST", envPath(envId, ":pause"))),
    async delete(ref, keepDisk) {
      const body = await client.json(z.unknown(), "DELETE", envPath(ref), { query: { keepDisk: keepDisk ? "1" : undefined } });
      // The broker answers with the environment; an older one with nothing, and then only the ref is known.
      const gone = OneEnvironment.safeParse(body);
      return gone.success ? { envId: gone.data.envId, name: gone.data.name } : { envId: ref };
    },
    connect: (envId) => client.json(ConnectResponse, "POST", envPath(envId, ":connect")),
    async follow(envId, done, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      let last: Environment | undefined;
      const check = (env: Environment) => {
        last = env;
        return done(env);
      };
      const initial = await status(envId);
      if (check(initial)) return initial;
      for (;;) {
        const controller = new AbortController();
        const timer = Number.isFinite(deadline) ? setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now())) : undefined;
        try {
          if ((await client.events(envId, check, controller.signal)) === "stopped") return last ?? initial;
        } catch (error) {
          if (controller.signal.aborted) throw timedOut(envId, last);
          throw error;
        } finally {
          clearTimeout(timer);
        }
        const env = await status(envId);
        if (check(env)) return env;
        if (Date.now() > deadline) throw timedOut(envId, last);
        await sleep(500);
      }
    },
  };
}

export function localOwner(env: Record<string, string | undefined>): string {
  try {
    return userInfo().username;
  } catch {
    return env.USER ?? "local";
  }
}

export interface DirectOptions {
  command: string[];
  env: Record<string, string | undefined>;
  pollMs?: number;
  /** In place of the command (tests). */
  client?: ProviderClient;
}

/** Talk to a CLI provider with no broker: resolve locally with a permissive policy; owner is the local user. */
export function directBackend(options: DirectOptions): Backend {
  const client: ProviderClient = options.client ?? cliClient(options.command, { env: options.env as NodeJS.ProcessEnv });
  const owner = localOwner(options.env);
  // A provider on its own has no names: the envId stands in for one.
  const toEnv = (status: Status): Environment => ({ ...status, name: status.envId, provider: "direct", pauseLevels: [] });
  const status = async (envId: string) => toEnv(await client.call("status", { envId }));
  return {
    mode: "direct",
    async create(input) {
      if (input.template) throw new UsageError("--template needs a broker; in direct mode pass -f devcontainer.json or --image");
      if (input.provider) throw new UsageError("--provider <name> selects a broker provider; in direct mode the provider is the command itself");
      if (input.name) throw new UsageError("--name needs a broker: a provider on its own knows environments only by their envId");
      const hangar = {
        ...(input.repo ? { repo: input.repo } : {}),
        ...(input.runtimes.length ? { runtimes: input.runtimes.map((r) => (r.version ? `${r.name}@${r.version}` : r.name)) } : {}),
      };
      const resolved = resolveSpec({
        defaults: input.spec ?? {},
        ...(Object.keys(hangar).length ? { request: { customizations: { hangar } } } : {}),
      });
      const spec = checkPolicy(resolved.spec, permissivePolicy(), { user: owner, runtimes: input.runtimes });
      const { envId } = await client.call("create", {
        requestId: randomUUID(),
        owner,
        spec,
        specHash: specHash(spec),
        labels: input.labels,
        runtimes: input.runtimes,
      });
      return status(envId);
    },
    async list({ all, cursor: _cursor, limit: _limit, ...filters }) {
      if (Object.values(filters).some((value) => value !== undefined && value !== false && !(Array.isArray(value) && !value.length))) {
        throw new UsageError("filtering and --deleted need a broker; in direct mode hangar list takes --all");
      }
      return { items: (await client.call("list", all ? {} : { owner })).items.map(toEnv) };
    },
    recreate: async () => {
      throw new UsageError("recreate needs a broker: direct mode keeps no record of deleted environments");
    },
    status,
    // Without a broker an environment's name is its envId, and the environment is told so.
    start: async (envId) => void (await client.call("resume", { envId, context: { name: envId } })),
    stop: async (envId) => void (await client.call("pause", { envId })),
    delete: async (envId, keepDisk) => (await client.call("delete", { envId, ...(keepDisk ? { keepDisk } : {}) }), { envId, name: envId }),
    connect: (envId) => client.call("connect", { envId }),
    async follow(envId, done, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      let last: Environment | undefined;
      for (;;) {
        let env: Environment;
        try {
          env = await status(envId);
        } catch (error) {
          if (!(last && error instanceof HangarError && error.code === "not_found")) throw error;
          env = { ...last, state: "deleted" };
        }
        last = env;
        if (done(env)) return env;
        if (Date.now() > deadline) throw timedOut(envId, last);
        await sleep(options.pollMs ?? 250);
      }
    },
  };
}
