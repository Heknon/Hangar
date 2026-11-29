import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { providerClients } from "./broker.ts";

const dir = mkdtempSync(join(tmpdir(), "hangar-test-provider-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A CLI provider that writes down the variables it was started with, then answers with an error. */
const script = join(dir, "dump.ts");
writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.DUMP!, JSON.stringify(Object.keys(process.env)));\nprocess.stdout.write(JSON.stringify({ error: { code: "internal", message: "dumped", retryable: false } }) + "\\n");\n`);

async function startedWith(inheritEnv: boolean | undefined): Promise<string[]> {
  const dump = join(dir, `${inheritEnv}.json`);
  const clients = providerClients({ p: { cli: [process.execPath, script], env: { DUMP: dump, PATH: process.env.PATH ?? "" }, ...(inheritEnv === undefined ? {} : { inheritEnv }) } as never });
  await clients.p!.call("capabilities", {}).catch(() => undefined);
  return JSON.parse(readFileSync(dump, "utf8")) as string[];
}

describe("a CLI provider's environment", () => {
  it("is the broker's under its own env by default, and its own env alone with inheritEnv: false", async () => {
    process.env.HANGAR_TEST_SHELL_SECRET = "s3cret";
    try {
      expect(await startedWith(undefined)).toContain("HANGAR_TEST_SHELL_SECRET");
      const alone = await startedWith(false);
      expect(alone).not.toContain("HANGAR_TEST_SHELL_SECRET");
      expect(alone).toEqual(expect.arrayContaining(["DUMP", "PATH"]));
    } finally {
      delete process.env.HANGAR_TEST_SHELL_SECRET;
    }
  });
});
