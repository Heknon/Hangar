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
  // Connected forge accounts, the OAuth flows in progress, and each environment's credential for fetching their tokens.
  [
    `create table forge_accounts (
      owner text not null,
      host text not null,
      kind text not null check (kind in ('gitlab', 'github')),
      via text not null check (via in ('oauth', 'token')),
      access_token text not null,
      refresh_token text,
      expires_at timestamptz,
      scopes jsonb not null default '[]',
      account text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_refreshed_at timestamptz,
      last_error text,
      refreshing_until timestamptz,
      primary key (owner, host)
    )`,
    `create index forge_accounts_expiry on forge_accounts (expires_at) where refresh_token is not null`,
    `create table oauth_states (
      state_hash text primary key,
      owner text not null,
      host text not null,
      verifier text not null,
      browser_hash text not null,
      expires_at timestamptz not null
    )`,
    `alter table environments add column env_token_hash text`,
    `create unique index environments_env_token on environments (env_token_hash) where env_token_hash is not null`,
  ],
  // Each user's Artifactory token (policy's one Artifactory), delivered to environments with the forge tokens.
  [
    `create table artifactory_accounts (
      owner text primary key,
      token text not null,
      username text,
      expires_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`,
  ],
  // The environment list as a query: who it is shared with, when and by whom it was deleted (retention,
  // recently deleted), and the idle and ttl deadlines so the reaper reads only candidates.
  [
    `alter table environments add column share_with text[] not null default '{}'`,
    `update environments set share_with = array(
       select distinct trim(name) from unnest(string_to_array(labels->>'hangar.dev/share-with', ',')) as name where trim(name) <> ''
     ) where labels ? 'hangar.dev/share-with'`,
    `alter table environments add column deleted_at timestamptz, add column deleted_by text, add column deleted_reason text`,
    `update environments set deleted_at = last_active_at where state = 'deleted'`,
    `alter table environments add column idle_seconds integer, add column ttl_seconds integer`,
    `update environments set
       idle_seconds = substring(idle_timeout from '^\\d+')::integer * case right(idle_timeout, 1) when 's' then 1 when 'm' then 60 when 'h' then 3600 else 86400 end
     where idle_timeout ~ '^\\d+[smhd]$'`,
    `update environments set
       ttl_seconds = substring(ttl from '^\\d+')::integer * case right(ttl, 1) when 's' then 1 when 'm' then 60 when 'h' then 3600 else 86400 end
     where ttl ~ '^\\d+[smhd]$'`,
    `alter table environments add column idle_at timestamptz, add column ttl_at timestamptz`,
    `update environments set idle_at = last_active_at + make_interval(secs => idle_seconds), ttl_at = last_active_at + make_interval(secs => ttl_seconds)`,
    `drop index environments_live`,
    `create index environments_owner_live on environments (owner, created_at desc, env_id desc) where state <> 'deleted'`,
    `create index environments_live_created on environments (created_at desc, env_id desc) where state <> 'deleted'`,
    `create index environments_share_with on environments using gin (share_with) where state <> 'deleted'`,
    `create index environments_labels on environments using gin (labels jsonb_path_ops) where state <> 'deleted'`,
    `create index environments_owner_deleted on environments (owner, deleted_at desc, env_id desc) where state = 'deleted'`,
    `create index environments_deleted_at on environments (deleted_at) where state = 'deleted'`,
    `create index environments_idle_at on environments (idle_at) where state <> 'deleted' and idle_at is not null`,
    `create index environments_ttl_at on environments (ttl_at) where state <> 'deleted' and ttl_at is not null`,
    `create index environments_recover on environments (env_id) where state <> 'deleted' and desired_state = 'running'`,
  ],
  // Snapshots of environments' state, and which one a new environment restores on its fresh disk.
  [
    `create table snapshots (
      id text primary key,
      env_id text not null,
      owner text not null,
      key text not null,
      size bigint not null,
      reason text not null,
      created_at timestamptz not null
    )`,
    `create index snapshots_env on snapshots (env_id, created_at desc)`,
    `create index snapshots_created on snapshots (created_at)`,
    `alter table environments add column restore_from text`,
  ],
  // Zones environments requested, and the requests waiting for an approver.
  [
    `create table zones (
      zone_id text primary key,
      env_id text not null,
      owner text not null,
      kind text not null,
      target jsonb not null,
      size jsonb not null,
      state text not null,
      handle text,
      rule text not null,
      reason text not null,
      duration text,
      created_at timestamptz not null,
      expires_at timestamptz,
      keep_until timestamptz,
      checkpoint jsonb,
      warnings jsonb not null default '[]',
      message text
    )`,
    `create index zones_env on zones (env_id)`,
    `create index zones_live on zones (state) where state not in ('released', 'denied', 'failed')`,
    `create table zone_requests (
      id text primary key,
      zone_id text not null,
      env_id text not null,
      owner text not null,
      type text not null check (type in ('create', 'resize', 'extend')),
      size jsonb,
      until timestamptz,
      reason text not null,
      exceeds text not null,
      rule text not null,
      state text not null check (state in ('pending', 'approved', 'denied', 'expired')),
      created_at timestamptz not null,
      decide_by timestamptz not null,
      decided_by text,
      decided_at timestamptz,
      note text
    )`,
    `create index zone_requests_pending on zone_requests (zone_id) where state = 'pending'`,
  ],
  // Zones from plugins: the zone provider that built each zone (null: the environment's own) and its options.
  [
    `alter table zones add column zone_provider text`,
    `alter table zones add column options jsonb not null default '{}'::jsonb`,
  ],
  // A create or start waiting to be seen ready, for islet_environment_ready_seconds: { since, start }.
  [`alter table environments add column ready_wait jsonb`],
  // Pause replaces stop as the user's verb: paused, pausing, and snapshots taken as an environment pauses.
  [
    `alter table environments drop constraint environments_desired_state_check`,
    `update environments set desired_state = 'paused' where desired_state = 'stopped'`,
    `alter table environments add constraint environments_desired_state_check check (desired_state in ('running', 'paused', 'deleted'))`,
    `update environments set state = 'paused' where state = 'stopped'`,
    `update environments set state = 'pausing' where state = 'stopping'`,
    `update snapshots set reason = 'pause' where reason = 'stop'`,
  ],
  // Pause levels: the level a paused environment is at, and when the reaper next looks at it (an escalation, or an archive finishing).
  [
    `alter table environments add column pause jsonb, add column escalate_at timestamptz`,
    `create index environments_escalate_at on environments (escalate_at) where state <> 'deleted' and escalate_at is not null`,
  ],
  // Names: unique per owner among environments that are not deleted; deleted ones keep theirs, for resume by name.
  [
    `alter table environments add column name text`,
    `update environments set name = 'environment-' || left(md5(env_id), 8)`,
    `alter table environments alter column name set not null`,
    // Names it had before a rename: a provider told an earlier one may still repeat it, so telemetry keeps it out too.
    `alter table environments add column former_names jsonb not null default '[]'::jsonb`,
    `create unique index environments_owner_name on environments (owner, name) where state <> 'deleted'`,
    `create index environments_owner_name_deleted on environments (owner, name, deleted_at desc) where state = 'deleted'`,
  ],
  // 13: whether a create read the repo's own devcontainer file, so a resume from a snapshot does the same.
  [`alter table environments add column use_repo_config boolean not null default true`],
  // 14: a start in progress (a user's resume, recovery's restart) holds the row until then, so two never run
  // at once and an archive never deletes under one.
  [`alter table environments add column starting_until timestamptz`],
  // 15: that lease becomes every lifecycle change's (pause, resume, archive, escalation, ttl, recovery,
  // delete, recreate), held by one token at a time.
  [`alter table environments rename column starting_until to lease_until`, `alter table environments add column lease_token text`],
  // 16: a paused environment recovery must look at again for drift (its provider running it anyway), and when:
  // set when a check could not finish, cleared once one did.
  [`alter table environments add column drift_check_at timestamptz`, `alter table environments add column drift_failures integer not null default 0`],
  // 17: the version a rename is pushed into the running environment with: kept in the row so it only grows,
  // whatever any broker's clock says.
  [`alter table environments add column rename_version bigint not null default 0`],
  // 18: an environment's exposed ports (next.md section 4), each previewed through the gateway at p<port>.
  [
    `create table env_ports (
      env_id text not null references environments (env_id) on delete cascade,
      port integer not null check (port between 1 and 65535),
      protocol text not null default 'http' check (protocol in ('http')),
      visibility text not null check (visibility in ('private', 'link')),
      source text not null check (source in ('forwardPorts', 'user')),
      created_by text not null,
      created_at timestamptz not null default now(),
      primary key (env_id, port)
    )`,
    // Environments from before ports get their forwardPorts exposed privately, as create does now (what create
    // would skip is skipped: another host's port, control's 7022, anything that is not a port number).
    `insert into env_ports (env_id, port, protocol, visibility, source, created_by)
     select distinct e.env_id, p.port, 'http', 'private', 'forwardPorts', e.owner
     from environments e
     cross join lateral (
       select regexp_replace(f #>> '{}', '^(localhost|127[.]0[.]0[.]1):', '')::integer as port
       from jsonb_array_elements(case when jsonb_typeof(e.spec -> 'forwardPorts') = 'array' then e.spec -> 'forwardPorts' else '[]'::jsonb end) f
       where jsonb_typeof(f) in ('number', 'string') and (f #>> '{}') ~ '^((localhost|127[.]0[.]0[.]1):)?[0-9]{1,5}$'
     ) p
     where e.state <> 'deleted' and p.port between 1 and 65535 and p.port <> 7022
     on conflict do nothing`,
  ],
  // 19: share links to a port's preview; only the secret's hash is kept, and a revoked link stays until it expires.
  [
    `create table env_port_links (
      id text primary key,
      env_id text not null,
      port integer not null,
      secret_hash text not null unique,
      created_by text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz,
      foreign key (env_id, port) references env_ports (env_id, port) on delete cascade
    )`,
    `create index env_port_links_env on env_port_links (env_id, port)`,
  ],
  // 20: a generation every lifecycle change bumps, so a look at the provider that started before a change writes
  // nothing after it, even when the state has come back to what the look read (paused, then running again).
  [
    `alter table environments add column generation bigint not null default 0`,
    `create function environments_bump_generation() returns trigger language plpgsql as $$
     begin
       if new.state is distinct from old.state or new.desired_state is distinct from old.desired_state
          or new.pause is distinct from old.pause or new.restore_from is distinct from old.restore_from then
         new.generation := old.generation + 1;
       end if;
       return new;
     end $$`,
    `create trigger environments_generation before update on environments for each row execute function environments_bump_generation()`,
  ],
  // 21: background jobs: who runs each one now, and when it last ran, so every broker and every external tick
  // runs it at most once per interval.
  [
    `create table jobs (
      name text primary key,
      holder text,
      held_until timestamptz,
      last_started_at timestamptz,
      last_finished_at timestamptz,
      cursor text
    )`,
  ],
  // 22: failed sign-ins, so every replica counts the same (they were in each broker's memory). Keys are hashes.
  [`create table login_failures (key_hash text primary key, count integer not null, since timestamptz not null)`],
  // 23: sign-in providers. Each person's identity at a provider (its id and their subject there) maps to one
  // Islet user; local accounts' password hashes; one-time invite links; OIDC sign-ins in progress.
  [
    `alter table users drop constraint users_source_check`,
    `alter table users add constraint users_source_check check (source in ('ldap', 'oidc', 'static', 'password'))`,
    `create index users_email on users (lower(email)) where email is not null`,
    `create table identities (
      provider_id text not null,
      subject text not null,
      user_id text not null references users (id) on delete cascade,
      created_at timestamptz not null default now(),
      last_login_at timestamptz,
      primary key (provider_id, subject)
    )`,
    `create index identities_user on identities (user_id)`,
    `create table passwords (user_id text primary key references users (id) on delete cascade, hash text not null, updated_at timestamptz not null default now())`,
    `create table invites (
      token_hash text primary key,
      user_id text not null,
      name text,
      email text,
      admin boolean not null default false,
      created_by text not null,
      expires_at timestamptz not null
    )`,
    `create table oidc_flows (
      state_hash text primary key,
      provider_id text not null,
      nonce text not null,
      verifier text not null,
      browser_hash text not null,
      return_to text not null,
      remember boolean not null default false,
      expires_at timestamptz not null
    )`,
  ],
  // 24: shares with roles (next.md section 17), with a user or an org, in place of the share-with label, which
  // gave everyone it named full access. Those become `user` shares, what they could do short of deleting.
  [
    `create table shares (
      env_id text not null,
      kind text not null check (kind in ('user', 'org')),
      subject text not null,
      role text not null check (role in ('viewer', 'user', 'admin')),
      granted_by text not null,
      created_at timestamptz not null default now(),
      primary key (env_id, kind, subject)
    )`,
    `create index shares_subject on shares (kind, subject)`,
    `insert into shares (env_id, kind, subject, role, granted_by)
       select env_id, 'user', unnest(share_with), 'user', owner from environments where share_with <> '{}' on conflict do nothing`,
    `drop index environments_share_with`,
    `alter table environments drop column share_with`,
  ],
  // 25: what an API token may do (scopes) and touch (limits). Tokens made before scopes could do everything.
  [`alter table api_tokens add column scopes jsonb not null default '["admin"]'::jsonb, add column limits jsonb`],
  // 26: orgs (optional, next.md section 17). An org's environments are owned by `org:<slug>`; who made each is
  // kept, because when they leave the org what they made is paused, then archived, then deleted (offboarding).
  [
    `create table orgs (id text primary key, slug text not null unique, name text not null, created_by text not null, created_at timestamptz not null default now())`,
    `create table org_members (
      org_id text not null references orgs (id) on delete cascade,
      user_id text not null,
      role text not null check (role in ('owner', 'admin', 'member')),
      joined_at timestamptz not null default now(),
      primary key (org_id, user_id)
    )`,
    `create index org_members_user on org_members (user_id)`,
    `alter table environments add column created_by text`,
    `update environments set created_by = owner`,
    `alter table environments alter column created_by set not null`,
    `alter table environments add column offboarding jsonb`,
    `create index environments_offboarding on environments ((offboarding->>'next')) where offboarding is not null and state <> 'deleted'`,
  ],
  // 27: retention each owner chooses (next.md section 17), and the audit trail kept in Postgres (the `postgres`
  // audit sink) so it can follow it: each entry belongs to the owner of what it is about.
  [
    `create table retention (owner text primary key, settings jsonb not null, updated_by text not null, updated_at timestamptz not null default now())`,
    `create table audit_entries (id bigserial primary key, ts timestamptz not null, owner text not null, env_id text, entry jsonb not null)`,
    `create index audit_entries_owner on audit_entries (owner, ts)`,
    `create index audit_entries_ts on audit_entries (ts)`,
  ],
  // 28: gateways people run themselves, registered to a user or an org; providers name one in their settings.
  [
    `create table gateways (
      id text primary key,
      owner text not null,
      url text not null,
      host_suffix text,
      token_hash text not null unique,
      created_by text not null,
      created_at timestamptz not null default now(),
      checked_at timestamptz,
      verified_at timestamptz,
      last_error text
    )`,
    `create index gateways_owner on gateways (owner)`,
  ],
  // 29: whether a user's email was verified, by its identity provider or by the operator (an invite, the
  // directory). Only a verified one links a new sign-in by email. OIDC emails from before are not known to be.
  [
    `alter table users add column email_verified boolean not null default false`,
    `update users set email_verified = true where email is not null and source in ('ldap', 'password', 'static')`,
  ],
  // 30: whether an invite that resets an existing account's password keeps its API tokens (by default it does not).
  [`alter table invites add column keep_tokens boolean not null default false`],
  // 31: a deleted org stays as a tombstone (its slug taken, its members gone) while anything is kept under
  // org:<slug> (deleted environments, snapshots, audit entries), so nobody else becomes their owner.
  [`alter table orgs add column deleted_at timestamptz`],
  // 32: who lost access to which environment, and when, for gateways to cut their tunnels and refuse the tokens
  // they hold: `connect` (its runtimes) or `all` (its previews too). Kept a day; gateways ask for the last minutes.
  [
    `create table revocations (id bigserial primary key, env_id text not null, user_id text not null, scope text not null, at timestamptz not null default now())`,
    `create index revocations_at on revocations (at)`,
  ],
  // 33: whether an invite was made for an account that already existed (a reset of it, by an admin's choice), so
  // one made for a new account never hands over one that an identity has come to hold since.
  [`alter table invites add column reset boolean not null default false`],
  // 34 (phase 3): named snapshots, kept until deleted and never pruned; disk snapshots the provider holds
  // (`handle`, no archive), `pending` while the provider takes one and `failed` (why) if it could not; the store
  // each snapshot is in; and what each provider's probe found per scope.
  [
    `alter table snapshots add column name text, add column kind text not null default 'light' check (kind in ('light', 'disk')),
      add column store text, add column handle text, add column pending boolean not null default false, add column failed text`,
    `create index snapshots_pending on snapshots (created_at) where pending`,
    `create unique index snapshots_env_name on snapshots (env_id, name) where name is not null`,
    `create index snapshots_owner_named on snapshots (owner) where name is not null`,
    `create table probe_results (
      provider_scope text not null check (provider_scope in ('shared', 'user')),
      provider_owner text not null,
      provider text not null,
      request_scope text not null,
      scope jsonb not null,
      checked_at timestamptz not null,
      results jsonb not null,
      stale boolean not null default false,
      primary key (provider_scope, provider_owner, provider, request_scope)
    )`,
  ],
  // 35 (phase 3): the snapshot an environment's restore step was served: a light fork's starting copy goes only once
  // the fork has restored it.
  [`alter table environments add column restored_from text`],
  // 36 (phase 3): when a failed disk snapshot was last asked about again, so failed ones are asked at most hourly,
  // in their own batch, never in the way of the ones still being taken.
  [
    `alter table snapshots add column checked_at timestamptz`,
    `create index snapshots_failed_recheck on snapshots (created_at) where failed is not null and handle is not null`,
  ],
  // 37 (phase 7): cost. Each environment's prices (`cost`, from its estimate: rates per hour and per GB-hour,
  // per pause level), and the ledger: one row per state interval with its rates, which a trigger keeps as the
  // row's state, pause level, prices or owner change, so every way an environment changes is counted. A
  // change within a second of the interval it would close replaces that interval instead (a pause writes its
  // state, then its level, one statement after the other): at most a second at the newer rate. Live prices
  // cached a day; budgets, the thresholds each has warned at this month (and at which amount); what clouds
  // billed, synced daily. An environment nothing prices says why (`unpriced`), and under which settings.
  [
    `alter table environments add column cost jsonb`,
    `alter table environments add column unpriced jsonb`,
    `create table cost_ledger (
      id bigserial primary key,
      env_id text not null,
      owner text not null,
      created_by text not null,
      provider text not null,
      template text,
      state text not null,
      level text,
      started_at timestamptz not null,
      ended_at timestamptz,
      compute_rate double precision not null,
      storage_rate double precision not null,
      disk_gb double precision not null,
      source text not null,
      currency text not null
    )`,
    `create unique index cost_ledger_open on cost_ledger (env_id) where ended_at is null`,
    `create index cost_ledger_env on cost_ledger (env_id, started_at desc)`,
    `create index cost_ledger_owner on cost_ledger (owner, started_at)`,
    `create index cost_ledger_template on cost_ledger (template, started_at) where template is not null`,
    `create index cost_ledger_ended on cost_ledger (ended_at) where ended_at is not null`,
    `create function environments_cost_interval() returns trigger language plpgsql as $$
     declare
       c jsonb := new.cost;
       lvl text;
       compute double precision;
       storage double precision;
       disk double precision;
       open_row cost_ledger%rowtype;
     begin
       if c is null or new.state = 'deleted' then
         update cost_ledger set ended_at = greatest(started_at, now()) where env_id = new.env_id and ended_at is null;
         return null;
       end if;
       storage := coalesce((c->>'storageGbHourly')::double precision, 0);
       disk := coalesce((c->>'diskGb')::double precision, 0);
       compute := coalesce((c->>'computeHourly')::double precision, 0);
       if new.state = 'paused' and new.pause is not null and new.pause ? 'archived' then
         lvl := 'archive';
         compute := 0;
         storage := coalesce((c->>'snapshotGbHourly')::double precision, 0);
         disk := coalesce((select s.size from snapshots s where s.id = new.pause->'archived'->>'snapshot'), 0) / 1e9;
       elsif new.state = 'paused' and new.pause is not null then
         lvl := coalesce(new.pause->'archive'->'under'->>'level', new.pause->>'level');
         if c->'levels' ? lvl then
           compute := coalesce((c->'levels'->lvl->>'computeHourly')::double precision, 0);
           disk := coalesce((c->'levels'->lvl->>'diskGb')::double precision, 0);
         else
           compute := case when new.pause->>'billing' = 'compute' then compute else 0 end;
           disk := case when new.pause->>'billing' = 'none' or new.pause->>'survives' = 'snapshot' then 0 else disk end;
         end if;
       elsif new.state in ('paused', 'failed') then
         compute := 0;
       end if;
       select * into open_row from cost_ledger where env_id = new.env_id and ended_at is null for update;
       if found and open_row.state = new.state and open_row.level is not distinct from lvl and open_row.compute_rate = compute
          and open_row.storage_rate = storage and open_row.disk_gb = disk and open_row.source = c->>'source'
          and open_row.currency = c->>'currency' and open_row.owner = new.owner and open_row.created_by = new.created_by then
         return null;
       end if;
       if found and open_row.started_at >= now() - interval '1 second' then
         update cost_ledger set state = new.state, level = lvl, compute_rate = compute, storage_rate = storage, disk_gb = disk,
           source = c->>'source', currency = c->>'currency', owner = new.owner, created_by = new.created_by where id = open_row.id;
         return null;
       end if;
       if found then
         update cost_ledger set ended_at = now() where id = open_row.id;
       end if;
       insert into cost_ledger (env_id, owner, created_by, provider, template, state, level, started_at, compute_rate, storage_rate, disk_gb, source, currency)
         values (new.env_id, new.owner, new.created_by, new.provider, new.template, new.state, lvl, now(), compute, storage, disk, c->>'source', c->>'currency');
       return null;
     end $$`,
    `create trigger environments_cost_insert after insert on environments for each row execute function environments_cost_interval()`,
    `create trigger environments_cost_update after update of state, pause, cost, owner, created_by on environments for each row
       when (new.state is distinct from old.state or new.pause is distinct from old.pause or new.cost is distinct from old.cost
         or new.owner is distinct from old.owner or new.created_by is distinct from old.created_by)
       execute function environments_cost_interval()`,
    `create table price_cache (
      provider_key text not null,
      spec_hash text not null,
      source text not null,
      estimate jsonb not null,
      fetched_at timestamptz not null default now(),
      primary key (provider_key, spec_hash, source)
    )`,
    `create table budgets (
      kind text not null check (kind in ('user', 'org', 'template')),
      subject text not null,
      amount double precision not null check (amount > 0),
      currency text not null,
      thresholds integer[] not null,
      hard_cap boolean not null default false,
      updated_by text not null,
      updated_at timestamptz not null default now(),
      primary key (kind, subject)
    )`,
    `create table budget_alerts (
      kind text not null,
      subject text not null,
      month text not null,
      threshold integer not null,
      amount double precision,
      at timestamptz not null default now(),
      primary key (kind, subject, month, threshold)
    )`,
    `create table billed_costs (
      provider text not null,
      env_id text not null,
      day date not null,
      amount double precision not null,
      currency text not null,
      synced_at timestamptz not null default now(),
      primary key (provider, env_id, day)
    )`,
  ],
  // 38 (phase 8, billing.md): an org's subscription, by Islet's org id, with the payment provider's own ids as opaque
  // strings; `state_at` and `payment_at` are when the provider said what is recorded, so an older event never undoes
  // a newer one; `seats_dirty_at` debounces seat changes. Webhook events are recorded once by their id. Billing
  // switches: when this deployment first saw each payment provider on, which starts the owners' notice period.
  // Only cloud mode reads or writes them.
  [
    `create table subscriptions (
      org_id text primary key,
      payment_provider text not null,
      customer_ref text,
      subscription_ref text unique,
      status text not null check (status in ('active', 'trialing', 'past_due', 'paused', 'canceled')),
      plan text not null default 'team',
      seats integer not null,
      interval text not null check (interval in ('month', 'year')),
      current_period_end timestamptz,
      cancel_at_period_end boolean not null default false,
      grace_until timestamptz,
      state_at timestamptz not null,
      payment_at timestamptz,
      seats_dirty_at timestamptz,
      updated_at timestamptz not null default now()
    )`,
    `create index subscriptions_seats_dirty on subscriptions (seats_dirty_at) where seats_dirty_at is not null`,
    `create table billing_webhook_events (
      payment_provider text not null,
      event_id text not null,
      type text not null,
      occurred_at timestamptz,
      received_at timestamptz not null default now(),
      processed_at timestamptz,
      error text,
      subscription_ref text,
      pending boolean not null default false,
      primary key (payment_provider, event_id)
    )`,
    `create index billing_webhook_events_pending on billing_webhook_events (occurred_at) where pending`,
    // The checkouts Islet opened, by the provider's transaction id: the only way a subscription is bound to an org
    // (a checkout's custom data is the buyer's to set). Closed once paid, or canceled at the provider.
    // `opened_by`: the admin it was opened for, the only one it is handed to again; it is closed if they lose the role.
    `create table billing_checkouts (
      payment_provider text not null,
      transaction_ref text not null,
      org_id text not null,
      opened_by text not null,
      interval text not null check (interval in ('month', 'year')),
      url text not null,
      created_at timestamptz not null,
      closed_at timestamptz,
      subscription_ref text,
      primary key (payment_provider, transaction_ref)
    )`,
    `create index billing_checkouts_open on billing_checkouts (org_id) where closed_at is null`,
    // An org whose checkouts are being opened or closed at the provider: held across the provider's call instead of
    // a row lock, released by its holder's token; one older than a minute was left by a broker that stopped, and is taken over.
    `create table billing_checkout_locks (org_id text primary key, at timestamptz not null, holder text not null)`,
    // What a provider said that Islet's records refuse (a subscription no checkout of Islet's made, a second one for
    // an org, one for a deleted org, one at a price that is not Team's): kept once per subscription and kind for an
    // operator, who sees the kind in the logs and binds or resolves it (islet admin billing). `refund`: a deleted org's
    // purchase, what was asked of the provider and its answers so far; `refund_open`: some of it still awaits them;
    // `refund_refused`: the payments whose refund the provider refused (JSON), never asked again.
    `create table billing_conflicts (
      id bigserial primary key,
      payment_provider text not null,
      kind text not null,
      org_id text,
      subscription_ref text not null,
      detail text not null,
      at timestamptz not null default now(),
      refund text,
      refund_open boolean not null default false,
      refund_refused text,
      resolved_at timestamptz,
      resolved_by text
    )`,
    `create unique index billing_conflicts_once on billing_conflicts (payment_provider, kind, subscription_ref)`,
    // Orgs whose Team has lapsed or ended, once billing-sync has cut what others than each environment's maker opened
    // (broker.cutTeamAccess); gone again once the org has Team, so a later lapse cuts again.
    `create table billing_team_lapses (org_id text primary key, at timestamptz not null)`,
    // When this deployment saw each provider on (since it was last off), when it was switched off, and the latest
    // day Team was announced to need a subscription, which a later start or a config edit never brings earlier.
    `create table billing_switches (
      payment_provider text primary key,
      first_seen_at timestamptz not null default now(),
      off_at timestamptz,
      announced_required_from timestamptz
    )`,
  ],
  // 39 (phase 4b): environment networks. A network is named per owner (a person, or org:<slug>); members are envIds, so a
  // move keeps them; published ports are each environment's own; a member's control runtime registers its Noise key
  // and where its peers' names are; each environment numbers its peers' loopback addresses; the dialing side reports
  // each pair's path. And the workload identity issuer's keys (current and the ones still verifying).
  [
    `create table networks (
      id text primary key,
      name text not null,
      owner text not null,
      created_by text not null,
      created_at timestamptz not null default now()
    )`,
    `create unique index networks_owner_name on networks (owner, name)`,
    `create table network_members (
      network_id text not null references networks (id) on delete cascade,
      env_id text not null,
      added_by text not null,
      added_at timestamptz not null default now(),
      primary key (network_id, env_id)
    )`,
    `create index network_members_env on network_members (env_id)`,
    `create table network_ports (env_id text not null, port integer not null, created_by text not null, created_at timestamptz not null default now(), primary key (env_id, port))`,
    `create table network_keys (env_id text primary key, key text not null, names text not null, joined_at timestamptz not null)`,
    `create table network_addresses (
      env_id text not null,
      peer_env_id text not null,
      network_id text not null references networks (id) on delete cascade,
      idx integer not null,
      primary key (env_id, peer_env_id, network_id),
      unique (env_id, idx)
    )`,
    `create table network_paths (from_env text not null, to_env text not null, path text not null, latency_ms double precision, reason text, at timestamptz not null, primary key (from_env, to_env))`,
    `create table identity_keys (kid text primary key, private_jwk text not null, created_at timestamptz not null default now(), retired_at timestamptz)`,
  ],
  // 40 (phase 4b, review round 1): a move in progress (or a moved environment's source still to delete), written before
  // the row changes, so a broker that dies mid-move leaves what the next one needs to roll it back or forward.
  [
    `alter table environments add column move jsonb`,
    `create index environments_moving on environments (env_id) where move is not null`,
  ],
  // 41 (phase 4b, review round 1): a port is published to one network, not to every network its environment is in. What
  // was published before goes to every network the environment is in now (what its peers could reach until then).
  [
    `create table network_ports_by_network (
      network_id text not null references networks (id) on delete cascade,
      env_id text not null,
      port integer not null,
      created_by text not null,
      created_at timestamptz not null default now(),
      primary key (network_id, env_id, port)
    )`,
    `insert into network_ports_by_network (network_id, env_id, port, created_by, created_at)
       select m.network_id, p.env_id, p.port, p.created_by, p.created_at from network_ports p join network_members m on m.env_id = p.env_id`,
    `drop table network_ports`,
    `alter table network_ports_by_network rename to network_ports`,
    `create index network_ports_env on network_ports (env_id)`,
  ],
  // 42 (phase 6a): provider kinds are data (provider-kinds.ts), so the kinds and credential methods are whatever the
  // broker offers, checked as a provider is saved; buckets people and orgs add for their snapshots; and the hosted
  // store's use per owner, summed from the snapshots in it. A store is referenced by an id never reused (`bucket:<id>`):
  // a new bucket of an old one's name inherits none of its snapshots. One bucket per owner; a provider's bucket gets a
  // row (`provider` set) for each set of settings snapshots went to, so changing them strands none. A snapshot whose
  // store could not be reached as it was to be deleted is kept, and says why (`unreachable`).
  [
    `alter table providers drop constraint if exists providers_kind_check, drop constraint if exists providers_auth_method_check`,
    `create table snapshot_stores (
      id text primary key,
      owner text not null,
      name text not null,
      provider text,
      kind text not null check (kind in ('s3')),
      settings jsonb not null,
      credentials text not null,
      created_by text not null,
      created_at timestamptz not null default now()
    )`,
    `create unique index snapshot_stores_one_per_owner on snapshot_stores (owner) where provider is null`,
    `create index snapshot_stores_provider on snapshot_stores (owner, provider) where provider is not null`,
    `create index snapshots_owner_store on snapshots (owner, store)`,
    `alter table snapshots add column unreachable text`,
  ],
  // 43 (phase 5): webhooks, per user or org, with their signing secret encrypted (and the one it replaced, which
  // signs too until previous_until), how many events in a row failed; and each event sent to each, with its
  // retries and outcome (the delivery log its managers read), held_until while a broker is sending it.
  [
    `create table webhooks (
      id text primary key,
      owner text not null,
      url text not null,
      events jsonb not null,
      description text,
      enabled boolean not null default true,
      secret text not null,
      created_by text not null,
      created_at timestamptz not null default now(),
      paused_reason text,
      paused_at timestamptz,
      previous_secret text,
      previous_until timestamptz,
      failed_in_a_row integer not null default 0
    )`,
    `create index webhooks_owner on webhooks (owner)`,
    `create unique index webhooks_owner_url on webhooks (owner, url)`,
    `create table webhook_deliveries (
      id text primary key,
      seq bigserial,
      webhook_id text not null references webhooks (id) on delete cascade,
      event_id text not null,
      type text not null,
      payload text not null,
      state text not null default 'pending' check (state in ('pending', 'delivered', 'failed')),
      attempts integer not null default 0,
      created_at timestamptz not null default now(),
      next_at timestamptz,
      held_until timestamptz,
      last_at timestamptz,
      status_code integer,
      error text,
      duration_ms integer
    )`,
    `create index webhook_deliveries_due on webhook_deliveries (next_at) where state = 'pending'`,
    `create index webhook_deliveries_webhook on webhook_deliveries (webhook_id, created_at desc, seq desc)`,
  ],
  // 44 (phase 6c): the currency a person or an org has amounts shown in. Amounts stay stored in US dollars; this is
  // for display only. Null: the org's, then US dollars.
  [
    `alter table users add column display_currency text check (display_currency ~ '^[A-Z]{3}$')`,
    `alter table orgs add column display_currency text check (display_currency ~ '^[A-Z]{3}$')`,
  ],
  // 45: the product is Islet now, and a spec's own settings moved from customizations.hangar to customizations.islet.
  // Stored specs, personal overrides and template sources move with them, so nothing reads the old key afterwards.
  [
    `update environments set spec = jsonb_set(spec #- '{customizations,hangar}', '{customizations,islet}', spec->'customizations'->'hangar')
       where jsonb_typeof(spec->'customizations') = 'object' and spec->'customizations' ? 'hangar'`,
    `update overrides set spec = jsonb_set(spec #- '{customizations,hangar}', '{customizations,islet}', spec->'customizations'->'hangar')
       where jsonb_typeof(spec->'customizations') = 'object' and spec->'customizations' ? 'hangar'`,
    `update templates set source = regexp_replace(source, '"hangar"(\\s*:)', '"islet"\\1', 'g') where source ~ '"hangar"\\s*:'`,
  ],
  // 46: agents (docs/agent.md). An agent holds its owner's provider credentials and connects out: enrollment tokens
  // (one use, minutes long), agents and their credentials (hashes), and the queue of provider calls they run. A
  // call's request and result are encrypted like every other secret at rest; `dedupe` lets a repeat of the same
  // operation (from any broker) attach to the call already made instead of making a second; `env_id` is the
  // environment it acts on (a later, different operation on it voids answers nobody took); `settled_at` marks a
  // create's answer checked against the environments the control plane knows (orphans are deleted).
  [
    `create table agent_enrollments (
      token_hash text primary key,
      owner text not null,
      created_by text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      used_at timestamptz,
      agent_id text
    )`,
    `create table agents (
      id text primary key,
      owner text not null,
      name text not null,
      credential_hash text not null unique,
      created_by text not null,
      created_at timestamptz not null default now(),
      last_seen_at timestamptz,
      version text,
      gateway_id text,
      providers jsonb not null default '[]',
      revoked_at timestamptz,
      snapshots jsonb
    )`,
    `create index agents_owner on agents (owner)`,
    `create table agent_calls (
      id text primary key,
      agent_id text not null,
      owner text not null,
      provider text not null,
      verb text not null,
      dedupe text,
      background boolean not null default false,
      request text not null,
      state text not null check (state in ('queued', 'leased', 'done', 'expired')),
      lease_until timestamptz,
      attempts integer not null default 0,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      result text,
      error jsonb,
      finished_at timestamptz,
      consumed_at timestamptz,
      env_id text,
      settled_at timestamptz
    )`,
    // The empty poll: one indexed lookup of an agent's waiting calls.
    `create index agent_calls_waiting on agent_calls (agent_id, created_at) where state = 'queued'`,
    `create index agent_calls_leased on agent_calls (lease_until) where state = 'leased'`,
    `create index agent_calls_finished on agent_calls (finished_at) where state in ('done', 'expired')`,
    `create unique index agent_calls_dedupe on agent_calls (agent_id, dedupe) where dedupe is not null and consumed_at is null and state <> 'expired'`,
    `create index agent_calls_env on agent_calls (agent_id, env_id) where env_id is not null and consumed_at is null and state = 'done'`,
    `create index agent_calls_unsettled on agent_calls (finished_at) where verb = 'create' and state = 'done' and settled_at is null`,
    // An agent's snapshot store (agents.snapshots: its URL, name, kind and location) keeps archives the control
    // plane never reads; it records their digest with their size.
    `alter table snapshots add column digest text`,
  ],
  [
    // Operations a request answered as pending (pending.ts): the agent-calls job finishes each from its call's
    // answer once the agent gives it, if the caller has not come back for it first. Principal and request sealed.
    `create table pending_ops (
      id text primary key,
      call_id text,
      operation text not null,
      env_id text,
      principal text not null,
      request text not null,
      created_at timestamptz not null,
      attempts integer not null default 0,
      next_at timestamptz not null
    )`,
    `create index pending_ops_call on pending_ops (call_id)`,
  ],
  // The idle marker's back-off (hosted/idle.ts): an environment still due after a tick ran (its agent offline, its
  // provider not answering) is predicted due again only at wake_retry_at, doubling each time, so Postgres can sleep.
  [`alter table environments add column wake_retry_at timestamptz, add column wake_retries integer not null default 0`],
  // When the idle marker's recompute first saw the environment due (or its back-off end): it backs off only once
  // the jobs that act on environments have run since, so another job's tick never counts as their try.
  [`alter table environments add column due_since timestamptz`],
];

const LOCK = 0x49534c54; // "ISLT"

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

/** Refuses a database whose schema is older than this code's, without changing it (`Store.open` with `migrate: false`). */
export async function requireSchema(db: Db): Promise<void> {
  const wanted = MIGRATIONS.length;
  let have = 0;
  try {
    const { rows } = await db.query<{ version: number | null }>("select max(version)::int as version from schema_migrations");
    have = Number(rows[0]?.version ?? 0);
  } catch (error) {
    if ((error as { code?: string }).code !== "42P01") throw error;
  }
  if (have < wanted) throw new Error(`the database's schema is at version ${have} and this Islet needs ${wanted}: run the migrations first (bun run db:migrate:deploy, with DATABASE_URL_UNPOOLED set)`);
}
