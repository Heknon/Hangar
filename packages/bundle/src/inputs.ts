import { z } from "zod";
import { EnvironmentTelemetry, RuntimeRequest, Spec } from "@islet/protocol";
import { parseOrThrow } from "@islet/core";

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
    /** How runtimes verify the gateway's X-Islet-Assertion JWT. */
    assertion: z.object({ issuer: z.string().min(1), jwksUrl: z.url(), keys: z.array(z.record(z.string(), z.unknown())).max(8).optional() }).optional(),
    /** Where the credential agent fetches the owner's forge tokens, with this environment's own credential. */
    /** `restore`: it starts from a snapshot, which its restore step waits for (a bounded time). */
    islet: z.object({ url: z.url(), token: z.string().min(1), restore: z.boolean().optional(), snapshotUrl: z.url().optional() }).optional(),
    /** The trace this bootstrap continues, and where to send its spans; absent, bootstrap exports nothing. */
    telemetry: EnvironmentTelemetry.optional(),
    /** What the environment is told about itself: its name, the Islet URL, the region its provider picked. */
    context: z.object({ name: z.string().optional(), url: z.string().optional(), region: z.string().optional(), networks: z.array(z.string()).optional() }).optional(),
  })
  .superRefine((inputs, ctx) => {
    if (inputs.git && !(inputs.git.secret in inputs.secrets)) {
      ctx.addIssue({ code: "custom", path: ["git", "secret"], message: `git secret ${inputs.git.secret} is not in secrets` });
    }
  });
export type Inputs = z.output<typeof Inputs>;

/** Parse inputs.json text. Throws SyntaxError for incomplete JSON (still being written) and IsletError for invalid inputs. */
export function parseInputs(text: string): Inputs {
  return parseOrThrow(Inputs, JSON.parse(text), "inputs.json");
}

/**
 * The names this environment's telemetry must not carry, even inside an error: its owner, its name, the user
 * it runs as, the repository (its URL, every path segment, its name) and the ref checked out.
 */
export function personalNames(inputs: Inputs): string[] {
  const spec = inputs.spec as { remoteUser?: string; workspaceFolder?: string; customizations?: { islet?: { repo?: { url?: string; ref?: string }; template?: string } } };
  const repo = spec.customizations?.islet?.repo;
  // A user's or the catalog's template (owner/name); an operator's shared one (a bare name) is not a person's.
  const template = spec.customizations?.islet?.template;
  const names = [inputs.owner, inputs.context?.name, spec.remoteUser, repo?.ref, ...(repo?.ref ? repo.ref.split("/") : []), ...(template?.includes("/") ? [template, ...template.split("/")] : [])];
  if (repo?.url) {
    names.push(repo.url);
    // https://host/org/name.git, git@host:org/name.git, /srv/git/org/name.git: every segment after the host.
    const path = URL.canParse(repo.url) ? new URL(repo.url).pathname : repo.url.replace(/^[^@/]*@[^:]+:/, "");
    for (const segment of path.split("/").filter(Boolean)) names.push(segment, segment.replace(/\.git$/, ""));
  }
  if (spec.workspaceFolder) names.push(...spec.workspaceFolder.split("/").filter((segment) => !["workspaces", "home", "root", "srv"].includes(segment)));
  return names.filter((name): name is string => typeof name === "string" && name.length > 0);
}
