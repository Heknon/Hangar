import { renameSync, writeFileSync } from "node:fs";
import type { BootstrapReport, ComponentStatus } from "@hangar/protocol";
import { redactSecrets } from "@hangar/telemetry";

export type RuntimeStatus = BootstrapReport["runtimes"][number];

export function writeJsonAtomic(path: string, value: unknown, mode = 0o644): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(tmp, path);
}

export function createReporter(path: string, secrets: () => readonly string[]) {
  let report: BootstrapReport = { state: "running", log: [], runtimes: [], updatedAt: new Date().toISOString() };
  const write = (next: Partial<BootstrapReport>) => {
    report = { ...report, ...next, updatedAt: new Date().toISOString() };
    const hidden = secrets();
    writeJsonAtomic(path, {
      ...report,
      ...(report.message === undefined ? {} : { message: redactSecrets(report.message, hidden) }),
      log: report.log.map((line) => redactSecrets(line, hidden)),
      ...(report.forge?.error === undefined ? {} : { forge: { ...report.forge, error: redactSecrets(report.forge.error, hidden) } }),
      runtimes: report.runtimes.map((runtime) => (runtime.error === undefined ? runtime : { ...runtime, error: redactSecrets(runtime.error, hidden) })),
    });
  };
  return {
    get current() {
      return report;
    },
    step: (step: string) => write({ state: "running", step }),
    fail: (step: string, message: string, log: string[]) => write({ state: "failed", step, message, log }),
    ready: (runtimes: RuntimeStatus[], message?: string, skipped: NonNullable<BootstrapReport["skipped"]> = []) =>
      write({ state: "ready", step: undefined, message, log: [], runtimes, ...(skipped.length ? { skipped } : {}) }),
    runtimes: (runtimes: RuntimeStatus[]) => write({ runtimes }),
    activity: (activeAt: string) => write({ activeAt }),
    forge: (forge: NonNullable<BootstrapReport["forge"]>) => write({ forge }),
    components: (components: ComponentStatus[]) => write({ components }),
  };
}
export type Reporter = ReturnType<typeof createReporter>;
