import { spawn } from "node:child_process";
import { basename } from "node:path";
import { HangarError, PROTOCOL, Verbs, type Verb, type VerbRequest, type VerbResponse } from "@hangar/protocol";
import { carrierEnv, currentContext, injectHeaders, SpanKind, withSpan } from "@hangar/telemetry";
import { dispatch, isErrorResponse, type Provider } from "./provider.ts";

/** How the broker (or the CLI) talks to a provider, whatever its transport. */
export interface ProviderClient {
  readonly description: string;
  call<V extends Verb>(verb: V, request: VerbRequest<V>): Promise<VerbResponse<V>>;
}

function unwrap<V extends Verb>(verb: V, response: unknown): VerbResponse<V> {
  if (isErrorResponse(response)) throw HangarError.from(response.error);
  const parsed = Verbs[verb].response.safeParse(response);
  if (!parsed.success) throw new HangarError("internal", `provider returned an invalid ${verb} response: ${parsed.error.message}`);
  return parsed.data as VerbResponse<V>;
}

const withProtocol = (request: object) => ({ protocol: PROTOCOL, ...request });

/** A client span around one provider call; the transport puts its context on the wire. */
const callSpan = <T>(transport: string, verb: string, fn: () => Promise<T>): Promise<T> =>
  withSpan(`provider ${verb}`, { kind: SpanKind.CLIENT, attributes: { "hangar.verb": verb, "hangar.provider.transport": transport, ...providerAttribute() } }, fn);

/** The provider the caller is talking to, when it said (the broker labels its clients). */
const providerAttribute = (): { "hangar.provider"?: string } => {
  const provider = currentContext().provider;
  return provider ? { "hangar.provider": provider } : {};
};

/** Calls a provider object directly, through the same validation as the other transports. */
export function inProcessClient(provider: Provider): ProviderClient {
  return {
    description: `in-process:${provider.name}`,
    call(verb, request) {
      return callSpan("in-process", verb, async () => unwrap(verb, await dispatch(provider, verb, withProtocol(request))));
    },
  };
}

/** Bun's own options that keep a program it runs from reading the working directory's `.env` and `bunfig.toml`. */
export const BUN_ISOLATION = ["--no-env-file", "--config=/dev/null"] as const;

/**
 * `bun <script>` loads a `.env` from the directory it starts in and runs the preloads of a `bunfig.toml` there.
 * A provider starts wherever the broker or the CLI was started, which can be someone's repository, so a command
 * run by Bun gets BUN_ISOLATION ahead of its own arguments.
 */
export function isolatedCommand(command: readonly string[]): string[] {
  const [bin, ...args] = command;
  if (!bin || !/^bun(\.exe)?$/.test(basename(bin)) || args[0] === BUN_ISOLATION[0]) return [...command];
  return [bin, ...BUN_ISOLATION, ...args];
}

/** Runs `command... <verb>` with the request on stdin, the DevPod-style contract. A Bun command is isolated (isolatedCommand). */
export function cliClient(command: readonly string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): ProviderClient {
  const [bin, ...args] = isolatedCommand(command);
  if (!bin) throw new Error("cliClient needs a command");
  return {
    description: `cli:${command.join(" ")}`,
    call(verb, request) {
      return callSpan("cli", verb, () => new Promise((resolve, reject) => {
        // W3C trace context for the provider process, as the TRACEPARENT and TRACESTATE env vars.
        const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
        delete env.TRACEPARENT;
        delete env.TRACESTATE;
        Object.assign(env, carrierEnv());
        const child = spawn(bin, [...args, verb], { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 10 * 60_000);
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(new HangarError("backend_unavailable", `could not run provider ${bin}: ${error.message}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          const line = stdout.trim().split("\n").at(-1);
          if (code !== 0 || !line) {
            reject(new HangarError("backend_unavailable", `provider ${bin} ${verb} exited ${code}: ${stderr.trim().split("\n").slice(-5).join(" | ")}`));
            return;
          }
          try {
            resolve(unwrap(verb, JSON.parse(line)));
          } catch (error) {
            reject(error instanceof HangarError ? error : new HangarError("internal", `provider ${bin} wrote invalid JSON: ${line.slice(0, 200)}`));
          }
        });
        // A provider that exits without reading its request breaks the pipe; its exit (above) says what failed.
        child.stdin.on("error", () => {});
        child.stdin.end(JSON.stringify(withProtocol(request)));
      }));
    },
  };
}

export function httpClient(baseUrl: string, token?: string, fetchImpl: typeof fetch = fetch): ProviderClient {
  const base = baseUrl.replace(/\/$/, "");
  return {
    description: `http:${base}`,
    call(verb, request) {
      return callSpan("http", verb, async () => {
        let response: Response;
        try {
          response = await fetchImpl(`${base}/v1/${verb}`, {
            method: "POST",
            headers: injectHeaders({ "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }),
            body: JSON.stringify(withProtocol(request)),
          });
        } catch (error) {
          throw new HangarError("backend_unavailable", `provider ${base} is unreachable: ${String(error)}`);
        }
        const body: unknown = await response.json().catch(() => ({}));
        if (!response.ok && !isErrorResponse(body)) {
          throw new HangarError("backend_unavailable", `provider ${base} returned HTTP ${response.status}`);
        }
        return unwrap(verb, body);
      });
    },
  };
}

/** Poll status until the environment reaches one of `states`, or fail on `failed`. */
export async function waitForState(
  client: ProviderClient,
  envId: string,
  states: readonly string[],
  options: { timeoutMs?: number; intervalMs?: number; onStatus?: (status: VerbResponse<"status">) => void } = {},
): Promise<VerbResponse<"status">> {
  const deadline = Date.now() + (options.timeoutMs ?? 5 * 60_000);
  for (;;) {
    const status = await client.call("status", { envId });
    options.onStatus?.(status);
    if (states.includes(status.state)) return status;
    if (status.state === "failed" && !states.includes("failed")) {
      throw new HangarError("internal", `environment ${envId} failed: ${status.message ?? "no message"}`);
    }
    if (Date.now() > deadline) throw new HangarError("internal", `timed out waiting for ${envId} to be ${states.join("/")}; last state ${status.state}`);
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 500));
  }
}
