import { randomBytes } from "node:crypto";
import {
  durationMs,
  HangarError,
  ZoneDeploy,
  ZoneRequest,
  ZoneSize,
  type ZoneApp,
  type ZoneKind,
  zoneLabels,
  type Policy,
  type Zone,
  type ZoneApproval,
  type ZoneCredentials,
  type ZoneKindInfo,
  type VerbResponse,
} from "@hangar/protocol";
import { canApprove, parseSize, decideExtend, decideZone, matchZoneRule, mayDecide, zoneRuleByName, type CountedZone, type ZoneContext, type ZoneDecision } from "@hangar/core";
import type { ProviderClient } from "@hangar/provider-kit";
import type { Logger } from "@hangar/telemetry";
import type { Principal } from "./auth.ts";
import type { EnvRow, Store, ZoneRequestRow, ZoneRow } from "./store.ts";

/** States that hold capacity (count against limits and budgets). */
const HOLDING = new Set(["provisioning", "ready", "checkpoint", "releasing"]);
const LIVE = new Set(["pending", ...HOLDING]);
const CAPABILITIES_TTL_MS = 60_000;
type Capabilities = VerbResponse<"capabilities">;
/** A provider that may build the zone: its name (undefined: the environment's own) and what it builds. */
interface Candidate {
  name: string | undefined;
  /** The environment's provider name, for its own candidate. */
  envProvider?: string;
  client: ProviderClient;
  caps: Capabilities;
}
const id = (prefix: string) => `${prefix}${randomBytes(8).toString("hex").slice(0, 12)}`;

export interface ZonesOptions {
  store: Store;
  policy: Policy;
  now: () => number;
  providerFor: (env: EnvRow) => Promise<ProviderClient>;
  /** Providers that build zones for any environment, by name: plugins and the shared environment providers. */
  zoneProviders?: Record<string, ProviderClient>;
  /** Whether an environment counts as in use: zones follow it. */
  envActive: (env: EnvRow) => boolean;
  /** Throws `plan_required` unless the owner's plan has zones (cloud mode); absent, everyone may. */
  entitled?: (owner: string, createdBy: string | undefined) => Promise<void>;
  /** A request that needed approval was decided (approved, denied) or expired, this long after it was made. */
  onDecided?: (seconds: number, decision: "approved" | "denied" | "expired") => void;
  audit: (actor: string, action: string, envId: string, result: string) => void;
  logger: Logger;
}

/**
 * Zones: capacity an environment requests beyond its own pod. The template is the ceiling, policy grants
 * within its limits and sends the rest to an approver. A zone follows its environment (released when the
 * environment is deleted, or idle and the zone not touched), and a maxLifetime checkpoint asks the agent,
 * then an approver, to justify more time: silence releases it.
 */
export class Zones {
  readonly #o: ZonesOptions;
  readonly #caps = new WeakMap<ProviderClient, { at: number; caps: Promise<Capabilities> }>();

  constructor(options: ZonesOptions) {
    this.#o = options;
  }

  get #iso() {
    return new Date(this.#o.now()).toISOString();
  }

  /** Policy lets someone have zones at all (so environments need a credential to ask). */
  get possible(): boolean {
    return this.#o.policy.zones.default === "allow" || this.#o.policy.zones.rules.length > 0;
  }

  async #context(env: EnvRow, exclude?: string): Promise<ZoneContext> {
    const live = (await this.#o.store.liveZones()).filter((z) => HOLDING.has(z.state) && z.zoneId !== exclude);
    const counted = (z: ZoneRow): CountedZone => ({ zoneId: z.zoneId, envId: z.envId, rule: z.rule, target: z.target, size: z.size });
    return {
      user: env.owner,
      template: env.template,
      ceiling: env.spec.customizations.hangar.zones,
      envZones: live.filter((z) => z.envId === env.envId).map(counted),
      ruleZones: (rule) => live.filter((z) => z.rule === rule).map(counted),
      inNamespace: (namespace) => {
        const zone = live.find((z) => z.target.mode === "fixed" && z.target.namespace === namespace);
        return zone && counted(zone);
      },
    };
  }

  #deny(decision: Extract<ZoneDecision, { decision: "deny" }>): never {
    throw new HangarError(decision.code, decision.reason, decision.path ? { path: decision.path } : {});
  }

  async #pending(zoneId: string): Promise<ZoneRequestRow[]> {
    return this.#o.store.pendingZoneRequests(zoneId);
  }

  async view(zone: ZoneRow): Promise<Zone> {
    const pending = (await this.#pending(zone.zoneId)).map(approvalView);
    return {
      zoneId: zone.zoneId,
      envId: zone.envId,
      owner: zone.owner,
      kind: zone.kind,
      target: zone.target,
      size: zone.size,
      options: zone.options,
      ...(zone.zoneProvider ? { provider: zone.zoneProvider } : {}),
      ...(await this.#kindInfo(zone)),
      state: zone.state,
      ...(zone.handle ? { handle: zone.handle } : {}),
      rule: zone.rule,
      reason: zone.reason,
      createdAt: zone.createdAt,
      ...(zone.expiresAt ? { expiresAt: zone.expiresAt } : {}),
      ...(zone.keepUntil ? { keepUntil: zone.keepUntil } : {}),
      ...(zone.checkpoint ? { checkpoint: zone.checkpoint } : {}),
      pending,
      labels: zoneLabels(zone.zoneId, zone.envId),
      warnings: zone.warnings,
      ...(zone.message ? { message: zone.message } : {}),
    };
  }

  async list(env: EnvRow): Promise<Zone[]> {
    return Promise.all((await this.#o.store.zonesOfEnv(env.envId)).map(async (z) => this.view(await this.#follow(env, z))));
  }

  async #mustGet(env: EnvRow, zoneId: string): Promise<ZoneRow> {
    const zone = await this.#o.store.getZone(zoneId);
    if (!zone || zone.envId !== env.envId) throw new HangarError("not_found", `zone ${zoneId} not found`);
    return zone;
  }

  async get(env: EnvRow, zoneId: string): Promise<Zone> {
    return this.view(await this.#follow(env, await this.#mustGet(env, zoneId)));
  }

  /**
   * A zone still provisioning (a VM booting, a device being flashed): ask its provider how it is doing and
   * record ready, failed or gone. Agents waiting on it see the change on their next look.
   */
  async #follow(env: EnvRow, zone: ZoneRow): Promise<ZoneRow> {
    if (zone.state !== "provisioning" || !zone.handle) return zone;
    try {
      const status = await (await this.#client(env, zone)).call("zoneStatus", { zoneId: zone.zoneId });
      if (status.state === "provisioning") return zone;
      const fields =
        status.state === "ready"
          ? { state: "ready" as const, ...(status.handle ? { handle: status.handle } : {}), ...(status.message ? { message: status.message } : {}) }
          : status.state === "failed"
            ? { state: "failed" as const, message: status.message ?? "the zone provider could not set it up" }
            : { state: "released" as const, message: status.message ?? "the zone provider no longer has it" };
      await this.#o.store.updateZone(zone.zoneId, fields);
      this.#o.audit("system", `zones.${fields.state}:${zone.zoneId}`, zone.envId, "ok");
      return (await this.#o.store.getZone(zone.zoneId))!;
    } catch (error) {
      this.#o.logger.warn("Reading a zone's status failed; the next look tries again", { zone_id: zone.zoneId, error });
      return zone;
    }
  }

  #capabilities(client: ProviderClient): Promise<Capabilities> {
    const cached = this.#caps.get(client);
    if (cached && this.#o.now() - cached.at < CAPABILITIES_TTL_MS) return cached.caps;
    const caps = client.call("capabilities", {});
    caps.catch(() => this.#caps.delete(client));
    this.#caps.set(client, { at: this.#o.now(), caps });
    return caps;
  }

  /** Who may build zones for this environment: its own provider first, then every zone provider, each once. */
  async #candidates(env: EnvRow): Promise<Candidate[]> {
    const own = await this.#o.providerFor(env).catch(() => undefined);
    const named = Object.entries(this.#o.zoneProviders ?? {}).filter(([, client]) => client !== own);
    const all: { name: string | undefined; envProvider?: string; client: ProviderClient }[] = [...(own ? [{ name: undefined, envProvider: env.provider, client: own }] : []), ...named.map(([name, client]) => ({ name, client }))];
    const out: Candidate[] = [];
    for (const c of all) {
      const caps = await this.#capabilities(c.client).catch((error: unknown) => (this.#o.logger.warn("A zone provider did not answer capabilities, so it is skipped", { provider: c.name ?? (env.providerScope === "shared" ? env.provider : "user"), error }), undefined));
      if (caps?.zoneKinds.length) out.push({ ...c, caps });
    }
    return out;
  }

  /** The client that built a zone, whoever asks: its zone provider, or the environment's own. */
  async #client(env: EnvRow, zone: Pick<ZoneRow, "zoneProvider">): Promise<ProviderClient> {
    if (!zone.zoneProvider) return this.#o.providerFor(env);
    const client = this.#o.zoneProviders?.[zone.zoneProvider];
    if (!client) throw new HangarError("backend_unavailable", `zone provider ${zone.zoneProvider} is no longer configured`);
    return client;
  }

  async #kindInfo(zone: ZoneRow): Promise<{ kindInfo?: ZoneKindInfo }> {
    const client = zone.zoneProvider ? this.#o.zoneProviders?.[zone.zoneProvider] : undefined;
    const caps = client ? await this.#capabilities(client).catch(() => undefined) : undefined;
    const info = caps?.zoneKindInfo[zone.kind] ?? BUILT_IN[zone.kind];
    return info ? { kindInfo: info } : {};
  }

  /**
   * The kind the environment gets: the asked one, or the first a candidate builds that the template allows.
   * Checked against the providers before anyone is asked to approve it.
   */
  async #kind(env: EnvRow, asked: ZoneKind | undefined, mode: string): Promise<{ kind: ZoneKind; candidates: Candidate[] }> {
    const candidates = await this.#candidates(env);
    const allowed = env.spec.customizations.hangar.zones?.kinds;
    const builds = (c: Candidate, kind: string) => c.caps.zoneKinds.includes(kind) && c.caps.zoneTargets.includes(mode as never);
    const kind = asked ?? candidates.flatMap((c) => c.caps.zoneKinds.filter((k) => builds(c, k))).find((k) => !allowed || allowed.includes(k));
    const able = kind ? candidates.filter((c) => builds(c, kind)) : [];
    if (!kind || !able.length) {
      const offered = [...new Set(candidates.flatMap((c) => c.caps.zoneKinds))];
      throw new HangarError("unsupported_field", `no zone provider here builds ${mode} ${asked ?? ""} zones (kinds on offer: ${offered.join(", ") || "none"})`.replace("  ", " "), { path: "zones" });
    }
    return { kind, candidates: able };
  }

  /**
   * The kinds this environment may ask for, and from which provider: what an agent reads before it asks.
   * A kind is listed when a provider builds it, the template allows it and a policy rule has a target for it.
   */
  async kinds(env: EnvRow): Promise<{ kind: string; provider: string; targets: string[]; info: ZoneKindInfo }[]> {
    const ceiling = env.spec.customizations.hangar.zones;
    if (!ceiling) return [];
    const rule = matchZoneRule(this.#o.policy, env.owner, env.template);
    if (!rule) return [];
    const out: { kind: string; provider: string; targets: string[]; info: ZoneKindInfo }[] = [];
    for (const c of await this.#candidates(env)) {
      for (const kind of c.caps.zoneKinds) {
        if (out.some((k) => k.kind === kind) || (ceiling.kinds && !ceiling.kinds.includes(kind))) continue;
        const targets = rule.targets.filter((t) => (!t.kinds || t.kinds.includes(kind)) && (!t.provider || t.provider === (c.name ?? env.provider)));
        if (!targets.length) continue;
        const info = c.caps.zoneKindInfo[kind] ?? BUILT_IN[kind] ?? { apps: false, units: [], options: {} };
        out.push({ kind, provider: c.name ?? env.provider, targets: targets.map((t) => (t.mode === "fixed" ? `fixed:${t.namespace}` : t.mode)), info });
      }
    }
    return out;
  }

  /** Which of the able providers builds it: the one the policy target names, or the first. */
  #pick(candidates: Candidate[], target: { provider?: string | undefined } | undefined, kind: string): Candidate {
    if (!target?.provider) return candidates[0]!;
    const named = candidates.find((c) => c.name === target.provider || (c.name === undefined && c.envProvider === target.provider));
    if (!named) throw new HangarError("policy_denied", `policy builds ${kind} zones on ${target.provider}, which cannot build this one`, { path: "zones" });
    return named;
  }

  /** Make the zone on the backend: from granted (or approved) to ready. */
  async #provision(env: EnvRow, zone: ZoneRow): Promise<void> {
    const client = await this.#client(env, zone);
    const rule = zoneRuleByName(this.#o.policy, zone.rule);
    const expiresIn = zone.duration ?? rule?.maxLifetime;
    try {
      const created = await client.call("zoneCreate", {
        zoneId: zone.zoneId,
        envId: env.envId,
        owner: env.owner,
        kind: zone.kind,
        target: zone.target,
        size: zone.size,
        options: zone.options,
        // Only the environment's own provider can reach (and open egress for) the environment itself.
        env: { local: zone.zoneProvider === undefined },
      });
      await this.#o.store.updateZone(zone.zoneId, {
        state: created.state,
        handle: created.handle,
        warnings: [...zone.warnings, ...created.warnings],
        ...(expiresIn ? { expiresAt: new Date(this.#o.now() + durationMs(expiresIn)).toISOString() } : {}),
      });
      this.#o.audit(env.owner, `zones.create:${zone.zoneId}`, env.envId, "ok");
    } catch (error) {
      const wrapped = HangarError.wrap(error);
      await this.#o.store.updateZone(zone.zoneId, { state: "failed", message: wrapped.message });
      this.#o.audit(env.owner, `zones.create:${zone.zoneId}`, env.envId, wrapped.code);
      throw wrapped;
    }
  }

  async #ask(zone: ZoneRow, type: ZoneRequestRow["type"], decision: Extract<ZoneDecision, { decision: "approve" }>, extra: { size?: ZoneSize; until?: string; reason: string; decideIn: string }): Promise<ZoneRequestRow> {
    const row: ZoneRequestRow = {
      id: id("zr-"),
      zoneId: zone.zoneId,
      envId: zone.envId,
      owner: zone.owner,
      type,
      size: extra.size,
      until: extra.until,
      reason: extra.reason,
      exceeds: decision.exceeds,
      rule: decision.rule.name,
      state: "pending",
      createdAt: this.#iso,
      decideBy: new Date(this.#o.now() + durationMs(extra.decideIn)).toISOString(),
      decidedBy: undefined,
      note: undefined,
    };
    await this.#o.store.insertZoneRequest(row);
    this.#o.audit(zone.owner, `zones.ask:${type}:${zone.zoneId}`, zone.envId, "pending");
    return row;
  }

  /** An agent asks for a zone: granted at once within policy's limits, sent to an approver beyond them, or refused. */
  async request(env: EnvRow, body: unknown): Promise<Zone> {
    await this.#o.entitled?.(env.owner, env.createdBy);
    const parsed = ZoneRequest.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new HangarError("invalid_spec", `zone request: ${issue.path.join(".") || "(root)"}: ${issue.message}`, { path: issue.path.join(".") });
    }
    const { kind, candidates } = await this.#kind(env, parsed.data.kind, parsed.data.target.mode);
    const ask = { ...parsed.data, kind };
    const decision = decideZone(this.#o.policy, await this.#context(env), ask);
    if (decision.decision === "deny") this.#deny(decision);
    const chosen = this.#pick(candidates, decision.target, kind);
    const info = chosen.caps.zoneKindInfo[kind];
    const unknown = Object.keys(ask.options ?? {}).filter((o) => info && !(o in info.options));
    if (unknown.length) throw new HangarError("invalid_spec", `${kind} zones take no option ${unknown.join(", ")} (they take ${Object.keys(info!.options).join(", ") || "none"})`, { path: "options" });
    const zone: ZoneRow = {
      zoneId: id("z-"),
      envId: env.envId,
      owner: env.owner,
      kind: ask.kind,
      target: ask.target,
      size: ask.size,
      options: ask.options ?? {},
      zoneProvider: chosen.name,
      state: decision.decision === "grant" ? "provisioning" : "pending",
      handle: undefined,
      rule: decision.rule.name,
      reason: ask.reason,
      duration: ask.duration,
      createdAt: this.#iso,
      expiresAt: undefined,
      keepUntil: undefined,
      checkpoint: undefined,
      warnings: [],
      message: undefined,
    };
    await this.#o.store.insertZone(zone);
    if (decision.decision === "grant") await this.#provision(env, zone);
    else await this.#ask(zone, "create", decision, { size: ask.size, reason: ask.reason, decideIn: this.#o.policy.zones.approvalTimeout });
    return this.view((await this.#o.store.getZone(zone.zoneId))!);
  }

  /** More (or less) of a zone: within limits at once, beyond them for an approver. Shrinking is always granted. */
  async resize(env: EnvRow, zoneId: string, body: unknown): Promise<Zone> {
    const zone = await this.#mustGet(env, zoneId);
    if (!HOLDING.has(zone.state)) throw new HangarError("conflict", `zone ${zoneId} is ${zone.state}`);
    const { size, reason } = parseOr(body, (b) => ({ size: ZoneSize.parse((b as { size?: unknown }).size), reason: String((b as { reason?: unknown }).reason ?? "") }));
    if (!reason) throw new HangarError("invalid_spec", "a resize needs a reason, for the approver", { path: "reason" });
    // Growing a zone is using zones (a Team feature in cloud mode); shrinking one is always allowed.
    if (grows(zone.size, size)) await this.#o.entitled?.(env.owner, env.createdBy);
    const decision = decideZone(this.#o.policy, await this.#context(env, zone.zoneId), { kind: zone.kind, target: zone.target, size });
    if (decision.decision === "deny") this.#deny(decision);
    if (decision.decision === "grant") {
      await (await this.#client(env, zone)).call("zoneResize", { zoneId, size });
      await this.#o.store.updateZone(zoneId, { size });
      this.#o.audit(env.owner, `zones.resize:${zoneId}`, env.envId, "ok");
    } else {
      await this.#ask(zone, "resize", decision, { size, reason, decideIn: this.#o.policy.zones.approvalTimeout });
    }
    return this.view((await this.#o.store.getZone(zoneId))!);
  }

  /** Answer the maxLifetime checkpoint (or move it ahead early): `by` from the current expiry. */
  async extend(env: EnvRow, zoneId: string, body: unknown): Promise<Zone> {
    const zone = await this.#mustGet(env, zoneId);
    if (!HOLDING.has(zone.state)) throw new HangarError("conflict", `zone ${zoneId} is ${zone.state}`);
    if (!zone.expiresAt) throw new HangarError("conflict", `zone ${zoneId} has no lifetime checkpoint to extend`);
    const { by, reason } = parseOr(body, (b) => ({ by: String((b as { by?: unknown }).by ?? ""), reason: String((b as { reason?: unknown }).reason ?? "") }));
    if (!/^\d+(s|m|h|d)$/.test(by)) throw new HangarError("invalid_spec", "extend needs `by`, a duration like 4h", { path: "by" });
    if (!reason) throw new HangarError("invalid_spec", "an extension needs a reason, for the approver", { path: "reason" });
    // More lifetime is using zones (a Team feature in cloud mode); running out the lifetime it has is not.
    await this.#o.entitled?.(env.owner, env.createdBy);
    const until = new Date(Math.max(Date.parse(zone.expiresAt), this.#o.now()) + durationMs(by)).toISOString();
    const decision = decideExtend(this.#o.policy, zone.rule, zone.createdAt, until);
    if (decision.decision === "deny") this.#deny(decision);
    if (decision.decision === "grant") {
      await this.#o.store.updateZone(zoneId, { expiresAt: until, checkpoint: null, state: zone.state === "checkpoint" ? "ready" : zone.state });
      this.#o.audit(env.owner, `zones.extend:${zoneId}`, env.envId, "ok");
    } else {
      const rule = decision.rule;
      const request = await this.#ask(zone, "extend", decision, { until, reason, decideIn: rule.onMaxLifetime.approvalResponse });
      // The agent answered: from here the clock is the approver's.
      if (zone.state === "checkpoint") await this.#o.store.updateZone(zoneId, { checkpoint: { respondBy: request.decideBy, waitingFor: "approver" } });
    }
    return this.view((await this.#o.store.getZone(zoneId))!);
  }

  /** Keep a zone past its environment going idle (an unattended soak test), up to its checkpoint. */
  async touch(env: EnvRow, zoneId: string, body: unknown): Promise<Zone> {
    const zone = await this.#mustGet(env, zoneId);
    if (!HOLDING.has(zone.state)) throw new HangarError("conflict", `zone ${zoneId} is ${zone.state}`);
    const { for: span } = parseOr(body, (b) => ({ for: String((b as { for?: unknown }).for ?? "1h") }));
    if (!/^\d+(s|m|h|d)$/.test(span)) throw new HangarError("invalid_spec", "touch takes `for`, a duration like 2h", { path: "for" });
    const until = this.#o.now() + durationMs(span);
    const capped = zone.expiresAt ? Math.min(until, Date.parse(zone.expiresAt)) : until;
    await this.#o.store.updateZone(zoneId, { keepUntil: new Date(capped).toISOString() });
    return this.view((await this.#o.store.getZone(zoneId))!);
  }

  async #ready(env: EnvRow, zoneId: string): Promise<ZoneRow> {
    const zone = await this.#mustGet(env, zoneId);
    if (zone.state !== "ready" && zone.state !== "checkpoint") throw new HangarError("conflict", `zone ${zoneId} is ${zone.state}, not ready`);
    return zone;
  }

  /** Deploy (create or update) an app: Hangar is the only writer in a zone, so it knows everything to remove. */
  async deploy(env: EnvRow, zoneId: string, body: unknown, actor: string): Promise<ZoneApp> {
    const zone = await this.#ready(env, zoneId);
    const parsed = ZoneDeploy.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new HangarError("invalid_spec", `deploy: ${issue.path.join(".") || "(root)"}: ${issue.message}`, { path: issue.path.join(".") });
    }
    const provider = await this.#client(env, zone);
    try {
      const app = await provider.call("zoneDeploy", { zoneId, app: parsed.data.app, manifest: parsed.data.manifest });
      this.#o.audit(actor, `zones.deploy:${zoneId}:${parsed.data.app}`, env.envId, "ok");
      return app;
    } catch (error) {
      this.#o.audit(actor, `zones.deploy:${zoneId}:${parsed.data.app}`, env.envId, HangarError.wrap(error).code);
      throw error;
    }
  }

  async apps(env: EnvRow, zoneId: string): Promise<ZoneApp[]> {
    const zone = await this.#mustGet(env, zoneId);
    if (zone.state !== "ready" && zone.state !== "checkpoint") return [];
    return (await (await this.#client(env, zone)).call("zoneApps", { zoneId })).items;
  }

  async removeApp(env: EnvRow, zoneId: string, app: string, actor: string): Promise<{ removed: string[] }> {
    const zone = await this.#ready(env, zoneId);
    const result = await (await this.#client(env, zone)).call("zoneRemoveApp", { zoneId, app });
    this.#o.audit(actor, `zones.remove-app:${zoneId}:${app}`, env.envId, "ok");
    return result;
  }

  async logs(env: EnvRow, zoneId: string, app: string, tail: number): Promise<{ sources: { source: string; lines: string[] }[] }> {
    const zone = await this.#ready(env, zoneId);
    return (await this.#client(env, zone)).call("zoneLogs", { zoneId, app, tail });
  }

  async credentials(env: EnvRow, zoneId: string): Promise<ZoneCredentials> {
    const zone = await this.#mustGet(env, zoneId);
    if (zone.state !== "ready" && zone.state !== "checkpoint") throw new HangarError("conflict", `zone ${zoneId} is ${zone.state}, not ready`);
    return (await this.#client(env, zone)).call("zoneCredentials", { zoneId });
  }

  /** Release: the backend's objects go, pending requests expire. Idempotent. */
  async release(env: EnvRow, zoneId: string, actor: string, why: string): Promise<Zone> {
    const zone = await this.#mustGet(env, zoneId);
    for (const request of await this.#pending(zoneId)) await this.#o.store.decideZoneRequest(request.id, "expired", undefined, why, this.#iso);
    if (zone.state === "released" || zone.state === "denied" || zone.state === "failed") return this.view(zone);
    if (zone.state === "pending") {
      await this.#o.store.updateZone(zoneId, { state: "denied", message: why });
      return this.view((await this.#o.store.getZone(zoneId))!);
    }
    await this.#o.store.updateZone(zoneId, { state: "releasing", message: why });
    const result = await (await this.#client(env, zone)).call("zoneDelete", { zoneId });
    await this.#o.store.updateZone(zoneId, {
      state: "released",
      checkpoint: null,
      message: why,
      ...(result.removed.length ? { message: `${why}; removed ${result.removed.join(", ")}` } : {}),
    });
    this.#o.audit(actor, `zones.release:${zoneId}`, env.envId, "ok");
    return this.view((await this.#o.store.getZone(zoneId))!);
  }

  /** Every live zone of an environment, e.g. when it is deleted. */
  async releaseAll(env: EnvRow, actor: string, why: string): Promise<void> {
    for (const zone of await this.#o.store.zonesOfEnv(env.envId)) {
      if (LIVE.has(zone.state)) await this.release(env, zone.zoneId, actor, why).catch((error: unknown) => this.#o.logger.warn("Releasing a zone failed; the reaper tries again", { zone_id: zone.zoneId, error }));
    }
  }

  /** Each environment's live zones and pending requests, for the environment list. */
  async summary(): Promise<Map<string, { live: number; pending: number }>> {
    const out = new Map<string, { live: number; pending: number }>();
    const entry = (envId: string) => out.get(envId) ?? (out.set(envId, { live: 0, pending: 0 }), out.get(envId)!);
    for (const zone of await this.#o.store.liveZones()) if (HOLDING.has(zone.state)) entry(zone.envId).live++;
    for (const request of await this.#o.store.pendingZoneRequests()) entry(request.envId).pending++;
    return out;
  }

  /** Whether this user approves zone requests at all (any rule's approvers, policy's, or an admin). */
  isApprover(user: Principal): boolean {
    if (user.admin) return true;
    return this.#o.policy.zones.rules.some((r) => r.ownerMayApprove || canApprove(this.#o.policy, r.name, user.id, false)) || canApprove(this.#o.policy, "default", user.id, false);
  }

  // ---- approvers ----

  async approvals(user: Principal): Promise<ZoneApproval[]> {
    return (await this.#o.store.pendingZoneRequests()).filter((r) => mayDecide(this.#o.policy, r, user.id, user.admin)).map(approvalView);
  }

  async decide(user: Principal, requestId: string, approve: boolean, body: unknown, envOf: (envId: string) => Promise<EnvRow | undefined>): Promise<ZoneApproval> {
    const request = await this.#o.store.getZoneRequest(requestId);
    if (!request) throw new HangarError("not_found", `zone request ${requestId} not found`);
    if (!mayDecide(this.#o.policy, request, user.id, user.admin)) {
      if (request.owner === user.id) throw new HangarError("forbidden", "you cannot approve your own zone request; its rule's approvers decide it");
      throw new HangarError("not_found", `zone request ${requestId} not found`);
    }
    const note = typeof (body as { note?: unknown })?.note === "string" ? (body as { note: string }).note.slice(0, 500) : undefined;
    // A pending request whose owner's Team has lapsed since is not approved: it can only be denied.
    if (approve) await this.#o.entitled?.(request.owner, undefined);
    if (!(await this.#o.store.decideZoneRequest(requestId, approve ? "approved" : "denied", user.id, note, this.#iso))) {
      throw new HangarError("conflict", `zone request ${requestId} was already decided`);
    }
    this.#o.audit(user.id, `zones.${approve ? "approve" : "deny"}:${request.type}:${request.zoneId}`, request.envId, "ok");
    this.#o.onDecided?.((this.#o.now() - Date.parse(request.createdAt)) / 1000, approve ? "approved" : "denied");
    const zone = await this.#o.store.getZone(request.zoneId);
    const env = await envOf(request.envId);
    if (zone && env) await this.#apply(env, zone, request, approve, note);
    return approvalView((await this.#o.store.getZoneRequest(requestId))!);
  }

  async #apply(env: EnvRow, zone: ZoneRow, request: ZoneRequestRow, approve: boolean, note: string | undefined): Promise<void> {
    if (request.type === "create") {
      if (!approve) return void (await this.#o.store.updateZone(zone.zoneId, { state: "denied", message: note ?? "an approver denied the request" }));
      await this.#o.store.updateZone(zone.zoneId, { state: "provisioning" });
      await this.#provision(env, zone).catch(() => undefined);
    } else if (request.type === "resize") {
      if (approve && request.size && HOLDING.has(zone.state)) {
        await (await this.#client(env, zone)).call("zoneResize", { zoneId: zone.zoneId, size: request.size });
        await this.#o.store.updateZone(zone.zoneId, { size: request.size });
      }
    } else if (approve && request.until) {
      await this.#o.store.updateZone(zone.zoneId, { expiresAt: request.until, checkpoint: null, ...(zone.state === "checkpoint" ? { state: "ready" } : {}) });
    } else if (!approve && zone.state === "checkpoint") {
      // Refused more time: the zone ends at its checkpoint (now, if that has passed).
      await this.#o.store.updateZone(zone.zoneId, { checkpoint: { respondBy: zone.expiresAt ?? this.#iso, waitingFor: "agent" } });
    }
  }

  // ---- the reaper ----

  /**
   * Run every reaper pass. Expires unanswered requests, releases zones of deleted or idle environments,
   * opens the maxLifetime checkpoint, and releases zones whose checkpoint went unanswered. Returns what it released.
   */
  async tick(envOf: (envId: string) => Promise<EnvRow | undefined>): Promise<string[]> {
    const now = this.#o.now();
    const released: string[] = [];
    const release = async (env: EnvRow, zone: ZoneRow, why: string) => {
      await this.release(env, zone.zoneId, "system", why).then(
        () => released.push(zone.zoneId),
        (error: unknown) => this.#o.logger.warn("Releasing a zone failed; the reaper tries again", { zone_id: zone.zoneId, error }),
      );
    };

    for (const request of await this.#o.store.pendingZoneRequests()) {
      if (Date.parse(request.decideBy) > now) continue;
      if (!(await this.#o.store.decideZoneRequest(request.id, "expired", undefined, "no approver answered in time", this.#iso))) continue;
      this.#o.onDecided?.((now - Date.parse(request.createdAt)) / 1000, "expired");
      const zone = await this.#o.store.getZone(request.zoneId);
      const env = await envOf(request.envId);
      if (!zone || !env) continue;
      if (request.type === "create") await this.#o.store.updateZone(zone.zoneId, { state: "denied", message: "no approver answered in time" });
      // An extension nobody approved: the agent did ask, but nobody is watching, so the checkpoint ends it.
      if (request.type === "extend" && zone.state === "checkpoint") await release(env, zone, "the extension went unapproved past its deadline");
    }

    for (const listed of await this.#o.store.liveZones()) {
      if (!HOLDING.has(listed.state) || listed.state === "releasing") continue;
      const env = await envOf(listed.envId);
      const zone = env ? await this.#follow(env, listed) : listed;
      if (!HOLDING.has(zone.state)) continue;
      if (!env) {
        // No row to route through to a provider: nothing more Hangar can do but record it.
        await this.#o.store.updateZone(zone.zoneId, { state: "released", message: "its environment is gone" });
        continue;
      }
      if (env.state === "deleted" || env.desiredState === "deleted") {
        await release(env, zone, "its environment was deleted");
        continue;
      }
      if (!this.#o.envActive(env) && !(zone.keepUntil && Date.parse(zone.keepUntil) > now)) {
        await release(env, zone, "its environment is no longer active and the zone was not kept");
        continue;
      }
      if (!zone.expiresAt) continue;
      const rule = zoneRuleByName(this.#o.policy, zone.rule);
      const agentResponse = durationMs(rule?.onMaxLifetime.agentResponse ?? "15m");
      const expires = Date.parse(zone.expiresAt);
      if (zone.state === "ready" && now >= expires - agentResponse) {
        await this.#o.store.updateZone(zone.zoneId, { state: "checkpoint", checkpoint: { respondBy: zone.expiresAt, waitingFor: "agent" } });
        this.#o.audit("system", `zones.checkpoint:${zone.zoneId}`, zone.envId, "open");
      } else if (zone.state === "checkpoint" && zone.checkpoint?.waitingFor === "agent" && now >= Date.parse(zone.checkpoint.respondBy)) {
        await release(env, zone, "nobody answered the lifetime checkpoint");
      }
    }
    return released;
  }
}

function parseOr<T>(body: unknown, parse: (b: unknown) => T): T {
  try {
    return parse(body ?? {});
  } catch (error) {
    throw new HangarError("invalid_spec", `invalid request: ${(error as Error).message.split("\n")[0]}`);
  }
}

export const approvalView = (r: ZoneRequestRow): ZoneApproval => ({
  id: r.id,
  zoneId: r.zoneId,
  envId: r.envId,
  owner: r.owner,
  type: r.type,
  ...(r.size ? { size: r.size } : {}),
  ...(r.until ? { until: r.until } : {}),
  reason: r.reason,
  exceeds: r.exceeds,
  rule: r.rule,
  state: r.state,
  createdAt: r.createdAt,
  decideBy: r.decideBy,
  ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
  ...(r.note ? { note: r.note } : {}),
});

/** What the built-in kinds are, for zones whose provider does not say. */
const BUILT_IN: Record<string, ZoneKindInfo> = {
  namespace: { description: "A Kubernetes namespace", apps: true, format: "Kubernetes manifests (YAML)", units: [], options: {} },
  compose: { description: "A compose project network", apps: true, format: "a compose file (YAML)", units: [], options: {} },
};

/** Whether `next` asks for more of anything than `current` has. */
export function grows(current: ZoneSize | undefined, next: ZoneSize): boolean {
  const more = (a: number | undefined, b: number | undefined) => b !== undefined && (a === undefined || b > a);
  if (more(current?.cpus, next.cpus) || more(current?.pods, next.pods)) return true;
  if (next.memory !== undefined && (current?.memory === undefined || parseSize(next.memory) > parseSize(current.memory))) return true;
  return Object.entries(next.units ?? {}).some(([unit, n]) => more(current?.units?.[unit], n));
}
