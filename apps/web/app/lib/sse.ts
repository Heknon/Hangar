import { Environment } from "@hangar/protocol";
import { ApiError, errorFromResponse, type Fetch } from "./api.ts";

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/**
 * An incremental parser for the text/event-stream format (WHATWG HTML §9.2). Feed it decoded text in
 * arbitrary chunks; it calls `onMessage` for every complete event. EventSource cannot send an
 * Authorization header, so the console reads the stream with fetch and parses it here.
 */
export function createSseParser(onMessage: (message: SseMessage) => void, onRetry?: (ms: number) => void) {
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  let lastId: string | undefined;
  let first = true;

  const dispatch = () => {
    if (data.length === 0) {
      event = "";
      return;
    }
    if (id !== undefined) lastId = id;
    onMessage({ event: event || "message", data: data.join("\n"), ...(lastId !== undefined ? { id: lastId } : {}) });
    event = "";
    data = [];
    id = undefined;
  };

  const line = (text: string) => {
    if (text === "") return dispatch();
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "retry" && /^\d+$/.test(value)) onRetry?.(Number(value));
  };

  return {
    push(chunk: string) {
      if (first && chunk.length) {
        first = false;
        if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      }
      buffer += chunk;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const c = buffer[i];
        if (c !== "\n" && c !== "\r") continue;
        // A trailing \r may be the first half of \r\n; wait for the next chunk.
        if (c === "\r" && i === buffer.length - 1) break;
        line(buffer.slice(start, i));
        if (c === "\r" && buffer[i + 1] === "\n") i++;
        start = i + 1;
      }
      buffer = buffer.slice(start);
    },
    /** End of stream: an incomplete event is discarded, as the spec requires. */
    end() {
      // A held-back trailing \r was a line end after all.
      if (buffer.endsWith("\r")) line(buffer.slice(0, -1));
      buffer = "";
      event = "";
      data = [];
    },
  };
}

export interface StreamOptions {
  signal: AbortSignal;
  onMessage: (message: SseMessage) => void;
  onOpen?: () => void;
  fetch?: Fetch;
  /** A bearer token instead of the console's session cookie (tests). */
  token?: string | undefined;
}

/** Read one SSE response to its end. Resolves when the server closes the stream. */
export async function readSse(url: string, options: StreamOptions): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const token = options.token;
  const response = await fetchImpl(url, {
    credentials: "same-origin",
    headers: { accept: "text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: options.signal,
    cache: "no-store",
  });
  if (!response.ok) throw await errorFromResponse(response);
  if (!response.body) throw new ApiError("bad_response", "event stream has no body");
  options.onOpen?.();
  const parser = createSseParser(options.onMessage);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(value);
    }
  } finally {
    parser.end();
    reader.releaseLock();
  }
}

export type WatchState = "connecting" | "live" | "retrying" | "closed";

interface WatchOptions {
  signal: AbortSignal;
  onState?: (state: WatchState) => void;
  fetch?: Fetch;
}

/**
 * Follow `GET /v1/environments/{id}/events`, reconnecting with backoff until the environment is
 * deleted, the stream is aborted, or the broker says the environment is gone.
 */
export function watchEnvironment(envId: string, onStatus: (environment: Environment) => void, options: WatchOptions): void {
  follow(`/v1/environments/${encodeURIComponent(envId)}/events`, onStatus, options, true);
}

/**
 * Follow `GET /v1/environments/events`: every environment the list shows, as it changes, and once
 * more as `deleted` when it goes. Reconnects with backoff until aborted.
 */
export function watchEnvironments(onStatus: (environment: Environment) => void, options: WatchOptions): void {
  follow("/v1/environments/events", onStatus, options, false);
}

function follow(url: string, onStatus: (environment: Environment) => void, options: WatchOptions, untilDeleted: boolean): void {
  let attempt = 0;
  const run = async () => {
    while (!options.signal.aborted) {
      options.onState?.(attempt === 0 ? "connecting" : "retrying");
      let deleted = false;
      try {
        await readSse(url, {
          signal: options.signal,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          onOpen: () => {
            attempt = 0;
            options.onState?.("live");
          },
          onMessage: (message) => {
            if (message.event !== "status") return;
            let json: unknown;
            try {
              json = JSON.parse(message.data);
            } catch {
              return;
            }
            // The broker sends the Environment itself; EnvironmentEvent ({type, environment}) is accepted too.
            const candidate = json && typeof json === "object" && "environment" in json ? (json as { environment: unknown }).environment : json;
            const parsed = Environment.safeParse(candidate);
            if (!parsed.success) return;
            if (parsed.data.state === "deleted") deleted = true;
            onStatus(parsed.data);
          },
        });
      } catch (error) {
        if (options.signal.aborted) break;
        if (error instanceof ApiError && (error.code === "not_found" || error.code === "unauthorized" || error.code === "forbidden")) break;
      }
      if ((untilDeleted && deleted) || options.signal.aborted) break;
      attempt++;
      const delay = Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        options.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
    options.onState?.("closed");
  };
  void run();
}
