import { currentContext } from "./context.ts";
import { redactSecrets, safeString, scrubHomes, scrubText, telemetryFields } from "./redact.ts";
import { activeIds, HANGAR_VERSION } from "./tracing.ts";

export type Level = "debug" | "info" | "warn" | "error";
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  /** `message` is a fixed sentence; anything that varies goes in `fields`. */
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
  /** Where each line goes; defaults to stderr. */
  write?: (line: string) => void;
  fields?: Fields;
  now?: () => Date;
  /**
   * `telemetry` (default): JSON lines that leave the process, so only allow-listed fields are kept, user
   * ids are pseudonyms and the `error` text is scrubbed. `local`: `hangar: …` lines for a person reading
   * the logs of their own environment. Platform log shipping (docker logs, kubectl logs into Loki) collects
   * these too, so they keep only the message, the step and the error, with secrets and home paths removed.
   */
  mode?: "telemetry" | "local";
}

const isLevel = (value: unknown): value is Level => typeof value === "string" && value in LEVELS;

/** An error as fields: its message and its code when it has one. */
function errorFields(error: unknown): Fields {
  const code = (error as { code?: unknown } | undefined)?.code;
  return { error: error instanceof Error ? error.message : error, ...(typeof code === "string" ? { error_code: code } : {}) };
}

/**
 * The one logger. In telemetry mode each line is JSON with the service, version, the current trace and
 * context ids and the allow-listed fields; a field outside the list is dropped (and named under
 * `dropped` at debug level), so a line cannot carry personal data by accident.
 */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVELS[options.level ?? (isLevel(process.env.HANGAR_LOG_LEVEL) ? process.env.HANGAR_LOG_LEVEL : "info")];
  const write = options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const local = options.mode === "local";
  const make = (base: Fields): Logger => {
    const emit = (level: Level, message: string, fields: Fields = {}) => {
      if (LEVELS[level] < threshold) return;
      try {
        const { error, ...rest } = fields;
        const all = { ...currentContext(), ...base, ...rest, ...(error === undefined ? {} : errorFields(error)) };
        if (local) {
          const record = all as Record<string, unknown>;
          const step = typeof record.step === "string" ? ` [${redactSecrets(record.step)}]` : "";
          const detail = record.error === undefined ? "" : `: ${scrubHomes(redactSecrets(safeString(record.error)))}`;
          write(`hangar:${step} ${redactSecrets(message)}${detail}`);
          return;
        }
        const { kept, dropped } = telemetryFields(all);
        write(
          JSON.stringify({
            time: now().toISOString(),
            level,
            service: options.service,
            version: options.version ?? HANGAR_VERSION,
            // A fixed sentence by contract: secrets still go, but no word in it is a name someone chose.
            msg: scrubText(message, 512, { personal: false }),
            ...kept,
            ...activeIds(),
            ...(dropped.length && threshold <= LEVELS.debug ? { dropped } : {}),
          }),
        );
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
