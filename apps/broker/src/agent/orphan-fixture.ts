// A broker in a process of its own on a shared Postgres (argv: database URL, encryption key, data directory), so a
// test can kill it with SIGKILL while it waits for an agent (agent-calls.test.ts). Ticks with CRON_SECRET.
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { startBroker } from "../server.ts";
import { testConfig, testPolicy, testTemplates } from "../testkit.ts";
import { postgresDb } from "../broker/db.ts";

const [url, key, dataDir] = process.argv.slice(2) as [string, string, string];
const running = await startBroker(
  testConfig(dataDir, { database: { url }, encryptionKey: key, agents: { pollWaitSeconds: 1, pollIntervalMs: 50, offlineAfterSeconds: 60, backgroundWaitSeconds: 1, attachWindowSeconds: 2 }, background: { agentCallsSeconds: 1 } }),
  { db: postgresDb(url), policy: testPolicy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } },
);
console.log(`URL ${running.url}`);
