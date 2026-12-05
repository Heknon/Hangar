import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** What `islet agent start --enroll` keeps: the credential and whose it is. Readable by its owner only. */
export const AgentCredentialFile = z.object({
  controlPlane: z.string(),
  agentId: z.string(),
  owner: z.string(),
  name: z.string(),
  credential: z.string(),
});
export type AgentCredentialFile = z.infer<typeof AgentCredentialFile>;

/** What a running agent last said about itself, for `islet agent status`. No secrets. */
export const AgentStatusFile = z.object({
  pid: z.number(),
  version: z.string(),
  controlPlane: z.string(),
  agentId: z.string(),
  name: z.string(),
  startedAt: z.string(),
  lastPollAt: z.string().optional(),
  lastError: z.string().optional(),
  providers: z.array(z.string()),
  gatewayUrl: z.string().optional(),
  running: z.number(),
  done: z.number(),
  refused: z.number(),
  failed: z.number(),
  stoppedAt: z.string().optional(),
});
export type AgentStatusFile = z.infer<typeof AgentStatusFile>;

/** An agent's state directory: 0700, each file 0600, written whole (a rename) so a crash never leaves half of one. */
export class AgentState {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(join(dir, "pending"), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  #write(name: string, value: unknown): void {
    const path = join(this.dir, name);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  }

  #read(name: string): unknown {
    const path = join(this.dir, name);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown) : undefined;
  }

  credential(): AgentCredentialFile | undefined {
    const raw = this.#read("credential.json");
    return raw === undefined ? undefined : AgentCredentialFile.parse(raw);
  }

  saveCredential(value: AgentCredentialFile): void {
    this.#write("credential.json", value);
  }

  /** The gateway token the control plane gave this agent's gateway, kept across restarts. */
  gatewayToken(): string | undefined {
    const raw = this.#read("gateway.json") as { token?: string } | undefined;
    return raw?.token;
  }

  saveGatewayToken(token: string): void {
    this.#write("gateway.json", { token });
  }

  status(): AgentStatusFile | undefined {
    const raw = this.#read("status.json");
    return raw === undefined ? undefined : AgentStatusFile.parse(raw);
  }

  saveStatus(value: AgentStatusFile): void {
    this.#write("status.json", value);
  }

  /**
   * An answer not yet taken by the control plane: kept until it is, so an agent that stops between running a call
   * and posting its answer posts that answer when it starts again, instead of running the call twice.
   */
  pending(): { id: string; body: unknown }[] {
    return readdirSync(join(this.dir, "pending"))
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ id: name.slice(0, -5), body: JSON.parse(readFileSync(join(this.dir, "pending", name), "utf8")) as unknown }));
  }

  pendingFor(id: string): unknown {
    return this.#read(join("pending", `${safe(id)}.json`));
  }

  savePending(id: string, body: unknown): void {
    this.#write(join("pending", `${safe(id)}.json`), body);
  }

  clearPending(id: string): void {
    rmSync(join(this.dir, "pending", `${safe(id)}.json`), { force: true });
  }
}

/** A call id as a file name: the control plane's ids are `call-` and base64url, nothing else is taken. */
function safe(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error(`not a call id: ${id}`);
  return id;
}
