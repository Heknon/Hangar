import { connect } from "node:net";
import type { RuntimeManifest } from "@hangar/protocol";

function tcp(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function http(port: number, path: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path.startsWith("/") ? path : `/${path}`}`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    await response.body?.cancel();
    return response.status < 500;
  } catch {
    return false;
  }
}

/** http: GET returns < 500; tcp: connect succeeds. A runtime without a check or port is healthy once started. */
export function checkHealth(manifest: RuntimeManifest, timeoutMs = 2000): Promise<boolean> {
  const { health, port } = manifest;
  if (!health || port === undefined) return Promise.resolve(true);
  return "http" in health ? http(port, health.http, timeoutMs) : tcp(port, timeoutMs);
}
