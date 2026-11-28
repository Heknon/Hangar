import { currentContext } from "./context.ts";
import { scrubFields, scrubText } from "./redact.ts";
import { activeIds, HANGAR_VERSION } from "./tracing.ts";

export type Level = "debug" | "info" | "warn" | "error";
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
  /** A logger whose lines all carry `fields`. */
  child(fields: Fields): Logger;
}

export interface LoggerOptions {
  /** `hangar-broker`, `hangar-gateway`, `hangar-provider-<name>`, `hangar-bundle`. */
  service: string;
  version?: string;
  /** Defaults to HANGAR_LOG_LEVEL, else `info`. */
  level?: Level;
  /** Where each JSON line goes; defaults to stderr. */
  write?: (line: string) => void;
  fields?: Fields;
  now?: () => Date;
}

const isLevel = (value: unknown): value is Level => typeof value === "string" && value in LEVELS;

/** An error as log fields: its message (scrubbed with everything else) and its code when it has one. */
function errorFields(error: unknown): Fields {
  const code = (error as { code?: unknown } | undefined)?.code;
  return { error: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { error_code: code } : {}) };
}

/**
 * The one structured logger: a JSON line per call with the service, version, the current trace and
 * context ids, and the caller's fields. Every line goes through the scrubber, so secrets and personal
 * data never reach it, whatever the caller passes.
 */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVELS[options.level ?? (isLevel(process.env.HANGAR_LOG_LEVEL) ? process.env.HANGAR_LOG_LEVEL : "info")];
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const make = (base: Fields): Logger => {
    const emit = (level: Level, message: string, fields: Fields = {}) => {
      if (LEVELS[level] < threshold) return;
      const { error, ...rest } = fields;
      const line = {
        time: now().toISOString(),
        level,
        service: options.service,
        version: options.version ?? HANGAR_VERSION,
        msg: scrubText(message),
        ...scrubFields({ ...currentContext(), ...base, ...rest, ...(error === undefined ? {} : errorFields(error)) }),
        ...activeIds(),
      };
      try {
        write(JSON.stringify(line));
      } catch {
        // A logger must never take its caller down.
      }
    };
    return {
      debug: (message, fields) => emit("debug", message, fields),
      info: (message, fields) => emit("info", message, fields),
      warn: (message, fields) => emit("warn", message, fields),
      error: (message, fields) => emit("error", message, fields),
      child: (fields) => make({ ...base, ...fields }),
    };
  };
  return make(options.fields ?? {});
}

/** A logger that writes nothing (tests that do not look at logs). */
export const silentLogger: Logger = createLogger({ service: "silent", level: "error", write: () => {} });
