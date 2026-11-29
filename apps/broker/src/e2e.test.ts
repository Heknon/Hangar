import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "bun:test";
import { WebSocket, WebSocketServer } from "ws";
import type { ConnectResponse, Environment } from "@hangar/protocol";
import { defineProvider, inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { GatewayFileConfig } from "./config.ts";
import { startBroker, startGateway } from "./server.ts";
import { api, GATEWAY_SECRET, readEvents, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "./testkit.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

it("harness flow: create → ready → connect → WebSocket through the gateway → activity", async () => {
  const upstream = createServer();
  new WebSocketServer({ server: upstream }).on("connection", (socket, req) => {
    socket.on("message", (data) => socket.send(`${req.headers["x-hangar-user"]}:${String(data)}`));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => (upstream.closeAllConnections(), upstream.close(resolve))));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const memory = memoryProvider({ readyAfterMs: 30 });
  const provider = defineProvider("memory", {
    ...memory,
    connect: async (request) => {
      await memory.connect(request);
      return { endpoints: [{ runtime: "echo", kind: "ws", url: upstreamUrl }] };
    },
  });
  const broker = await startBroker(testConfig(tempDir()), {
    db: testDb(),
    providers: { local: inProcessClient(provider) },
    policy: testPolicy(),
    templates: testTemplates(),
    eventPollMs: 20,
    reaper: false,
  });
  cleanup.push(() => broker.close());
  const gateway = await startGateway(
    GatewayFileConfig.parse({
      publicUrl: "https://hangar.test",
      gatewaySecret: GATEWAY_SECRET,
      gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url },
    }),
  );
  cleanup.push(() => gateway.close());

  const alice = api(broker.url, TOKENS.alice);
  const { body: env } = await alice<Environment>("POST", "/v1/environments", { runtimes: ["echo"] });
  await readEvents(`${broker.url}/v1/environments/${env.envId}/events`, TOKENS.alice, (e) => e.state === "ready");
  const { body } = await alice<ConnectResponse>("POST", `/v1/environments/${env.envId}:connect`);
  const endpoint = body.endpoints[0]!;
  if (endpoint.kind !== "ws") throw new Error("expected a ws endpoint");
  const url = endpoint.url.replace("wss://envs.test", gateway.url.replace("http", "ws"));

  const socket = new WebSocket(`${url}?hangar_token=${endpoint.token}`);
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  const reply = new Promise<string>((resolve) => socket.once("message", (data) => resolve(String(data))));
  socket.send("hi");
  expect(await reply).toBe("alice:hi");
  socket.close();

  const before = (await broker.broker.store.getEnv(env.envId))!.lastActiveAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await gateway.gateway.flushActivity();
  expect((await broker.broker.store.getEnv(env.envId))!.lastActiveAt > before).toBe(true);
});
