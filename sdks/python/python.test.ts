import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { inProcessClient } from "../../packages/provider-kit/src/index.ts";
import { memoryProvider } from "../../providers/memory/src/index.ts";
import { testBroker, TOKENS } from "../../apps/broker/src/testkit.ts";

/** The Python SDK's tests: tests/test_sdk.py against a broker in this process with the memory provider, tests/test_network.py against servers that misbehave. */

const python = ["python3", "/usr/local/bin/python3"].find((bin) => spawnSync(bin, ["-c", "import sys; assert sys.version_info >= (3, 11)"]).status === 0);
let broker: Awaited<ReturnType<typeof testBroker>>;

describe.skipIf(!python)("the Python SDK", () => {
  beforeAll(async () => {
    broker = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { webhooks: { allowPrivate: ["127.0.0.1/32"] } } });
  });
  afterAll(() => broker?.close());

  it("passes its tests against a broker", async () => {
    // Asynchronously: the broker answering the tests runs in this process.
    const child = Bun.spawn([python!, "-m", "unittest", "-v", "tests.test_sdk", "tests.test_network"], {
      cwd: import.meta.dir,
      env: { ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, PYTHONDONTWRITEBYTECODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, err).toBe(0);
    expect(err).toContain("Ran 15 tests");
    expect(err).not.toContain("skipped");
  }, 60_000);
});
