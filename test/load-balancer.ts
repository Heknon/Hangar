/**
 * The end-to-end suite's load balancer and scheduler, in their own process so the suite's synchronous CLI
 * calls do not stall them (test/e2e.test.ts, ISLET_E2E_BROKERS and ISLET_E2E_BACKGROUND).
 *
 *   bun test/load-balancer.ts <listen host> <listen port> <target port>... [--tick <secret>]
 *
 * Round robin over the targets (127.0.0.1) per request and per WebSocket, appending X-Forwarded-For and
 * streaming both ways, as a real one does for server-sent events and tunnels. With --tick, it is also the
 * scheduler: every 200 ms it calls POST /internal/tick/<job> through itself, one job after another.
 * GET /__lb answers what each target served and how the ticks went; it never reaches a broker.
 */
import { request, createServer } from "node:http";
import { connect } from "node:net";

const args = process.argv.slice(2);
const tickAt = args.indexOf("--tick");
const secret = tickAt >= 0 ? args[tickAt + 1] : undefined;
const [host, port, ...targets] = (tickAt >= 0 ? args.slice(0, tickAt) : args).map(String);
const ports = targets.map(Number);
const served = Object.fromEntries(ports.map((p) => [p, 0])) as Record<number, number>;
const ticks = { ok: 0, failed: [] as string[] };
let next = 0;
const pick = () => {
  const target = ports[next++ % ports.length]!;
  served[target]!++;
  return target;
};

const server = createServer((req, res) => {
  if (req.url === "/__lb") {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ served, ticks }));
  }
  const forwarded = [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ");
  const upstream = request({ host: "127.0.0.1", port: pick(), method: req.method, path: req.url, headers: { ...req.headers, "x-forwarded-for": forwarded } }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});

server.on("upgrade", (req, socket, head) => {
  const upstream = connect(pick(), "127.0.0.1", () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() !== "x-forwarded-for") lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    lines.push(`X-Forwarded-For: ${[req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ")}`);
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const close = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", close);
  socket.on("error", close);
});

server.listen(Number(port), host, () => console.log(`load balancer on ${host}:${port} -> ${ports.join(", ")}${secret ? ", ticking" : ""}`));

if (secret) {
  const jobs = ["reap", "recover", "forge-refresh", "offboarding", "retention", "agent-calls"];
  let job = 0;
  setInterval(() => {
    const name = jobs[job++ % jobs.length]!;
    fetch(`http://127.0.0.1:${port}/internal/tick/${name}`, { method: "POST", headers: { authorization: `Bearer ${secret}` } }).then(
      (r) => (r.ok ? ticks.ok++ : ticks.failed.push(`${name}: ${r.status}`)),
      (error) => ticks.failed.push(`${name}: ${error}`),
    );
  }, 200);
}
