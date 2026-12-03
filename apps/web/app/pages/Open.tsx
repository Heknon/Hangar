import { useEffect, useState } from "react";
import { previewPort } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { Link } from "../lib/router.tsx";
import { ErrorState, Loading, PageHeader } from "../components/ui.tsx";

/**
 * Where a link to an environment's runtime goes to get a token: the gateway sends a browser without one here
 * (a private preview's URL), and the console's own Open buttons point here. It asks the broker for a fresh
 * token for whoever is signed in, then goes on to the runtime at `path`.
 */
export function OpenPage({ envId, runtime, path }: { envId: string; runtime: string; path: string | null }) {
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  const port = previewPort(runtime);
  const what = port === undefined ? runtime : `port ${port}`;

  useEffect(() => {
    let cancelled = false;
    setError(undefined);
    api.environments
      .connect(envId, runtime)
      .then((response) => {
        if (cancelled) return;
        const endpoint = response.endpoints.find((each) => each.runtime === runtime && each.kind === "ws");
        if (!endpoint || endpoint.kind !== "ws") throw new Error(`${envId} has no ${what} to open`);
        location.replace(destination(endpoint.url, path, endpoint.token));
      })
      .catch((cause: unknown) => !cancelled && setError(cause));
    return () => {
      cancelled = true;
    };
  }, [envId, runtime, path, attempt, what]);

  return (
    <div className="page stack">
      <PageHeader title={`Opening ${what}`} description={<span className="mono">{envId}</span>} />
      {error === undefined ? (
        <Loading label={`Getting access to ${what}`} />
      ) : (
        <div className="stack-sm">
          <ErrorState error={error} onRetry={() => setAttempt((n) => n + 1)} />
          <p className="small">
            <Link href={`/environments/${encodeURIComponent(envId)}`}>Back to the environment</Link>, where its ports are listed.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * The runtime's address with `path` under it, and the token for the gateway to turn into a cookie. A path that
 * would lead anywhere but under the runtime's own address is dropped: this page never sends anyone elsewhere.
 */
export function destination(base: string, path: string | null, token: string | undefined): string {
  const root = new URL(base.replace(/^ws(s?):/, "http$1:"));
  let target = new URL(root);
  if (path && path.startsWith("/") && !path.startsWith("//")) {
    const candidate = new URL(`${root.pathname.replace(/\/$/, "")}${path}`, root);
    if (candidate.origin === root.origin && candidate.pathname.startsWith(root.pathname)) target = candidate;
  }
  if (token) target.searchParams.set("hangar_token", token);
  return target.toString();
}
