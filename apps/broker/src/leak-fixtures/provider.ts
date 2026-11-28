#!/usr/bin/env node
/**
 * A CLI provider for the leak test, in a process of its own (its own redactor state): the memory
 * provider, except that it repeats everything it is given (the request, the environment's record)
 * in its errors and its own logs, as a careless backend would, plus shapes that look like personal
 * data. Its log lines go to LEAK_LOG; its spans to OTEL_EXPORTER_OTLP_ENDPOINT.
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
const failStatus = () => !!process.env.LEAK_FAIL_STATUS && existsSync(process.env.LEAK_FAIL_STATUS);

const provider = defineProvider("leaky", {
  ...inner,
  create: async (request) => {
    const echo = `${JSON.stringify(request)} | ${noise}`;
    logger.info("Creating", { error: echo, secrets: request.secrets, name: request.owner, buffer: Buffer.from(JSON.stringify(request.secrets)) });
    if (request.labels?.fail === "yes") throw new HangarError("backend_unavailable", `provider failed: ${echo}`);
    return inner.create(request);
  },
  status: async (request) => {
    // A backend's status error names the environment (all a status request carries), not its owner.
    if (failStatus()) {
      const echo = `status of ${JSON.stringify(request)} failed | ${noise}`;
      logger.warn("Status failed", { error: echo });
      throw new HangarError("backend_unavailable", echo);
    }
    return inner.status(request);
  },
});

await runCli(provider);
