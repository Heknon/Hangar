/**
 * `bun run --filter @hangar/web dev:mock`: the mock broker plus Vite, proxying the API to it.
 * Open the printed URL and sign in as alice / hangar.
 */
import { createServer } from "vite";
import { startMockBroker } from "./mock-broker.ts";

const brokerPort = Number(process.env.MOCK_BROKER_PORT ?? 8787);
const broker = await startMockBroker(brokerPort);
process.env.HANGAR_BROKER_URL = `http://127.0.0.1:${brokerPort}`;
console.log(`mock broker on ${process.env.HANGAR_BROKER_URL} (sign in as alice / hangar)`);

const vite = await createServer({
  configFile: new URL("../vite.config.ts", import.meta.url).pathname,
  server: { port: Number(process.env.PORT ?? 5173) },
});
await vite.listen();
vite.printUrls();

const shutdown = async () => {
  await vite.close();
  broker.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
