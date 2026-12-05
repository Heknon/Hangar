import { controlPlaneHeaders } from "@islet/core";

/**
 * `bun run kit:post-deploy`: the kit runs it after each deploy with DEPLOY_URL and APP_ENV. It asks the new
 * deployment's /healthz until it answers (a cold start builds the broker first), then /readyz, and prints what
 * readiness says, background ticks included. A failure fails the deploy job.
 *
 * Dev and previews sit behind Vercel's Deployment Protection: the runner gets Vercel's own 401 there unless
 * ISLET_CONTROL_PLANE_HEADERS carries the bypass header. That is reported and skipped, not a failure;
 * production is never protected and must answer.
 */
export async function smoke(env: Record<string, string | undefined>, log: (line: string) => void = (line) => process.stdout.write(`${line}\n`), options: { attempts?: number; waitMs?: number } = {}): Promise<boolean> {
  const base = env.DEPLOY_URL?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("kit:post-deploy needs DEPLOY_URL");
  const headers = { accept: "application/json", ...controlPlaneHeaders(env) };
  const attempts = options.attempts ?? 12;
  let last = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(`${base}/healthz`, { headers, signal: AbortSignal.timeout(20_000) });
      const body = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined;
      if (response.status === 401 && body?.ok === undefined && env.APP_ENV !== "production") {
        log(`${env.APP_ENV ?? "this"} deployment is behind Vercel's Deployment Protection; set ISLET_CONTROL_PLANE_HEADERS to check it. Skipped.`);
        return true;
      }
      if (response.ok && body?.ok === true) {
        const ready = await fetch(`${base}/readyz`, { headers, signal: AbortSignal.timeout(20_000) });
        const readiness = (await ready.json().catch(() => ({}))) as { ready?: boolean; checks?: Record<string, string>; ticks?: { state?: string; stale?: string[] } };
        log(`healthz ok; readyz ${ready.status}: ${JSON.stringify({ ready: readiness.ready, checks: readiness.checks, ticks: readiness.ticks })}`);
        if (!ready.ok) throw new Error(`the deployment is not ready: ${JSON.stringify(readiness.checks)}`);
        return true;
      }
      last = `healthz answered ${response.status}`;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("the deployment is not ready")) throw error;
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, options.waitMs ?? 5000));
  }
  throw new Error(`the deployment did not answer /healthz: ${last}`);
}

if (import.meta.main) {
  smoke(process.env).catch((error: unknown) => {
    process.stderr.write(`kit:post-deploy: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
