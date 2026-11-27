import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

const IDENTITY = ["HANGAR_ENV_ID", "HANGAR_OWNER", "HANGAR_ASSERTION_ISSUER", "HANGAR_ASSERTION_JWKS_URL"];

const server = createServer((request, response) => {
  if (request.url === "/hangar-env") {
    const env = Object.fromEntries(IDENTITY.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ env, headers: { user: request.headers["x-hangar-user"] ?? null } }));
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
