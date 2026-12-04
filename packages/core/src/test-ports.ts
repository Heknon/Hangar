import { readFileSync } from "node:fs";
import { createServer } from "node:net";

/**
 * Ports for tests that must name one before anything listens on it: a broker is told its gateway's URL before the
 * gateway starts, a CLI is given `--local-port`, a case needs a port where nothing listens.
 *
 * A port freed after listen(0) goes back to the kernel's ephemeral pool, and in a parallel run the next listen(0)
 * anywhere on the machine (a gateway, a control runtime, an HTTP client's own end) can take it before the test binds
 * it again: EADDRINUSE, or a "closed" port that answers. These ports come from below the ephemeral range, which
 * listen(0) and outgoing connections never use, are checked free by binding them, and are never handed out twice in
 * one process. Two processes picking the same one at once is left to chance over some ten thousand ports.
 */

const handedOut = new Set<number>();
const FLOOR = 20000;

/** The first port of the kernel's ephemeral range: Linux's from /proc, else the IANA range macOS uses. */
function ephemeralStart(): number {
  try {
    const low = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]);
    if (low > FLOOR + 1000) return low;
  } catch {}
  return process.platform === "linux" ? 32768 : 49152;
}

const bindable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => probe.close(() => resolve(true)));
  });

/** A port nothing on 127.0.0.1 listens on now and no listen(0) will be given: bind it, or use it as a closed port. */
export async function unusedPort(): Promise<number> {
  const top = ephemeralStart();
  for (let tries = 0; tries < 200; tries++) {
    const port = FLOOR + Math.floor(Math.random() * (top - FLOOR));
    if (handedOut.has(port)) continue;
    handedOut.add(port); // before the check, so concurrent calls cannot both take it
    if (await bindable(port)) return port;
  }
  throw new Error(`no free port found between ${FLOOR} and ${top}`);
}
