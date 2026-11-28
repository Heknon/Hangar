import { z } from "zod";
import { EnvironmentTelemetry, RuntimeRequest, Spec } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";

export const SecretName = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+$/, "secret names may use letters, digits, _ . and -")
  .refine((name) => name !== "." && name !== "..", "invalid secret name");

export const Inputs = z
  .object({
    envId: z.string().min(1),
    owner: z.string().min(1),
    spec: Spec,
    runtimes: z.array(RuntimeRequest).default([]),
    secrets: z.record(SecretName, z.string()).default({}),
    git: z.object({ username: z.string().min(1).default("oauth2"), secret: SecretName }).optional(),
    /** How runtimes verify the gateway's X-Hangar-Assertion JWT. */
    assertion: z.object({ issuer: z.string().min(1), jwksUrl: z.url() }).optional(),
    /** Where the credential agent fetches the owner's forge tokens, with this environment's own credential. */
    hangar: z.object({ url: z.url(), token: z.string().min(1) }).optional(),
    /** The trace this bootstrap continues, and where to send its spans; absent, bootstrap exports nothing. */
    telemetry: EnvironmentTelemetry.optional(),
  })
  .superRefine((inputs, ctx) => {
    if (inputs.git && !(inputs.git.secret in inputs.secrets)) {
      ctx.addIssue({ code: "custom", path: ["git", "secret"], message: `git secret ${inputs.git.secret} is not in secrets` });
    }
  });
export type Inputs = z.output<typeof Inputs>;

/** Parse inputs.json text. Throws SyntaxError for incomplete JSON (still being written) and HangarError for invalid inputs. */
export function parseInputs(text: string): Inputs {
  return parseOrThrow(Inputs, JSON.parse(text), "inputs.json");
}
