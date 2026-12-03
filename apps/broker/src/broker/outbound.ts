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
 * at most `maxBytes` of the body are read. `ws:`/`wss:` are asked over `http:`/`https:`.
 */
export async function checkedGet(url: URL, options: { headers: Record<string, string>; allow: BlockList; timeoutMs: number; maxBytes?: number }): Promise<{ status: number; body: string }> {
  if (url.search) throw new OutboundRefused("a URL with credentials, a query or a fragment");
  return checkedRequest(url, { ...options, method: "GET" });
}

/**
 * A request to `url` at the address it resolves to now, checked as `resolveAllowed` does and dialled at that address
 * (pinned), so DNS cannot answer otherwise between the check and the connection. No redirect is followed (a 3xx is
 * the answer), at most `maxBytes` of the answer are read, and a URL with credentials or a fragment is refused. A query
 * is sent as given (a webhook receiver's own).
 *
 * `timeoutMs` ends a request that goes quiet that long. `deadlineMs` ends it that long after it started whatever the
 * other side does (a slow lookup or connection, or an answer that trickles a byte at a time), and `statusOnly`
 * answers as soon as the status line and headers arrive, without reading the body (`body` is then "").
 */
export async function checkedRequest(
  url: URL,
  options: { method: string; headers: Record<string, string>; body?: string | Buffer; allow: BlockList; timeoutMs: number; maxBytes?: number; deadlineMs?: number; statusOnly?: boolean },
): Promise<{ status: number; body: string }> {
  if (url.username || url.password || url.hash) throw new OutboundRefused("a URL with credentials, a query or a fragment");
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const maxBytes = options.maxBytes ?? 64 * 1024;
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
    const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = (secure ? https : http).request(
        {
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || (secure ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: options.method,
          headers: options.headers,
          timeout: options.timeoutMs,
          // The address checked above, not a second lookup that could answer otherwise.
          lookup: pinnedLookup(pinned),
        },
        (response) => {
          if (options.statusOnly) {
            resolve({ status: response.statusCode ?? 0, body: "" });
            response.destroy();
            return;
          }
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
            if (body.length > maxBytes) response.destroy(new OutboundRefused("the answer is too large"));
          });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          response.on("error", reject);
        },
      );
      stop = () => void request.destroy(new OutboundRefused("no answer in time"));
      request.on("timeout", () => request.destroy(new OutboundRefused("no answer in time")));
      request.on("error", reject);
      request.end(options.body);
    });
    return await Promise.race([answer, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
