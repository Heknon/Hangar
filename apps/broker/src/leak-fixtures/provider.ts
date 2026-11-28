#!/usr/bin/env node
/**
 * A CLI provider for the leak test, in a process of its own (its own redactor state): the memory
 * provider, except that it repeats everything it is given (the request, the environment's record with
 * its owner and labels) in its errors, status messages and its own logs, as a careless backend would,
 * plus shapes that look like personal data. Its log lines go to LEAK_LOG; its spans to
 * OTEL_EXPORTER_OTLP_ENDPOINT. Files switch failures on: LEAK_FAIL_STATUS (status throws),
 * LEAK_STATUS_FAILED (status reports the environment failed), LEAK_FAIL_START (start throws).
 */
import { appendFileSync, existsSync } from "node:fs";
import { HangarError } from "@hangar/protocol";
import { defineProvider, runCli } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { createLogger } from "@hangar/telemetry";
import { LEAK_PERSONAL, LEAK_SECRETS } from "@hangar/telemetry/testing";

/** What any backend could print: token shapes, and personal data with a recognisable shape. */
const { secretValue: _, awsSecretAccessKey: __, bearer: ___, ...shaped } = LEAK_SECRETS;
const { displayName: _d, username: _u, environmentName: _e, userAgent: _a, surname: _s, ...shapedPersonal } = LEAK_PERSONAL;
const noise = [...Object.values(shaped), ...Object.values(shapedPersonal)].join(" | ");
const logger = createLogger({ service: "hangar-provider-leaky", level: "debug", write: (line) => appendFileSync(process.env.LEAK_LOG!, `${line}\n`) });
const { name: _name, ...inner } = memoryProvider({ readyAfterMs: 0, stateFile: process.env.HANGAR_MEMORY_STATE! });
const on = (variable: string) => !!process.env[variable] && existsSync(process.env[variable]!);
/** The environment's record as the backend keeps it: its owner and labels included. */
const record = async (envId: string) => JSON.stringify(await Promise.resolve(inner.status({ protocol: "hangar/1", envId } as never)).catch(() => ({ envId })));

const provider = defineProvider("leaky", {
  ...inner,
  create: async (request) => {
    const echo = `${JSON.stringify(request)} | ${noise}`;
    logger.info("Creating", { error: echo, secrets: request.secrets, name: request.owner, buffer: Buffer.from(JSON.stringify(request.secrets)) });
    if (request.labels?.fail === "yes") throw new HangarError("backend_unavailable", `provider failed: ${echo}`);
    return inner.create(request);
  },
  status: async (request) => {
    if (on("LEAK_FAIL_STATUS")) {
      // Its own log has what the request carries; its answer to the broker also has the record (owner, labels),
      // which only the broker knows to keep out of telemetry.
      logger.warn("Status failed", { error: `status of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `status of ${JSON.stringify(request)} (${await record(request.envId)}) failed | ${noise}`);
    }
    const status = await inner.status(request);
    if (on("LEAK_STATUS_FAILED")) return { ...status, state: "failed", message: `crashed: ${JSON.stringify(status)} | ${noise}` };
    return status;
  },
  resume: async (request) => {
    if (on("LEAK_FAIL_START")) {
      logger.error("Start failed", { error: `start of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `start of ${JSON.stringify(request)} (${await record(request.envId)}) failed | ${noise}`);
    }
    return inner.resume(request);
  },
});

await runCli(provider);
