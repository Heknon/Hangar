import { randomBytes } from "node:crypto";

/**
 * The process's telemetry key for pseudonyms. Its own module so that resetting it is a test helper
 * (`@hangar/telemetry/testing`), not part of the package's API.
 */
let baseKey: Buffer = randomBytes(32);
let keySource: "random" | "configured" = "random";

/** The deployment's telemetry key (`telemetry.hashKey`, or one derived from the encryption key). Never logged. */
export function setTelemetryKey(key: Buffer | string): void {
  baseKey = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
  keySource = "configured";
}

/** Whether this process has a deployment key, rather than a random one of its own. */
export function telemetryKeyConfigured(): boolean {
  return keySource === "configured";
}

/** The key pseudonyms are made with. */
export const telemetryKey = (): Buffer => baseKey;

/** Back to a random key of the process's own, as at start. Only for tests that share a process. */
export function forgetTelemetryKey(): void {
  baseKey = randomBytes(32);
  keySource = "random";
}
