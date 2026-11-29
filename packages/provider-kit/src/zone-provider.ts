import { HangarError, PROTOCOL, type ParsedRequest, type VerbResponseInput, type ZoneKindInfo, type ZoneVerb } from "@hangar/protocol";
import { defineProvider, type Provider } from "./provider.ts";

type MaybePromise<T> = T | Promise<T>;
type ZoneHandler<V extends ZoneVerb> = (request: ParsedRequest<V>) => MaybePromise<VerbResponseInput<V>>;

/** One kind a zone plugin builds, as agents, policy and the console see it. */
export interface ZoneKindDefinition extends Partial<Omit<ZoneKindInfo, "apps">> {
  /** Dynamic: the plugin picks where (the usual case). Fixed: a named pool or lab the request names. */
  targets?: ("dynamic" | "fixed")[];
}

/**
 * A zone plugin: a provider that builds zones (VMs, devices, clusters, anything an agent can be given for a
 * while) for environments that run anywhere. It implements the four verbs every zone needs; the app verbs
 * only if its zones hold apps deployed through Hangar.
 */
export interface ZoneProviderDefinition {
  name: string;
  version?: string;
  kinds: Record<string, ZoneKindDefinition>;
  /** Build it. Return `provisioning` when it takes a while: the broker follows it with zoneStatus. */
  zoneCreate: ZoneHandler<"zoneCreate">;
  zoneStatus: ZoneHandler<"zoneStatus">;
  /** What reaches it: usually `{ kind: "env", env, files }`. Called again when a token or lease expires. */
  zoneCredentials: ZoneHandler<"zoneCredentials">;
  /** Give it back. Must be idempotent: deleting a zone that is already gone succeeds. */
  zoneDelete: ZoneHandler<"zoneDelete">;
  zoneResize?: ZoneHandler<"zoneResize">;
  apps?: { zoneDeploy: ZoneHandler<"zoneDeploy">; zoneApps: ZoneHandler<"zoneApps">; zoneRemoveApp: ZoneHandler<"zoneRemoveApp">; zoneLogs: ZoneHandler<"zoneLogs"> };
}

const noEnvironments = () => {
  throw new HangarError("unsupported_field", "this is a zone provider: it builds zones, not environments", { path: "provider" });
};

/** Turn a zone plugin into a provider any transport can serve (`serveCli`, `serveHttp`, `inProcessClient`). */
export function defineZoneProvider(definition: ZoneProviderDefinition): Provider {
  const kinds = Object.keys(definition.kinds);
  if (!kinds.length) throw new Error(`zone provider ${definition.name} defines no kinds`);
  const targets = [...new Set(Object.values(definition.kinds).flatMap((k): ("dynamic" | "fixed")[] => k.targets ?? ["dynamic"]))];
  const zoneKindInfo = Object.fromEntries(
    Object.entries(definition.kinds).map(([kind, k]) => [kind, { apps: !!definition.apps, units: k.units ?? [], options: k.options ?? {}, ...(k.description ? { description: k.description } : {}), ...(k.format ? { format: k.format } : {}) }]),
  );
  const kindOf = (kind: string) => {
    if (!definition.kinds[kind]) throw new HangarError("unsupported_field", `${definition.name} builds ${kinds.join(", ")} zones, not ${kind}`, { path: "kind" });
    return definition.kinds[kind]!;
  };
  return defineProvider(definition.name, {
    capabilities: () => ({
      provider: { name: definition.name, version: definition.version ?? "0.0.0" },
      protocols: [PROTOCOL],
      supportedFields: [],
      connectKinds: [],
      zoneKinds: kinds,
      zoneTargets: targets,
      zoneKindInfo,
    }),
    create: noEnvironments,
    resume: noEnvironments,
    pause: noEnvironments,
    delete: noEnvironments,
    status: noEnvironments,
    connect: noEnvironments,
    list: () => ({ items: [] }),
    zoneCreate: (request) => {
      const kind = kindOf(request.kind);
      if (!(kind.targets ?? ["dynamic"]).includes(request.target.mode)) throw new HangarError("unsupported_field", `${request.kind} zones take a ${(kind.targets ?? ["dynamic"]).join(" or ")} target`, { path: "target" });
      const unknown = Object.keys(request.options).filter((o) => !(o in (kind.options ?? {})));
      if (unknown.length) throw new HangarError("invalid_spec", `${request.kind} zones take no option ${unknown.join(", ")}`, { path: "options" });
      const units = Object.keys(request.size.units ?? {}).filter((u) => !(kind.units ?? []).includes(u));
      if (units.length) throw new HangarError("invalid_spec", `${request.kind} zones count ${(kind.units ?? []).join(", ") || "no units"}, not ${units.join(", ")}`, { path: "size.units" });
      return definition.zoneCreate(request);
    },
    zoneStatus: definition.zoneStatus,
    zoneCredentials: definition.zoneCredentials,
    zoneDelete: definition.zoneDelete,
    ...(definition.zoneResize ? { zoneResize: definition.zoneResize } : {}),
    ...(definition.apps ?? {}),
  });
}
