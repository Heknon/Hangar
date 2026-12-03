/**
 * A broker and its gateway in a process of their own, as `hangar server start` runs them, for process.test.ts: it
 * installs the process's last resort as the CLI does, prints `BROKER <url>` and `GATEWAY <url>`, logs, and serves
 * until killed. With `throw` it instead checks that last resort: it throws, rejects, and says ALIVE if it lived.
 */
import { createLogger } from "@hangar/telemetry";
import { guardProcess, startGateway } from "./server.ts";
import { GATEWAY_SECRET, TOKENS, testBroker } from "./testkit.ts";

const logger = createLogger({ service: "hangar-broker" });
guardProcess(logger);
if (process.argv[2] === "throw") {
  // An exception in an event handler and a rejection nobody handles: the process logs both and goes on.
  setTimeout(() => {
    throw new Error("thrown in a timer");
  }, 10);
  void Promise.reject(new Error("rejected with no handler"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.stdout.write("ALIVE\n");
  process.exit(0);
}
const broker = await testBroker({ logger, config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "password", label: "Hangar account" }] } } });
const gateway = await startGateway(
  {
    publicUrl: "https://hangar.test",
    gatewaySecret: GATEWAY_SECRET,
    gateway: { brokerUrl: broker.url, listen: { host: "127.0.0.1", port: 0 }, hostSuffix: "gw.test", idleTimeoutMinutes: 60, activityIntervalSeconds: 30 },
    telemetry: { hashKey: "a-hash-key-of-sixteen", metrics: {} },
  },
  { logger: createLogger({ service: "hangar-gateway" }) },
);
process.stdout.write(`BROKER ${broker.url}\nGATEWAY ${gateway.url}\n`);
