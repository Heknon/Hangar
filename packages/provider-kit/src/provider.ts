import {
  HangarError,
  PROTOCOL_MAJOR,
  Verbs,
  type ErrorResponse,
  type ParsedRequest,
  type Verb,
  type VerbResponseInput,
  type ZoneVerb,
} from "@hangar/protocol";

type MaybePromise<T> = T | Promise<T>;

type Handler<V extends Verb> = (request: ParsedRequest<V>) => MaybePromise<VerbResponseInput<V>>;

/** A provider: one handler per verb. Handlers receive validated requests and throw `HangarError`. Zone verbs are optional. */
export type ProviderHandlers = { [V in Exclude<Verb, ZoneVerb>]: Handler<V> } & { [V in ZoneVerb]?: Handler<V> };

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

/** Validate, dispatch and validate again. Every transport goes through here, so behavior is identical. */
export async function dispatch(provider: ProviderHandlers, verb: string, body: unknown): Promise<unknown | ErrorResponse> {
  try {
    if (!isVerb(verb)) throw new HangarError("not_found", `unknown verb ${verb}`);
    const raw = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    checkProtocol(raw.protocol ?? "hangar/1");
    const parsed = Verbs[verb].request.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new HangarError("invalid_spec", `${verb}: ${issue.path.join(".") || "(root)"}: ${issue.message}`, { path: issue.path.join(".") });
    }
    const handler = provider[verb] as ((request: unknown) => MaybePromise<unknown>) | undefined;
    if (!handler) throw new HangarError("unsupported_field", `this provider has no zones (it does not implement ${verb})`, { path: "zones" });
    const response = await handler(parsed.data);
    return Verbs[verb].response.parse(response);
  } catch (error) {
    return { error: HangarError.wrap(error).toBody() };
  }
}

export function isErrorResponse(value: unknown): value is ErrorResponse {
  return typeof value === "object" && value !== null && "error" in value;
}
