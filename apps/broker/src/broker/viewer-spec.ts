import type { AccessRole, McpServer, Spec } from "@hangar/protocol";
import { atLeast } from "./roles.ts";

/** What a viewer sees in place of a value that may be a secret. */
export const HIDDEN = "(hidden from viewers)";

type EnvMap = Record<string, string | null>;

/** The names, each with its value hidden (a null, which unsets the name, says nothing and stays). */
const names = (map: EnvMap | undefined): EnvMap | undefined => (map ? Object.fromEntries(Object.entries(map).map(([key, value]) => [key, value === null ? null : HIDDEN])) : undefined);

const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

function mcpServer(server: McpServer | null): McpServer | null {
  if (!server) return server;
  if (server.type === "stdio") return defined({ type: "stdio" as const, command: server.command, args: server.args?.map(() => HIDDEN), env: names(server.env) });
  // A URL can carry a key in its query or its user info: a viewer sees where it goes, not how it signs in.
  let url = HIDDEN;
  try {
    const parsed = new URL(server.url);
    url = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    // Not a URL after all: hidden whole.
  }
  return defined({ type: "http" as const, url, headers: names(server.headers) });
}

/**
 * The spec as a viewer sees it. A viewer runs nothing in the environment (roles.ts), so values that may be
 * secrets stay with those who do: env maps keep their names with each value hidden (containerEnv, remoteEnv,
 * Hangar's env, MCP servers' env and headers, build args, features' options), commands and runArgs are hidden
 * whole, and fields Hangar does not know (other tools' customizations, a devcontainer.json's own extras) are
 * left out. What it is made from (image, template, repo without credentials, runtimes, size, placement) stays.
 */
export function viewerSpec<S extends Spec>(spec: S): S {
  const hangar = spec.customizations?.hangar;
  const hidden: Spec = defined({
    name: spec.name,
    image: spec.image,
    build: spec.build && defined({ dockerfile: spec.build.dockerfile, context: spec.build.context, args: names(spec.build.args) as Record<string, string> | undefined }),
    features: spec.features && Object.fromEntries(Object.keys(spec.features).map((id) => [id, HIDDEN])),
    containerEnv: names(spec.containerEnv),
    remoteEnv: names(spec.remoteEnv),
    onCreateCommand: spec.onCreateCommand && HIDDEN,
    postCreateCommand: spec.postCreateCommand && HIDDEN,
    postStartCommand: spec.postStartCommand && HIDDEN,
    hostRequirements: spec.hostRequirements,
    workspaceFolder: spec.workspaceFolder,
    remoteUser: spec.remoteUser,
    forwardPorts: (spec as { forwardPorts?: unknown }).forwardPorts,
    runArgs: (spec as { runArgs?: unknown[] }).runArgs?.map(() => HIDDEN),
    customizations: hangar && {
      hangar: defined({
        ...hangar,
        env: names(hangar.env),
        mcp: hangar.mcp && Object.fromEntries(Object.entries(hangar.mcp).map(([name, server]) => [name, mcpServer(server)])),
      }),
    },
  });
  return hidden as S;
}

/** An environment as someone with `role` on it sees it: below `user`, with its spec's values hidden. */
export function forRole<E extends object>(env: E, role: AccessRole): E {
  const spec = (env as { spec?: Spec }).spec;
  if (atLeast(role, "user") || !spec) return env;
  return { ...env, spec: viewerSpec(spec) };
}
