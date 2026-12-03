#!/usr/bin/env bun
/**
 * A CLI provider for the leak test, in a process of its own (its own redactor state): the memory
 * provider, except that it repeats everything it is given (the request, the environment's record with
 * its owner and labels) in its errors, status messages and its own logs, as a careless backend would,
 * plus shapes that look like personal data. Its log lines go to LEAK_LOG; its spans to
 * OTEL_EXPORTER_OTLP_ENDPOINT. Files switch failures on: LEAK_FAIL_STATUS (status throws),
 * LEAK_STATUS_FAILED (status reports the environment failed), LEAK_FAIL_START (start throws),
 * LEAK_FAIL_CREATE (create throws), LEAK_FAIL_PAUSE (pause throws), LEAK_FAIL_SOURCE (a create from a disk
 * answers `unsupported`, as one whose RBAC was revoked after its probe would), LEAK_FAIL_PROBE (probe throws),
 * LEAK_FAIL_DELETE (delete throws),
 * LEAK_FAIL_ESTIMATE (estimate throws, repeating the spec it was asked to price; it prices from AWS's bundled sheet otherwise),
 * LEAK_EURO_ESTIMATE (it prices in euros, which policy's dollars cannot use).
 * Its pretend disks can be cloned and snapshotted, and its probe's reasons repeat personal data. It remembers
 * each environment's name (LEAK_NAMES) and repeats it in every error, as a backend that keeps it would.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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
const { name: _name, ...inner } = memoryProvider({ readyAfterMs: 0, stateFile: process.env.HANGAR_MEMORY_STATE!, disk: { methods: ["volume-clone"], snapshots: true }, pricing: { cloud: "aws", region: "us-east-1" } });
const on = (variable: string) => !!process.env[variable] && existsSync(process.env[variable]!);
const names = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(process.env.LEAK_NAMES!, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
/** The environment's record as the backend keeps it: its owner, labels and name included. */
const record = async (envId: string) => {
  let status: object = { envId };
  try {
    status = await inner.status({ protocol: "hangar/1", envId } as never);
  } catch {
    // Gone from the backend: the name it kept is still there.
  }
  return JSON.stringify({ name: names()[envId], ...status });
};

const provider = defineProvider("leaky", {
  ...inner,
  create: async (request) => {
    const echo = `${JSON.stringify(request)} | ${noise}`;
    logger.info("Creating", { error: echo, secrets: request.secrets, name: request.owner, buffer: Buffer.from(JSON.stringify(request.secrets)) });
    if (request.source && on("LEAK_FAIL_SOURCE")) {
      logger.warn("Disk copy refused", { error: echo });
      throw new HangarError("unsupported", `RBAC: cannot copy the disk of ${await record(request.source.envId ?? "")} for ${echo}`, { retryable: false });
    }
    if (request.labels?.fail === "yes" || on("LEAK_FAIL_CREATE")) throw new HangarError("backend_unavailable", `provider failed: ${echo}`);
    if (request.labels?.fail === "pull") {
      // A daemon's own words: the repository without its tag, as Docker prints it, and the whole reference.
      const ref = request.spec.image ?? "";
      const repo = ref.replace(/@.*$/, "").replace(/:[^/:]+$/, "");
      const said = `Error response from daemon: pull access denied for ${repo}, repository does not exist or may require 'docker login' | manifest for ${ref} not found`;
      logger.warn("Pull failed", { error: said });
      throw new HangarError("backend_unavailable", said);
    }
    const created = await inner.create(request);
    if (request.context?.name) writeFileSync(process.env.LEAK_NAMES!, JSON.stringify({ ...names(), [created.envId]: request.context.name }));
    return created;
  },
  pause: async (request) => {
    if (on("LEAK_FAIL_PAUSE")) {
      // Its own log has what the request carries; its answer also has the record (name, owner, labels), which only the broker knows to keep out.
      logger.error("Pause failed", { error: `pause of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `pause of ${JSON.stringify(request)} (${await record(request.envId)}) failed | ${noise}`);
    }
    return inner.pause(request);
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
  list: async (request) => {
    if (on("LEAK_FAIL_STATUS")) {
      // Every environment it still has, with its record (name included), in one error.
      const { items } = await inner.list(request);
      const all = await Promise.all(items.map((item) => record(item.envId)));
      throw new HangarError("backend_unavailable", `list of ${JSON.stringify(request)} failed: ${all.join(", ")} | ${noise}`);
    }
    return inner.list(request);
  },
  // What works here, in words that repeat what it knows of its user: shown as they are, never telemetry.
  probe: async (request) => {
    if (on("LEAK_FAIL_PROBE")) {
      logger.warn("Probe failed", { error: `probe of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `probe of ${JSON.stringify(request)} failed | ${noise}`);
    }
    const found = await inner.probe!(request);
    return { ...found, results: { ...found.results, estimate: { available: false, reason: `no rate card for ${JSON.stringify(request)} | ${noise}` } } };
  },
  // A price list that cannot be read, in words that repeat the spec it was asked to price.
  estimate: async (request) => {
    if (on("LEAK_FAIL_ESTIMATE")) {
      logger.warn("Estimate failed", { error: `estimate of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `no price list for ${JSON.stringify(request)} | ${noise}`);
    }
    if (on("LEAK_EURO_ESTIMATE")) return { ...(await inner.estimate!(request)), currency: "EUR" };
    return inner.estimate!(request);
  },
  // Its environments' control runtime: one the test runs, at the URL in LEAK_CONTROL_URL once that file exists.
  connect: async (request) => {
    if (on("LEAK_FAIL_CONNECT")) {
      // A peer's route asked of it (environment networks): its answer repeats the record, name included.
      logger.warn("Connect failed", { error: `connect of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `connect of ${JSON.stringify(request)} (${await record(request.envId)}) failed at 10.42.7.9 | ${noise}`);
    }
    const { endpoints } = await inner.connect(request);
    const file = process.env.LEAK_CONTROL_URL;
    if (!file || !existsSync(file)) return { endpoints };
    return { endpoints: [...endpoints.filter((each) => each.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: readFileSync(file, "utf8").trim() }] };
  },
  delete: async (request) => {
    if (on("LEAK_FAIL_DELETE")) {
      logger.error("Delete failed", { error: `delete of ${JSON.stringify(request)} failed | ${noise}` });
      throw new HangarError("backend_unavailable", `delete of ${JSON.stringify(request)} (${await record(request.envId)}) failed | ${noise}`);
    }
    return inner.delete(request);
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
