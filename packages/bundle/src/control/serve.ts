import { createServer } from "node:http";

/**
 * The control runtime (`hangar control`, next.md section 3): in every environment, as the environment's user, on
 * the port its manifest names. Its channels (run, shell, tcp) are served from here; this build answers its health
 * check and refuses everything else with 501, so an environment with no other runtime still starts and is healthy.
 */
export function serveControl(env: NodeJS.ProcessEnv = process.env): void {
  const port = Number(env.PORT ?? 7681);
  const host = env.HOST ?? "0.0.0.0";
  const server = createServer((request, response) => {
    if (request.url === "/healthz") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok\n");
      return;
    }
    response.writeHead(501, { "content-type": "text/plain" });
    response.end("this environment's control runtime has no run, shell or tcp channel yet\n");
  });
  server.listen(port, host, () => process.stdout.write(`control listening on ${host}:${port}\n`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
