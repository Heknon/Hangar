import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ResolvedSpec, RuntimeRequest, Spec, State } from "@hangar/protocol";

export interface EnvRow {
  envId: string;
  provider: string;
  owner: string;
  template: string | undefined;
  requestId: string;
  specHash: string;
  spec: ResolvedSpec;
  runtimes: RuntimeRequest[];
  labels: Record<string, string>;
  state: State;
  createdAt: string;
  lastActiveAt: string;
  idleTimeout: string | undefined;
  maxLifetime: string | undefined;
}

interface RawRow {
  env_id: string;
  provider: string;
  owner: string;
  template: string | null;
  request_id: string;
  spec_hash: string;
  spec: string;
  runtimes: string;
  labels: string;
  state: string;
  created_at: string;
  last_active_at: string;
  idle_timeout: string | null;
  max_lifetime: string | null;
}

const SCHEMA = `
create table if not exists envs (
  env_id text primary key,
  provider text not null,
  owner text not null,
  template text,
  request_id text not null,
  spec_hash text not null,
  spec text not null,
  runtimes text not null,
  labels text not null,
  state text not null,
  created_at text not null,
  last_active_at text not null,
  idle_timeout text,
  max_lifetime text,
  unique (owner, request_id)
);
create table if not exists overrides (user text primary key, spec text not null);
create table if not exists credentials (user text not null, name text not null, value text not null, primary key (user, name));
`;

const fromRaw = (r: RawRow): EnvRow => ({
  envId: r.env_id,
  provider: r.provider,
  owner: r.owner,
  template: r.template ?? undefined,
  requestId: r.request_id,
  specHash: r.spec_hash,
  spec: JSON.parse(r.spec) as ResolvedSpec,
  runtimes: JSON.parse(r.runtimes) as RuntimeRequest[],
  labels: JSON.parse(r.labels) as Record<string, string>,
  state: r.state as State,
  createdAt: r.created_at,
  lastActiveAt: r.last_active_at,
  idleTimeout: r.idle_timeout ?? undefined,
  maxLifetime: r.max_lifetime ?? undefined,
});

/** Broker state in `dataDir/broker.db`; credential values are AES-256-GCM encrypted with `dataDir/credentials.key`. */
export class Store {
  readonly db: DatabaseSync;
  readonly #key: Buffer;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir, "broker.db"));
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
    const keyPath = join(dataDir, "credentials.key");
    if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
    this.#key = Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64");
  }

  close(): void {
    this.db.close();
  }

  insertEnv(row: EnvRow): void {
    this.db
      .prepare(
        `insert into envs values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing`,
      )
      .run(
        row.envId,
        row.provider,
        row.owner,
        row.template ?? null,
        row.requestId,
        row.specHash,
        JSON.stringify(row.spec),
        JSON.stringify(row.runtimes),
        JSON.stringify(row.labels),
        row.state,
        row.createdAt,
        row.lastActiveAt,
        row.idleTimeout ?? null,
        row.maxLifetime ?? null,
      );
  }

  getEnv(envId: string): EnvRow | undefined {
    const raw = this.db.prepare("select * from envs where env_id = ?").get(envId) as RawRow | undefined;
    return raw && fromRaw(raw);
  }

  findByRequest(owner: string, requestId: string): EnvRow | undefined {
    const raw = this.db.prepare("select * from envs where owner = ? and request_id = ?").get(owner, requestId) as RawRow | undefined;
    return raw && fromRaw(raw);
  }

  /** Every environment that is not deleted. */
  liveEnvs(): EnvRow[] {
    return (this.db.prepare("select * from envs where state != 'deleted' order by created_at").all() as unknown as RawRow[]).map(fromRaw);
  }

  setState(envId: string, state: State): void {
    this.db.prepare("update envs set state = ? where env_id = ?").run(state, envId);
  }

  touch(envId: string, at: string): void {
    this.db.prepare("update envs set last_active_at = ? where env_id = ? and last_active_at < ?").run(at, envId, at);
  }

  getOverrides(user: string): Spec | undefined {
    const raw = this.db.prepare("select spec from overrides where user = ?").get(user) as { spec: string } | undefined;
    return raw && (JSON.parse(raw.spec) as Spec);
  }

  setOverrides(user: string, spec: Spec | undefined): void {
    if (spec === undefined) this.db.prepare("delete from overrides where user = ?").run(user);
    else this.db.prepare("insert into overrides values (?, ?) on conflict (user) do update set spec = excluded.spec").run(user, JSON.stringify(spec));
  }

  credentialNames(user: string): string[] {
    return (this.db.prepare("select name from credentials where user = ? order by name").all(user) as { name: string }[]).map((r) => r.name);
  }

  getCredential(user: string, name: string): string | undefined {
    const raw = this.db.prepare("select value from credentials where user = ? and name = ?").get(user, name) as { value: string } | undefined;
    return raw && this.#decrypt(raw.value);
  }

  setCredential(user: string, name: string, value: string | undefined): void {
    if (value === undefined) this.db.prepare("delete from credentials where user = ? and name = ?").run(user, name);
    else {
      this.db
        .prepare("insert into credentials values (?, ?, ?) on conflict (user, name) do update set value = excluded.value")
        .run(user, name, this.#encrypt(value));
    }
  }

  #encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }

  #decrypt(value: string): string {
    const raw = Buffer.from(value, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }
}
