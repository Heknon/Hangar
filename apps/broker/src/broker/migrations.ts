import type { Db } from "./db.ts";

/**
 * Ordered schema migrations; each runs once, in its own transaction, under an advisory lock so
 * broker replicas starting together apply it exactly once. Never edit a released migration: add one.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `create table users (
      id text primary key,
      name text,
      email text,
      admin boolean not null default false,
      source text not null check (source in ('ldap', 'oidc', 'static')),
      created_at timestamptz not null default now(),
      last_login_at timestamptz
    )`,
    `create table sessions (
      token_hash text primary key,
      user_id text not null references users (id) on delete cascade,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    )`,
    `create index sessions_expires_at on sessions (expires_at)`,
    `create table api_tokens (
      id text primary key,
      user_id text not null references users (id) on delete cascade,
      name text not null,
      token_hash text not null unique,
      created_at timestamptz not null default now(),
      last_used_at timestamptz,
      expires_at timestamptz,
      unique (user_id, name)
    )`,
    // Owners are user ids from any auth method, so they are not foreign keys: OIDC and static-token users have no row until they need one.
    `create table environments (
      env_id text primary key,
      provider_scope text not null check (provider_scope in ('shared', 'user')),
      provider_owner text not null default '',
      provider text not null,
      owner text not null,
      template text,
      request_id text not null,
      spec_hash text not null,
      spec jsonb not null,
      runtimes jsonb not null,
      labels jsonb not null,
      state text not null,
      created_at timestamptz not null,
      last_active_at timestamptz not null,
      idle_timeout text,
      max_lifetime text,
      unique (owner, request_id),
      check ((provider_scope = 'shared') = (provider_owner = ''))
    )`,
    `create index environments_live on environments (owner) where state <> 'deleted'`,
    `create table overrides (user_id text primary key, spec jsonb not null, updated_at timestamptz not null default now())`,
    `create table credentials (
      user_id text not null,
      name text not null,
      value text not null,
      updated_at timestamptz not null default now(),
      primary key (user_id, name)
    )`,
    `create table providers (
      owner text not null,
      name text not null,
      kind text not null check (kind in ('kubernetes', 'openshift')),
      description text,
      settings jsonb not null,
      auth_method text not null check (auth_method in ('token', 'clientCertificate', 'kubeconfig')),
      auth text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_test jsonb,
      primary key (owner, name)
    )`,
    `create table templates (
      owner text not null,
      name text not null,
      description text,
      source text not null,
      visibility text not null default 'private' check (visibility in ('private', 'public')),
      tags jsonb not null default '[]',
      uses integer not null default 0 check (uses >= 0),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (owner, name)
    )`,
    `create index templates_public on templates (uses desc, updated_at desc) where visibility = 'public'`,
    `create table images (
      id text primary key,
      owner text not null,
      ref text not null,
      label text not null,
      description text,
      default_user text,
      created_at timestamptz not null default now(),
      unique (owner, ref)
    )`,
    `create table signing_keys (id text primary key, jwk text not null, created_at timestamptz not null default now())`,
    // Small values such as the key check that catches a wrong encryption key at startup.
    `create table meta (key text primary key, value text not null)`,
  ],
  // maxLifetime (a cap from creation) gave way to ttl (delete after this long without activity); recovery needs the desired state.
  [
    `alter table environments drop column max_lifetime`,
    `alter table environments add column ttl text`,
    `alter table environments add column desired_state text not null default 'running' check (desired_state in ('running', 'stopped', 'deleted'))`,
    `alter table environments add column recovery jsonb`,
  ],
];

const LOCK = 0x48414e47; // "HANG"

export async function migrate(db: Db): Promise<number[]> {
  // `create table if not exists` races between replicas too, so it takes the lock as well.
  await db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock($1)", [LOCK]);
    await tx.query("create table if not exists schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
  });
  const applied: number[] = [];
  for (const [index, statements] of MIGRATIONS.entries()) {
    const version = index + 1;
    await db.transaction(async (tx) => {
      await tx.query("select pg_advisory_xact_lock($1)", [LOCK]);
      const { rows } = await tx.query("select 1 from schema_migrations where version = $1", [version]);
      if (rows.length) return;
      for (const statement of statements) await tx.query(statement);
      await tx.query("insert into schema_migrations (version) values ($1)", [version]);
      applied.push(version);
    });
  }
  return applied;
}
