import { controlPlaneHeaders } from "@islet/core";

/**
 * `bun run kit:post-deploy`: the kit runs it after each deploy with DEPLOY_URL and APP_ENV. It asks the new
 * deployment's /healthz until it answers (a cold start builds the broker first), then /readyz, and prints what
 * readiness says, background ticks included. A failure fails the deploy job.
 *
 * Production is checked at its own domain (APP_URL) when the job knows it: Vercel's Standard Protection covers a
 * production deployment's generated URL, never its domain. Where Vercel's Deployment Protection answers instead of
 * the control plane (dev, previews, or production without APP_URL), the check says so and is skipped, unless
 * ISLET_CONTROL_PLANE_HEADERS carries the bypass header. A 401 from the control plane itself is a failure.
 */
export async function smoke(env: Record<string, string | undefined>, log: (line: string) => void = (line) => process.stdout.write(`${line}\n`), options: { attempts?: number; waitMs?: number } = {}): Promise<boolean> {
  const deployUrl = env.DEPLOY_URL?.trim().replace(/\/+$/, "");
  if (!deployUrl) throw new Error("kit:post-deploy needs DEPLOY_URL");
  const appUrl = env.APP_ENV === "production" ? env.APP_URL?.trim().replace(/\/+$/, "") : undefined;
  const base = appUrl || deployUrl;
  const headers = { accept: "application/json", ...controlPlaneHeaders(env) };
  const attempts = options.attempts ?? 12;
  let last = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(`${base}/healthz`, { headers, signal: AbortSignal.timeout(20_000) });
      if (await vercelProtection(response)) {
        log(`${env.APP_ENV ?? "this"} deployment at ${base} is behind Vercel's Deployment Protection, not the control plane: skipped. Set ISLET_CONTROL_PLANE_HEADERS to the bypass header${env.APP_ENV === "production" ? ", or set APP_URL to the production domain," : ""} to check it.`);
        return true;
      }
      const body = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined;
      if (response.ok && body?.ok === true) {
        const ready = await fetch(`${base}/readyz`, { headers, signal: AbortSignal.timeout(20_000) });
        const readiness = (await ready.json().catch(() => ({}))) as { ready?: boolean; checks?: Record<string, string>; ticks?: { state?: string; stale?: string[] } };
        log(`healthz ok at ${base}; readyz ${ready.status}: ${JSON.stringify({ ready: readiness.ready, checks: readiness.checks, ticks: readiness.ticks })}`);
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
  throw new Error(`the deployment did not answer /healthz at ${base}: ${last}`);
}

/**
 * Whether `response` is Vercel's Deployment Protection rather than the control plane: a 401 that Vercel served (its
 * `server: Vercel` header, an `x-vercel-id`, or its SSO nonce cookie) with an HTML page, not the control plane's
 * JSON error. Reads the body only for a 401.
 */
export async function vercelProtection(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const fromVercel = /^vercel$/i.test(response.headers.get("server") ?? "") || response.headers.has("x-vercel-id") || response.headers.getSetCookie().some((c) => c.startsWith("_vercel_sso_nonce="));
  if (!fromVercel) return false;
  if ((response.headers.get("content-type") ?? "").includes("application/json")) return false;
  const text = await response.clone().text().catch(() => "");
  return !text.trimStart().startsWith("{");
}

if (import.meta.main) {
  smoke(process.env).catch((error: unknown) => {
    process.stderr.write(`kit:post-deploy: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
