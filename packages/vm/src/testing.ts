import { join } from "node:path";

/** The docker CLI stand-in (fake-docker.ts), run with Bun, for a fake cloud's servers when no Docker daemon is at hand. */
export const fakeDockerCli = join(import.meta.dirname, "fake-docker.ts");
