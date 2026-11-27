import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

const server = createServer((request, response) => {
  const healthz = request.url === "/healthz";
  response.writeHead(200, { "content-type": "text/plain" });
  response.end(healthz ? "ok\n" : "hangar echo\n");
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
