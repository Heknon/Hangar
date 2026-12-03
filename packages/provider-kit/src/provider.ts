import {
  HangarError,
  PROTOCOL_MAJOR,
  Verbs,
  type ErrorResponse,
  type ParsedRequest,
  type Verb,
  type VerbResponseInput,
  type OptionalVerb,
  ZONE_VERBS,
} from "@hangar/protocol";
import { addEnvironmentNames, addImageReferences, addPersonal, addSecrets, withContext, withSpan } from "@hangar/telemetry";

type MaybePromise<T> = T | Promise<T>;

type Handler<V extends Verb> = (request: ParsedRequest<V>) => MaybePromise<VerbResponseInput<V>>;

/** A provider: one handler per verb. Handlers receive validated requests and throw `HangarError`. Zone, probe and snapshot verbs are optional. */
export type ProviderHandlers = { [V in Exclude<Verb, OptionalVerb>]: Handler<V> } & { [V in OptionalVerb]?: Handler<V> };

export interface Provider extends ProviderHandlers {
  readonly name: string;
}

export function defineProvider(name: string, handlers: ProviderHandlers): Provider {
  return { name, ...handlers };
}

export function isVerb(value: string): value is Verb {
  return Object.hasOwn(Verbs, value);
}

export function checkProtocol(protocol: unknown): void {
  const match = typeof protocol === "string" ? /^hangar\/(\d+)$/.exec(protocol) : null;
  if (!match || Number(match[1]) !== PROTOCOL_MAJOR) {
    throw new HangarError("unsupported_protocol", `protocol ${String(protocol)} is not supported; this provider speaks hangar/${PROTOCOL_MAJOR}`);
  }
}

/**
 * Validate, dispatch and validate again. Every transport goes through here, so behavior is identical.
 * Each call is a span under the caller's trace (the transport has made it the active context), and
 * logs inside it carry the provider and the environment.
 */
export function dispatch(provider: ProviderHandlers & { name?: string }, verb: string, body: unknown): Promise<unknown | ErrorResponse> {
  const raw = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const envId = typeof raw.envId === "string" ? raw.envId : undefined;
  const zoneId = typeof raw.zoneId === "string" ? raw.zoneId : undefined;
  return withContext({ provider: provider.name, env_id: envId, zone_id: zoneId }, () => {
    // The environment's secrets and credential are secrets of this call: nothing it logs or returns carries them.
    const secrets = raw.secrets && typeof raw.secrets === "object" ? Object.values(raw.secrets as Record<string, unknown>) : [];
    addSecrets([...secrets, (raw.hangar as { token?: unknown } | undefined)?.token].filter((value): value is string => typeof value === "string"));
    // Its owner, name and labels are names people chose: they stay out of this call's telemetry, even inside an error.
    const labels = raw.labels && typeof raw.labels === "object" ? Object.values(raw.labels as Record<string, unknown>) : [];
    const name = (raw.context as { name?: unknown } | undefined)?.name;
    addPersonal([raw.owner, name, ...labels, ...userTemplate(raw.spec)].filter((value): value is string => typeof value === "string"));
    if (typeof name === "string") addEnvironmentNames([name]);
    // The spec's image, and its parts: a pull error echoes it.
    const image = (raw.spec as { image?: unknown } | undefined)?.image;
    if (typeof image === "string") addImageReferences([image]);
    // The span's name is fixed text: never a name a user chose, nor a verb a caller made up.
    return withSpan(`serve ${isVerb(verb) ? verb : "unknown"}`, { attributes: { "hangar.verb": verb, ...(envId ? { "hangar.env_id": envId } : {}), ...(zoneId ? { "hangar.zone_id": zoneId } : {}) } }, (span) =>
      handle(provider, verb, raw).then((response) => {
        if (isErrorResponse(response)) span.setAttribute("error.type", response.error.code);
        return response;
      }),
    );
  });
}

/**
 * A user's or the catalog's template (`owner/name`) in a spec: its ref and its name are names people chose. An
 * operator's shared template (a bare name) is the operator's, like a policy's names, and stays readable.
 */
export function userTemplate(spec: unknown): string[] {
  const ref = (spec as { customizations?: { hangar?: { template?: unknown } } } | undefined)?.customizations?.hangar?.template;
  return typeof ref === "string" && ref.includes("/") ? [ref, ...ref.split("/")] : [];
}

async function handle(provider: ProviderHandlers, verb: string, raw: Record<string, unknown>): Promise<unknown | ErrorResponse> {
  try {
    if (!isVerb(verb)) throw new HangarError("not_found", `unknown verb ${verb}`);
    checkProtocol(raw.protocol ?? "hangar/1");
    const parsed = Verbs[verb].request.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new HangarError("invalid_spec", `${verb}: ${issue.path.join(".") || "(root)"}: ${issue.message}`, { path: issue.path.join(".") });
    }
    const handler = provider[verb] as ((request: unknown) => MaybePromise<unknown>) | undefined;
    if (!handler) {
      if ((ZONE_VERBS as readonly string[]).includes(verb)) throw new HangarError("unsupported_field", `this provider has no zones (it does not implement ${verb})`, { path: "zones" });
      // Snapshot and probe verbs: the provider says it cannot, and the broker falls back to what it can do itself.
      throw new HangarError("unsupported", `this provider does not implement ${verb}`);
    }
    const response = await handler(parsed.data);
    return Verbs[verb].response.parse(response);
  } catch (error) {
    return { error: HangarError.wrap(error).toBody() };
  }
}

export function isErrorResponse(value: unknown): value is ErrorResponse {
  return typeof value === "object" && value !== null && "error" in value;
}
