import type { ErrorBody, ErrorCode } from "./provider.ts";

const RETRYABLE: ReadonlySet<ErrorCode> = new Set(["backend_unavailable", "conflict", "internal"]);

const HTTP_STATUS: Record<ErrorCode, number> = {
  not_found: 404,
  invalid_spec: 400,
  unsupported_field: 400,
  unsupported_protocol: 400,
  locked_field: 400,
  policy_denied: 403,
  quota_exceeded: 429,
  backend_unavailable: 503,
  conflict: 409,
  unauthorized: 401,
  forbidden: 403,
  unsupported: 501,
  plan_required: 402,
  internal: 500,
};

/** The one error type every Hangar component throws and every transport serializes. */
export class HangarError extends Error {
  readonly code: ErrorCode;
  readonly path: string | undefined;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: { path?: string; retryable?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "HangarError";
    this.code = code;
    this.path = options.path;
    this.retryable = options.retryable ?? RETRYABLE.has(code);
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }

  toBody(): ErrorBody {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.path === undefined ? {} : { path: this.path }),
    };
  }

  static from(body: ErrorBody): HangarError {
    return new HangarError(body.code, body.message, { retryable: body.retryable, ...(body.path === undefined ? {} : { path: body.path }) });
  }

  static wrap(cause: unknown): HangarError {
    if (cause instanceof HangarError) return cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    return new HangarError("internal", message, { cause });
  }
}
