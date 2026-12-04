import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * Requests the broker makes to an address someone else chose (a gateway's check), which must not become a
 * way to reach what only the broker can: loopback, link-local (cloud metadata), private and other
 * non-public ranges are refused after DNS resolution, unless broker.yaml allows them by CIDR. The address
 * checked is the one connected to (no second lookup to rebind), and redirects are never followed.
 */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // Unspecified, loopback and IPv4-compatible (::a.b.c.d, which a host may route to IPv4).
  ["::", 96],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

/**
 * IPv4 carried in IPv6 in a spelling `unmapped` does not read: mapped (::ffff:0:0/96) and translated
 * (::ffff:0:0:0/96). A host may route either to IPv4, so neither is public. Kept apart from NOT_PUBLIC because a
 * BlockList checks every IPv4 address against ::ffff:0:0/96 too, which would refuse them all.
 */
const IPV4_IN_IPV6 = new BlockList();
IPV4_IN_IPV6.addSubnet("::ffff:0:0", 96, "ipv6");
IPV4_IN_IPV6.addSubnet("::ffff:0:0:0", 96, "ipv6");

/** Addresses broker.yaml allows though they are not public (`10.0.0.0/8`, `127.0.0.1/32`, `fd00::/8`). */
export function allowList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [network, bits] = cidr.split("/");
    const family = isIP(network ?? "");
    if (!family) throw new Error(`${cidr} is not a CIDR (like 10.0.0.0/8 or fd00::/8)`);
    const prefix = bits === undefined ? (family === 4 ? 32 : 128) : Number(bits);
    list.addSubnet(network!, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** An IPv4-mapped IPv6 address (`::ffff:127.0.0.1`) is the IPv4 address it carries. */
function unmapped(address: string): { address: string; family: 4 | 6 } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return { address: mapped[1]!, family: 4 };
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const [high, low] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
    return { address: `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, family: 4 };
  }
  return { address, family: isIP(address) === 4 ? 4 : 6 };
}

export function isPublic(address: string): boolean {
  const { address: plain, family } = unmapped(address);
  if (family === 6 && IPV4_IN_IPV6.check(plain, "ipv6")) return false;
  return !NOT_PUBLIC.check(plain, family === 4 ? "ipv4" : "ipv6");
}

/** Why a request was not made or did not work: for the broker's own log, never for the caller. */
export class OutboundRefused extends Error {}

/** Where `host` resolves, if every address is public or allowed; refused otherwise (all of them, against rebinding by round robin). */
export async function resolveAllowed(host: string, allow: BlockList): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.replace(/^\[|\]$/g, "");
  const found = isIP(bare) ? [{ address: bare, family: isIP(bare) }] : await dnsLookup(bare, { all: true, verbatim: true });
  if (!found.length) throw new OutboundRefused("no address");
  for (const each of found) {
    const { address, family } = unmapped(each.address);
    if (!isPublic(address) && !allow.check(address, family === 4 ? "ipv4" : "ipv6")) throw new OutboundRefused("not a public address, and not one broker.yaml allows");
  }
  return unmapped(found[0]!.address);
}

/** A `lookup` for node's http, https and net (and the `ws` package) that answers `pinned`, never asking DNS again. */
export function pinnedLookup(pinned: { address: string; family: 4 | 6 }) {
  return ((_host: string, opts: { all?: boolean } | undefined, callback: (...args: unknown[]) => void) =>
    opts?.all ? callback(null, [{ address: pinned.address, family: pinned.family }]) : callback(null, pinned.address, pinned.family)) as never;
}

/**
 * GET `url` at the address it resolves to now, checked: no redirect is followed (a 3xx is the answer), and
 * at most `maxBytes` of the body are read. `ws:`/`wss:` are asked over `http:`/`https:`. No query.
 */
export async function checkedGet(url: URL, options: { headers: Record<string, string>; allow: BlockList; timeoutMs: number; maxBytes?: number }): Promise<{ status: number; body: string }> {
  if (url.search) throw new OutboundRefused("a URL with credentials, a query or a fragment");
  return checkedRequest(url, { maxBytes: 64 * 1024, ...options, method: "GET" });
}

/** An answer's headers, one string each (a repeated header's values joined). */
const headersOf = (headers: http.IncomingHttpHeaders): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).flatMap(([key, value]) => (value === undefined ? [] : [[key, Array.isArray(value) ? value.join(", ") : value]])));

/**
 * Any method to `url` at the address it resolves to now, checked as `checkedGet` is (no redirect followed, at most
 * `maxBytes` of the answer read), with a query and a body. For APIs the broker calls on the operator's behalf with
 * credentials (Cost Explorer, a payment provider), and for a webhook receiver's URL (its query sent as given): the
 * dial is pinned, so a name that resolves to an internal address is refused unless broker.yaml allows it.
 *
 * `timeoutMs` ends a request that goes quiet that long. `deadlineMs` ends it that long after it started whatever the
 * other side does (a slow lookup or connection, or an answer that trickles a byte at a time), and `statusOnly`
 * answers as soon as the status line and headers arrive, without reading the body (`body` is then ""). The answer's
 * headers come back too, one value each (an API's rate-limit headers).
 */
export async function checkedRequest(
  url: URL,
  options: { method: string; headers: Record<string, string>; body?: string | Buffer; allow: BlockList; timeoutMs: number; maxBytes?: number; deadlineMs?: number; statusOnly?: boolean },
): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  if (url.username || url.password || url.hash) throw new OutboundRefused("a URL with credentials or a fragment");
  if (!["https:", "http:", "wss:", "ws:"].includes(url.protocol)) throw new OutboundRefused("not an http or https URL");
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const body = options.body === undefined ? undefined : typeof options.body === "string" ? Buffer.from(options.body, "utf8") : options.body;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    if (options.deadlineMs === undefined) return;
    timer = setTimeout(() => {
      stop();
      reject(new OutboundRefused("no answer in time"));
    }, options.deadlineMs);
  });
  deadline.catch(() => undefined);
  try {
    const pinned = await Promise.race([resolveAllowed(url.hostname, options.allow), deadline]);
    const answer = new Promise<{ status: number; body: string; headers: Record<string, string> }>((resolve, reject) => {
      const request = (secure ? https : http).request(
        {
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || (secure ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: options.method,
          headers: { ...options.headers, ...(body ? { "content-length": String(body.length) } : {}) },
          timeout: options.timeoutMs,
          // The address checked above, not a second lookup that could answer otherwise.
          lookup: pinnedLookup(pinned),
        },
        (response) => {
          if (options.statusOnly) {
            resolve({ status: response.statusCode ?? 0, body: "", headers: headersOf(response.headers) });
            response.destroy();
            return;
          }
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
            if (text.length > maxBytes) response.destroy(new OutboundRefused("the answer is too large"));
          });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text, headers: headersOf(response.headers) }));
          response.on("error", reject);
        },
      );
      stop = () => void request.destroy(new OutboundRefused("no answer in time"));
      request.on("timeout", () => request.destroy(new OutboundRefused("no answer in time")));
      request.on("error", reject);
      request.end(body);
    });
    return await Promise.race([answer, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** What checkedFetch reads of an answer unless a call asks for more: an error, a write's, a test's or a probe's. */
export const SMALL_ANSWER = 64 * 1024;

/** checkedFetch's `init`: `maxBytes` is the most this call reads of the answer (an archive's GET: the policy's snapshot size). */
export type CheckedInit = RequestInit & { maxBytes?: number };

/**
 * A `fetch` for an address someone else chose that carries a body (a snapshot bucket's S3 endpoint): every request
 * is resolved and checked like checkedGet, connects to the address checked (pinned), and follows no redirect (a 3xx
 * is the answer). Its answer streams, and is cut at the call's `maxBytes` (SMALL_ANSWER unless it says): refused at
 * once when its content-length says it is larger, and failing as it is read when it turns out larger.
 */
export function checkedFetch(allow: BlockList, options: { maxBytes?: number } = {}): typeof fetch {
  const defaultMax = options.maxBytes ?? SMALL_ANSWER;
  const call = async (input: string | URL | Request, init: CheckedInit = {}): Promise<Response> => {
    const maxBytes = init.maxBytes ?? defaultMax;
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new OutboundRefused("only http and https");
    if (url.username || url.password || url.hash) throw new OutboundRefused("a URL with credentials or a fragment");
    const pinned = await resolveAllowed(url.hostname, allow);
    const secure = url.protocol === "https:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const body = init.body === undefined || init.body === null ? undefined : Buffer.from(init.body as Uint8Array);
    return new Promise<Response>((resolve, reject) => {
      const request = (secure ? https : http).request(
        {
          host,
          port: url.port || (secure ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET",
          headers: init.headers as Record<string, string>,
          // The address checked above, not a second lookup that could answer otherwise.
          lookup: pinnedLookup(pinned),
          ...(secure && !isIP(host) ? { servername: host } : {}),
        },
        (response) => {
          const status = response.statusCode ?? 0;
          const declared = Number(response.headers["content-length"]);
          if (Number.isFinite(declared) && declared > maxBytes) {
            response.destroy();
            return reject(new OutboundRefused("the answer is too large"));
          }
          const headers = new Headers(Object.entries(response.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]])));
          // A Response cannot carry a body with these statuses.
          if ([101, 204, 205, 304].includes(status)) return (response.resume(), resolve(new Response(null, { status, headers })));
          let size = 0;
          let done = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const fail = (error: unknown) => (done ? undefined : ((done = true), controller.error(error)));
              response.on("data", (chunk: Buffer) => {
                if (done) return;
                size += chunk.length;
                if (size > maxBytes) return (fail(new OutboundRefused("the answer is too large")), response.destroy());
                controller.enqueue(new Uint8Array(chunk));
                if ((controller.desiredSize ?? 1) <= 0) response.pause();
              });
              response.on("end", () => (done ? undefined : ((done = true), controller.close())));
              response.on("error", fail);
              response.on("close", () => fail(new OutboundRefused("the answer was cut off")));
            },
            pull: () => void response.resume(),
            cancel: () => void response.destroy(),
          });
          resolve(new Response(body, { status, headers }));
        },
      );
      const signal = init.signal;
      const abort = () => request.destroy(new OutboundRefused("no answer in time"));
      if (signal?.aborted) abort();
      signal?.addEventListener("abort", abort, { once: true });
      request.on("close", () => signal?.removeEventListener("abort", abort));
      request.on("error", reject);
      request.end(body);
    });
  };
  return call as typeof fetch;
}
