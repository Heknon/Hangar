import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

const CRASH_MARKER = "/tmp/hangar-echo-crash";
// Test hook: fail at start, printing HANGAR_ECHO_FAIL (a runtime that dies with something sensitive in its output).
if (process.env.HANGAR_ECHO_FAIL) {
  process.stderr.write(`echo: ${process.env.HANGAR_ECHO_FAIL}\n`);
  process.exit(3);
}
if (existsSync(CRASH_MARKER)) {
  process.stderr.write("echo: crashing on request\n");
  process.exit(7);
}

const IDENTITY = ["HANGAR_ENV_ID", "HANGAR_OWNER", "HANGAR_ASSERTION_ISSUER", "HANGAR_ASSERTION_JWKS_URL"];

const server = createServer((request, response) => {
  if (request.url === "/hangar-env") {
    const env = Object.fromEntries(IDENTITY.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ env, headers: { user: request.headers["x-hangar-user"] ?? null } }));
    return;
  }
  // Test hooks: act busy (the harness side of the activity contract), or crash to exercise degraded runtimes.
  if (request.url === "/hangar-busy" && process.env.HANGAR_ACTIVITY_FILE) {
    writeFileSync(process.env.HANGAR_ACTIVITY_FILE, `${new Date().toISOString()}\n`);
  }
  // Test hooks for previews: what the app was sent, and a body echoed back (bytes both ways).
  if (request.url === "/hangar-request") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ method: request.method, url: request.url, headers: request.headers }));
    return;
  }
  if (request.method === "POST") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    request.pipe(response);
    return;
  }
  if (request.url === "/hangar-crash") {
    writeFileSync(CRASH_MARKER, "");
    response.end("bye\n");
    process.stderr.write("echo: crashing on request\n");
    setTimeout(() => process.exit(7), 50);
    return;
  }
  response.writeHead(200, { "content-type": "text/plain" });
  response.end(request.url === "/healthz" ? "ok\n" : "hangar echo\n");
});
const wss = new WebSocketServer({ server });
wss.on("connection", (socket) => {
  socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
});
server.listen(port, host, () => process.stdout.write(`echo listening on ${host}:${port}\n`));

const stop = () => {
  for (const client of wss.clients) client.terminate();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
