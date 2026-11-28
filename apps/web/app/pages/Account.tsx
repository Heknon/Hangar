import { useId, useMemo, useState, type FormEvent } from "react";
import type { ApiToken } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { lineOfPath, parseSource, pathFromDotted } from "../lib/devcontainer.ts";
import { loadSession } from "../lib/session.ts";
import { JsonEditor } from "../components/JsonEditor.tsx";
import { ConnectedAccounts } from "./ConnectedAccounts.tsx";
import { Button, Callout, CodeBlock, Dialog, Empty, ErrorState, Field, Loading, PageHeader, Select, SecretValue, TextInput, useConfirm, useToast } from "../components/ui.tsx";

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

function CreateTokenDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: ApiToken) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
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
      const { token, ...view } = await api.tokens.create(name.trim(), days ? Number(days) : undefined);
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
            <Button variant="primary" busy={busy} disabled={!name.trim()} onClick={() => submit()}>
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
          <Field label="Expires" htmlFor={`${id}-d`}>
            <Select id={`${id}-d`} value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">in 7 days</option>
              <option value="30">in 30 days</option>
              <option value="90">in 90 days</option>
              <option value="365">in a year</option>
              <option value="">never</option>
            </Select>
          </Field>
          {error && error.path !== "name" && <p className="field-error">{error.message}</p>}
        </form>
      )}
    </Dialog>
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
