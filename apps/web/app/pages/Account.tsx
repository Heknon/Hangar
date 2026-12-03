import { useId, useMemo, useState, type FormEvent } from "react";
import type { ApiToken, Invite, RetentionView, TokenScope } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { lineOfPath, parseSource, pathFromDotted } from "../lib/devcontainer.ts";
import { loadSession } from "../lib/session.ts";
import { JsonEditor } from "../components/JsonEditor.tsx";
import { ConnectedAccounts } from "./ConnectedAccounts.tsx";
import { Badge, Button, Callout, Checkbox, CodeBlock, Dialog, Empty, ErrorState, Field, Loading, PageHeader, Select, SecretValue, TextInput, useConfirm, useToast } from "../components/ui.tsx";

export function AccountPage() {
  const me = useResource(() => api.me(), []);
  const user = me.data ?? loadSession()?.user;
  return (
    <div className="page">
      <PageHeader title="Account" description="Who you are on this Hangar, the forge accounts environments act as, API tokens for the CLI and harnesses, your credentials and personal overrides." />
      {user && (
        <dl className="profile" aria-label="Profile">
          <dt>Name</dt>
          <dd>{user.name ?? user.id}</dd>
          <dt>Username</dt>
          <dd className="mono">{user.id}</dd>
          {user.email && (
            <>
              <dt>Email</dt>
              <dd>{user.email}</dd>
            </>
          )}
          <dt>Signed in</dt>
          <dd>
            via {user.via}
            {user.admin && <span className="muted"> · operator admin</span>}
          </dd>
        </dl>
      )}
      <ConnectedAccounts />
      <Tokens />
      {user?.via === "session" && <Password />}
      <Retention />
      {user?.admin && <Invites />}
      <Credentials />
      <Overrides />
    </div>
  );
}

function Tokens() {
  const list = useResource(() => api.tokens.list(), []);
  const [creating, setCreating] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const now = useNow(60_000);
  const revoke = async (t: ApiToken) => {
    if (!(await confirm(`Revoke ${t.name}?`, <p>Anything using this token (a CLI login, a harness) stops working immediately.</p>, "Revoke"))) return;
    try {
      await api.tokens.revoke(t.id);
      list.set((all = []) => all.filter((x) => x.id !== t.id));
      toast.ok(`Revoked ${t.name}`);
    } catch (error) {
      toast.error(error);
    }
  };
  return (
    <section className="settings-section stack-sm" aria-labelledby="tokens-title">
      <header className="card-head">
        <div>
          <h2 id="tokens-title" className="section-title">
            API tokens
          </h2>
          <p className="muted small">
            For the <code>hangar</code> CLI, T3 Code and CI. A token acts as you; revoke it when a device is lost.
          </p>
        </div>
        <Button icon="plus" onClick={() => setCreating(true)}>
          New token
        </Button>
      </header>
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="No API tokens">
          <p>
            Create one, then sign in from a terminal with <code>hangar login {location.origin} --token …</code>
          </p>
        </Empty>
      ) : (
        <div className="table-wrap flush">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Can</th>
                <th scope="col" className="hide-sm">
                  Created
                </th>
                <th scope="col">Last used</th>
                <th scope="col" className="hide-sm">
                  Expires
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((t) => {
                const soon = t.expiresAt && Date.parse(t.expiresAt) - now < 14 * 86400e3;
                return (
                  <tr key={t.id}>
                    <td>
                      <span className="cell-main">{t.name}</span>
                    </td>
                    <td>
                      <span className="token-scopes">
                        {(t.scopes ?? ["admin"]).map((s) => (
                          <Badge key={s} tone={s === "admin" ? "warn" : "neutral"}>
                            {SCOPE_LABEL[s] ?? s}
                          </Badge>
                        ))}
                      </span>
                      {limitText(t) && <span className="muted small block">{limitText(t)}</span>}
                    </td>
                    <td className="hide-sm" title={absoluteTime(t.createdAt)}>
                      {relativeTime(t.createdAt, now)}
                    </td>
                    <td title={absoluteTime(t.lastUsedAt)}>{t.lastUsedAt ? relativeTime(t.lastUsedAt, now) : <span className="muted">never</span>}</td>
                    <td className="hide-sm" title={absoluteTime(t.expiresAt)}>
                      {t.expiresAt ? <span className={soon ? "text-warn" : undefined}>{relativeTime(t.expiresAt, now)}</span> : <span className="muted">never</span>}
                    </td>
                    <td className="row-actions">
                      <Button size="sm" variant="ghost" onClick={() => revoke(t)}>
                        Revoke
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <CreateTokenDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(t) => list.set((all = []) => [...all, t])}
      />
      {confirmDialog}
    </section>
  );
}

/** What each scope lets a token do, in the words the dialog and the table use. */
const SCOPES: { scope: TokenScope; label: string; hint: string }[] = [
  { scope: "envs:read", label: "See environments", hint: "list, status and events" },
  { scope: "envs:create", label: "Create", hint: "new environments" },
  { scope: "envs:run", label: "Run and connect", hint: "shell, run, ssh, ports, runtimes" },
  { scope: "envs:pause", label: "Pause and resume", hint: "" },
  { scope: "envs:delete", label: "Delete", hint: "" },
  { scope: "snapshots:write", label: "Snapshots", hint: "take and delete" },
  { scope: "zones:request", label: "Request zones", hint: "" },
  { scope: "webhooks:manage", label: "Webhooks", hint: "" },
];
const SCOPE_LABEL: Partial<Record<TokenScope, string>> = { ...Object.fromEntries(SCOPES.map((s) => [s.scope, s.label])), admin: "Everything" };
const limitText = (t: ApiToken) => [t.limits?.template && `template ${t.limits.template}`, t.limits?.provider && `provider ${t.limits.provider}`, t.limits?.name && `names ${t.limits.name}`].filter(Boolean).join(" · ");

function CreateTokenDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: ApiToken) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
  // Everything (a CLI login), or only what is ticked (CI, a harness).
  const [everything, setEverything] = useState(true);
  const [scopes, setScopes] = useState<TokenScope[]>(["envs:read", "envs:create", "envs:run", "envs:delete"]);
  const [template, setTemplate] = useState("");
  const [prefix, setPrefix] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [secret, setSecret] = useState<string>();
  const close = () => {
    setSecret(undefined);
    setName("");
    setError(undefined);
    onClose();
  };
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const limits = everything ? {} : { ...(template.trim() ? { template: template.trim() } : {}), ...(prefix.trim() ? { name: `${prefix.trim().replace(/\*$/, "")}*` } : {}) };
      const { token, ...view } = await api.tokens.create(name.trim(), { expiresInDays: days ? Number(days) : undefined, scopes: everything ? ["admin"] : scopes, limits });
      setSecret(token);
      onCreated(view);
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const command = secret ? `hangar login ${location.origin} --token ${secret}` : "";
  return (
    <Dialog
      open={open}
      onClose={close}
      title={secret ? "Copy your token now" : "New API token"}
      description={secret ? "It's shown only once. Hangar stores only a hash." : undefined}
      size="md"
      footer={
        secret ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" busy={busy} disabled={!name.trim() || (!everything && !scopes.length)} onClick={() => submit()}>
              Create token
            </Button>
          </>
        )
      }
    >
      {secret ? (
        <div className="stack-sm">
          <SecretValue value={secret} label="API token" />
          <p className="small">Sign in the CLI with it:</p>
          <CodeBlock code={command} label="Copy command" wrap />
          <Callout tone="warn">Anyone with this token can create and connect to environments as you.</Callout>
        </div>
      ) : (
        <form onSubmit={submit} className="stack-sm">
          <Field label="Name" htmlFor={`${id}-n`} error={error?.path === "name" ? error.message : undefined} hint="Where it's used, so you know what to revoke">
            <TextInput id={`${id}-n`} value={name} onChange={(e) => setName(e.target.value)} placeholder="laptop CLI" maxLength={80} autoFocus />
          </Field>
          <Field label="Expires" htmlFor={`${id}-d`} hint="Policy sets the longest a token may live.">
            <Select id={`${id}-d`} value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">in 7 days</option>
              <option value="30">in 30 days</option>
              <option value="90">in 90 days</option>
              <option value="">the longest allowed</option>
            </Select>
          </Field>
          <fieldset className="fieldset stack-xs">
            <legend className="field-label">What it can do</legend>
            <Checkbox label="Everything you can" hint="For your own CLI or editor. Untick to limit it, for CI or a harness." checked={everything} onChange={setEverything} />
            {!everything && (
              <div className="scope-grid">
                {SCOPES.map((s) => (
                  <Checkbox
                    key={s.scope}
                    label={s.label}
                    {...(s.hint ? { hint: s.hint } : {})}
                    checked={scopes.includes(s.scope)}
                    onChange={(on) => setScopes((all) => (on ? [...all, s.scope] : all.filter((x) => x !== s.scope)))}
                  />
                ))}
              </div>
            )}
          </fieldset>
          {!everything && (
            <div className="grid-2">
              <Field label="Only from template" htmlFor={`${id}-t`} hint="Optional" error={error?.path === "limits.template" ? error.message : undefined}>
                <TextInput id={`${id}-t`} value={template} onChange={(e) => setTemplate(e.target.value)} placeholder="ci" />
              </Field>
              <Field label="Only names starting" htmlFor={`${id}-p`} hint="Optional, like ci-" error={error?.path === "limits.name" ? error.message : undefined}>
                <TextInput id={`${id}-p`} className="mono" value={prefix} onChange={(e) => setPrefix(e.target.value.toLowerCase())} placeholder="ci-" />
              </Field>
            </div>
          )}
          {error && error.path !== "name" && <p className="field-error">{error.message}</p>}
        </form>
      )}
    </Dialog>
  );
}

/** A local account's password (accounts an invite set up); directory and identity-provider accounts change theirs there. */
function Password() {
  const id = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [revokeTokens, setRevokeTokens] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const toast = useToast();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.changePassword(current, next, revokeTokens);
      setCurrent("");
      setNext("");
      toast.ok(revokeTokens ? "Password changed. Your other sessions were signed out and your API tokens revoked." : "Password changed. Your other sessions were signed out.");
      setRevokeTokens(false);
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="settings-section stack-sm" aria-labelledby="password-title">
      <header className="card-head">
        <div>
          <h2 id="password-title" className="section-title">
            Password
          </h2>
          <p className="muted small">For a Hangar account. A directory or company sign-in changes its password there; this form says so.</p>
        </div>
      </header>
      <form onSubmit={submit} className="stack-sm narrow">
        <Field label="Current password" htmlFor={`${id}-c`} error={error?.code === "unauthorized" ? "That is not your current password." : undefined}>
          <TextInput id={`${id}-c`} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} invalid={error?.code === "unauthorized"} />
        </Field>
        <Field label="New password" htmlFor={`${id}-n`} hint="At least 12 characters." error={error && error.code !== "unauthorized" ? error.message : undefined}>
          <TextInput id={`${id}-n`} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} invalid={!!error && error.code !== "unauthorized"} />
        </Field>
        <Checkbox label="Also revoke my API tokens" hint="If the old password may have leaked, a token made with it may have too. Scripts and CI using them stop working." checked={revokeTokens} onChange={setRevokeTokens} />
        <div>
          <Button type="submit" busy={busy} disabled={!current || next.length < 12}>
            Change password
          </Button>
        </div>
      </form>
    </section>
  );
}

/** How long what you delete is kept, within policy's bounds; an org chooses its own on its page. */
function Retention() {
  const view = useResource(() => api.retention.get(), []);
  return (
    <section className="settings-section stack-sm" aria-labelledby="retention-title">
      <header className="card-head">
        <div>
          <h2 id="retention-title" className="section-title">
            Retention
          </h2>
          <p className="muted small">How long Hangar keeps what you delete. Your orgs choose their own on their pages.</p>
        </div>
      </header>
      {view.error !== undefined && !view.data ? <ErrorState error={view.error} onRetry={view.reload} /> : !view.data ? <Loading /> : <RetentionForm view={view.data} save={(s) => api.retention.put(s)} onSaved={(v) => view.set(() => v)} />}
    </section>
  );
}

const RETENTION_FIELDS = [
  { key: "deletedDays", label: "Deleted environments", hint: "and their snapshots, for resume" },
  { key: "auditDays", label: "Audit log", hint: "who did what" },
  { key: "costLedgerDays", label: "Cost ledger", hint: "kept for when costs are counted" },
] as const;

export function RetentionForm({ view, save, onSaved, readOnly }: { view: RetentionView; save: (settings: RetentionView["settings"]) => Promise<RetentionView>; onSaved: (view: RetentionView) => void; readOnly?: boolean }) {
  const id = useId();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(RETENTION_FIELDS.map((f) => [f.key, view.settings[f.key] ? String(view.settings[f.key]) : ""])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const toast = useToast();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const settings = Object.fromEntries(RETENTION_FIELDS.filter((f) => values[f.key]).map((f) => [f.key, Number(values[f.key])]));
      onSaved(await save(settings));
      toast.ok("Retention saved");
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack-sm">
      <div className="retention-grid">
        {RETENTION_FIELDS.map((f) => {
          const bounds = view.bounds[f.key];
          const range = bounds.min !== undefined || bounds.max !== undefined ? ` Policy allows ${bounds.min ?? 1} to ${bounds.max ?? 3650}.` : "";
          return (
            <Field key={f.key} label={f.label} htmlFor={`${id}-${f.key}`} hint={`Days, ${f.hint}. Now ${view.effective[f.key]}${values[f.key] ? "" : " (the default)"}.${range}`}>
              <TextInput
                id={`${id}-${f.key}`}
                inputMode="numeric"
                value={values[f.key] ?? ""}
                placeholder={String(bounds.default)}
                disabled={readOnly}
                onChange={(e) => setValues((all) => ({ ...all, [f.key]: e.target.value.replace(/\D/g, "") }))}
              />
            </Field>
          );
        })}
      </div>
      {error && (
        <Callout tone="bad" title="Not saved">
          {error.message}
        </Callout>
      )}
      {!readOnly && (
        <div>
          <Button type="submit" busy={busy}>
            Save retention
          </Button>
        </div>
      )}
    </form>
  );
}

/** Operator admins: a one-time link that sets up a Hangar account (or resets its password). */
function Invites() {
  const id = useId();
  const [user, setUser] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [link, setLink] = useState<Invite>();
  const create = async (reset: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      setLink(await api.invite({ user: user.trim(), ...(name.trim() ? { name: name.trim() } : {}), ...(email.trim() ? { email: email.trim() } : {}), ...(reset ? { reset } : {}) }));
      setUser("");
      setName("");
      setEmail("");
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void create(false);
  };
  return (
    <section className="settings-section stack-sm" aria-labelledby="invites-title">
      <header className="card-head">
        <div>
          <h2 id="invites-title" className="section-title">
            Invite someone
          </h2>
          <p className="muted small">A one-time link to set a password for a Hangar account. Send it privately; it works once.</p>
        </div>
      </header>
      <form onSubmit={submit} className="stack-sm">
        <div className="grid-3">
          <Field label="Username" htmlFor={`${id}-u`} error={error?.path === "user" ? error.message : undefined}>
            <TextInput id={`${id}-u`} className="mono" autoCapitalize="off" value={user} onChange={(e) => setUser(e.target.value.toLowerCase())} placeholder="ada" />
          </Field>
          <Field label="Name" htmlFor={`${id}-n`} hint="Optional">
            <TextInput id={`${id}-n`} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Email" htmlFor={`${id}-e`} hint="Optional" error={error?.path === "email" ? error.message : undefined}>
            <TextInput id={`${id}-e`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
        </div>
        {error && !error.path && <p className="field-error">{error.message}</p>}
        {error?.path === "reset" && <InviteResetChoice message={error.message} busy={busy} onReset={() => void create(true)} />}
        <div>
          <Button type="submit" busy={busy} disabled={!user.trim()}>
            Create invite link
          </Button>
        </div>
      </form>
      {link && <InviteLink link={link} />}
    </section>
  );
}

/** An invite for an account that signs in elsewhere: why it was refused, and the reset the admin may ask for instead. */
export function InviteResetChoice({ message, busy, onReset }: { message: string; busy?: boolean; onReset: () => void }) {
  return (
    <Callout tone="warn" title="That account already exists">
      <p className="small">{message}</p>
      <Button variant="secondary" busy={busy} onClick={onReset}>
        Create a password reset link instead
      </Button>
    </Callout>
  );
}

/** A new invite link: for a new account, or a reset of an existing one's password. */
export function InviteLink({ link }: { link: Invite }) {
  return (
    <Callout tone="ok" title={link.reset ? `Password reset for ${link.user}` : `Invite for ${link.user}`}>
      <SecretValue value={link.url} label={link.reset ? "Reset link" : "Invite link"} />
      {link.reset && <p className="small">This resets the password of the existing account {link.user}: whoever opens it sets a new one and signs in as {link.user}.</p>}
      <p className="small">Works once, until {absoluteTime(link.expiresAt)}.</p>
    </Callout>
  );
}

function Credentials() {
  const list = useResource(() => api.credentials.list(), []);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const remove = async (name: string) => {
    if (!(await confirm(`Delete credential ${name}?`, <p>Environments created after this can't use secrets backed by <code>user:{name}</code>. Running environments keep the value they started with.</p>))) return;
    try {
      await api.credentials.remove(name);
      list.set((all = []) => all.filter((n) => n !== name));
      toast.ok(`Deleted ${name}`);
    } catch (error) {
      toast.error(error);
    }
  };
  return (
    <section className="settings-section stack-sm" aria-labelledby="creds-title">
      <header className="card-head">
        <div>
          <h2 id="creds-title" className="section-title">
            Credentials
          </h2>
          <p className="muted small">
            Your own values for secrets your operator backs with <code>user:&lt;name&gt;</code>. A credential named after a repo&apos;s host still clones it when no account above is connected there. Write-only: values are never shown again.
          </p>
        </div>
        <Button icon="plus" onClick={() => setEditing("")}>
          Add credential
        </Button>
      </header>
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <p className="muted small">None stored. Add one when a template declares a secret your operator backs with <code>user:&lt;name&gt;</code>.</p>
      ) : (
        <ul className="cred-list">
          {list.data.map((name) => (
            <li key={name}>
              <span className="mono">{name}</span>
              <span className="muted small">set, write-only</span>
              <div className="actions">
                <Button size="sm" variant="ghost" onClick={() => setEditing(name)}>
                  Replace
                </Button>
                <Button size="sm" variant="ghost" icon="trash" aria-label={`Delete ${name}`} onClick={() => remove(name)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <CredentialDialog
        name={editing}
        onClose={() => setEditing(null)}
        onSaved={(name) => {
          list.set((all = []) => (all.includes(name) ? all : [...all, name].sort()));
          toast.ok(`Saved ${name}`);
          setEditing(null);
        }}
      />
      {confirmDialog}
    </section>
  );
}

function CredentialDialog({ name, onClose, onSaved }: { name: string | null; onClose: () => void; onSaved: (name: string) => void }) {
  const id = useId();
  const [draftName, setDraftName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [forName, setForName] = useState<string | null>(null);
  if (name !== forName) {
    setForName(name);
    setDraftName(name ?? "");
    setValue("");
    setError(undefined);
  }
  const existing = !!name;
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    try {
      await api.credentials.put(draftName.trim(), value);
      onSaved(draftName.trim());
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={name !== null}
      onClose={onClose}
      title={existing ? `Replace ${name}` : "Add a credential"}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!draftName.trim() || !value} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Name" htmlFor={`${id}-n`} error={error?.path === "name" ? error.message : undefined} hint="The <name> in your operator's user:<name> secret, e.g. gitlab">
          <TextInput id={`${id}-n`} className="mono" value={draftName} onChange={(e) => setDraftName(e.target.value)} disabled={existing} placeholder="gitlab" spellCheck={false} autoFocus={!existing} />
        </Field>
        <Field label="Value" htmlFor={`${id}-v`} error={error && error.path !== "name" ? error.message : undefined}>
          <TextInput id={`${id}-v`} type="password" className="mono" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} autoFocus={existing} />
        </Field>
      </form>
    </Dialog>
  );
}

const OVERRIDES_HINT = `{
  // Personal layer, applied over every template you use.
  // Allowed: remoteEnv, customizations.hangar.mcp, .skills and .instructions (markdown every agent reads, after the template's).
}
`;

function Overrides() {
  const remote = useResource(() => api.overrides.get(), []);
  const toast = useToast();
  const [text, setText] = useState<string>();
  const [error, setError] = useState<{ message: string; path?: string }>();
  const [busy, setBusy] = useState(false);
  const initial = useMemo(() => (remote.data ? (Object.keys(remote.data).length ? JSON.stringify(remote.data, null, 2) + "\n" : OVERRIDES_HINT) : undefined), [remote.data]);
  const value = text ?? initial ?? "";
  const parsed = parseSource(value);
  const dirty = text !== undefined && text !== initial;
  const errorLine = parsed.syntaxError?.line ?? (error?.path ? lineOfPath(value, pathFromDotted(error.path)) : undefined);

  const save = async () => {
    if (!parsed.value) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved = Object.keys(parsed.value).length ? await api.overrides.put(parsed.value) : (await api.overrides.remove(), {});
      remote.set(saved);
      setText(undefined);
      toast.ok("Overrides saved");
    } catch (cause) {
      if (isApiError(cause)) setError({ message: cause.message, ...(cause.path ? { path: cause.path } : {}) });
      else toast.error(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section stack-sm" aria-labelledby="overrides-title">
      <header className="card-head">
        <div>
          <h2 id="overrides-title" className="section-title">
            Personal overrides
          </h2>
          <p className="muted small">A devcontainer.json layer merged over every template you use: extra MCP servers, skills, remote env vars and your own agent instructions (<code>customizations.hangar.instructions</code>). Saved as JSON; comments aren't kept.</p>
        </div>
      </header>
      {remote.error !== undefined && !remote.data ? (
        <ErrorState error={remote.error} onRetry={remote.reload} />
      ) : !remote.data ? (
        <Loading />
      ) : (
        <>
          <JsonEditor value={value} onChange={setText} label="Personal overrides" minLines={8} errorLine={errorLine} errorMessage={parsed.syntaxError?.message ?? error?.message} />
          {parsed.syntaxError && <p className="field-error">Line {parsed.syntaxError.line}: {parsed.syntaxError.message}</p>}
          {error && (
            <Callout tone="bad" title="Not saved">
              {error.message}
            </Callout>
          )}
          <div className="form-actions">
            {dirty && (
              <Button variant="ghost" onClick={() => (setText(undefined), setError(undefined))}>
                Discard changes
              </Button>
            )}
            <Button variant="primary" busy={busy} disabled={!dirty || !parsed.value} onClick={save}>
              Save overrides
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
