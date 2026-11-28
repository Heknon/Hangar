import { useEffect, useId, useState, type FormEvent } from "react";
import type { ArtifactoryView, ForgeView } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { setQuery, useLocation } from "../lib/router.tsx";
import { Badge, Button, Callout, Dialog, ErrorState, Field, Loading, TextInput, useConfirm, useToast } from "../components/ui.tsx";

export type OAuthOutcome = { host?: string; ok: true } | { host?: string; ok: false; error: string };

/** What `/v1/oauth/callback` sent the browser back with: `?forge=<host>&connected=1` or `&error=…`. */
export function oauthOutcome(query: URLSearchParams): OAuthOutcome | undefined {
  const host = query.get("forge") ?? undefined;
  const error = query.get("error");
  if (error) return { ...(host ? { host } : {}), ok: false, error };
  if (host && query.get("connected") === "1") return { host, ok: true };
  return undefined;
}

function status(forge: ForgeView, now: number): { tone: "ok" | "warn" | "bad" | "muted"; label: string } {
  if (!forge.via) return { tone: "muted", label: "Not connected" };
  if (!forge.connected) return { tone: "bad", label: "Expired" };
  if (forge.error) return { tone: "warn", label: "Refresh failing" };
  if (forge.expiresAt && Date.parse(forge.expiresAt) - now < 7 * 86400e3 && forge.via === "token") return { tone: "warn", label: "Expires soon" };
  return { tone: "ok", label: "Connected" };
}

export function ForgeList({
  forges,
  now,
  busy,
  onConnect,
  onToken,
  onDisconnect,
}: {
  forges: ForgeView[];
  now: number;
  busy?: string | undefined;
  onConnect: (forge: ForgeView) => void;
  onToken: (forge: ForgeView) => void;
  onDisconnect: (forge: ForgeView) => void;
}) {
  return (
    <ul className="cred-list forge-list">
      {forges.map((forge) => {
        const state = status(forge, now);
        return (
          <li key={forge.host}>
            <div className="stack-xs">
              <div>
                <strong>{forge.label}</strong> <span className="muted small mono">{forge.host}</span>
              </div>
              <div className="small">
                <Badge tone={state.tone}>{state.label}</Badge>
                {forge.account && (
                  <>
                    {" "}
                    as <span className="mono">{forge.account}</span>
                  </>
                )}
                {forge.via && <span className="muted"> · {forge.via === "oauth" ? "signed in with OAuth" : "personal access token"}</span>}
                {forge.expiresAt && (
                  <span className="muted" title={absoluteTime(forge.expiresAt)}>
                    {" "}
                    · {Date.parse(forge.expiresAt) > now ? "expires" : "expired"} {relativeTime(forge.expiresAt, now)}
                  </span>
                )}
                {forge.lastRefreshedAt && forge.via === "oauth" && (
                  <span className="muted" title={absoluteTime(forge.lastRefreshedAt)}>
                    {" "}
                    · refreshed {relativeTime(forge.lastRefreshedAt, now)}
                  </span>
                )}
              </div>
              {forge.error && <p className="field-error small">{forge.error}</p>}
            </div>
            <div className="actions">
              {forge.oauth && (
                <Button size="sm" variant={forge.via ? "ghost" : "secondary"} busy={busy === forge.host} onClick={() => onConnect(forge)}>
                  {forge.via ? "Reconnect" : "Connect"}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => onToken(forge)}>
                Use a token
              </Button>
              {forge.via && (
                <Button size="sm" variant="ghost" onClick={() => onDisconnect(forge)}>
                  Disconnect
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** The Artifactory row: package downloads in environments as the user, or anonymously without a token. */
export function ArtifactoryRow({ view, now, onToken, onDisconnect }: { view: ArtifactoryView; now: number; onToken: () => void; onDisconnect: () => void }) {
  const expired = !!view.expiresAt && Date.parse(view.expiresAt) <= now;
  const state = !view.connectedAt ? { tone: "muted" as const, label: "Not connected" } : expired || !view.connected ? { tone: "bad" as const, label: "Expired" } : view.expiresAt && Date.parse(view.expiresAt) - now < 7 * 86400e3 ? { tone: "warn" as const, label: "Expires soon" } : { tone: "ok" as const, label: "Connected" };
  return (
    <ul className="cred-list forge-list" aria-label="Artifactory">
      <li>
        <div className="stack-xs">
          <div>
            <strong>Artifactory</strong> <span className="muted small mono">{view.url}</span>
          </div>
          <div className="small">
            <Badge tone={state.tone}>{state.label}</Badge>
            {view.username && (
              <>
                {" "}
                as <span className="mono">{view.username}</span>
              </>
            )}
            {view.expiresAt && (
              <span className="muted" title={absoluteTime(view.expiresAt)}>
                {" "}
                · {expired ? "expired" : "expires"} {relativeTime(view.expiresAt, now)}
              </span>
            )}
            {!view.connectedAt && <span className="muted"> · environments read packages anonymously, where Artifactory allows it</span>}
          </div>
        </div>
        <div className="actions">
          <Button size="sm" variant={view.connectedAt ? "ghost" : "secondary"} onClick={onToken}>
            {view.connectedAt ? "Replace token" : "Add a token"}
          </Button>
          {view.connectedAt && (
            <Button size="sm" variant="ghost" onClick={onDisconnect}>
              Disconnect
            </Button>
          )}
        </div>
      </li>
    </ul>
  );
}

export function ConnectedAccounts() {
  const list = useResource(() => api.forges.list(), []);
  const artifactory = useResource(() => api.artifactory.get(), []);
  const [artifactoryDialog, setArtifactoryDialog] = useState(false);
  const { query } = useLocation();
  const [outcome] = useState(() => oauthOutcome(query));
  const [busy, setBusy] = useState<string>();
  const [tokenFor, setTokenFor] = useState<ForgeView>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const now = useNow(60_000);

  // The callback's parameters are one-shot: drop them from the address bar once read.
  useEffect(() => {
    if (outcome) setQuery({ forge: undefined, connected: undefined, error: undefined });
  }, [outcome]);

  const connect = async (forge: ForgeView) => {
    setBusy(forge.host);
    try {
      const { authorizeUrl } = await api.forges.startOAuth(forge.host);
      location.assign(authorizeUrl);
    } catch (error) {
      toast.error(error);
      setBusy(undefined);
    }
  };
  const disconnect = async (forge: ForgeView) => {
    const ok = await confirm(
      `Disconnect ${forge.label}?`,
      <p>New and restarted environments stop getting {forge.label} tokens; running ones lose them within a few minutes. {forge.via === "oauth" ? "Hangar also revokes its access at the forge." : "Your token itself stays valid at the forge."}</p>,
      "Disconnect",
    );
    if (!ok) return;
    try {
      await api.forges.disconnect(forge.host);
      list.reload();
      toast.ok(`Disconnected ${forge.label}`);
    } catch (error) {
      toast.error(error);
    }
  };
  const disconnectArtifactory = async () => {
    const ok = await confirm("Disconnect Artifactory?", <p>New and restarted environments read packages anonymously; running ones lose your token within a few minutes. The token itself stays valid in Artifactory.</p>, "Disconnect");
    if (!ok) return;
    try {
      await api.artifactory.disconnect();
      artifactory.reload();
      toast.ok("Disconnected Artifactory");
    } catch (error) {
      toast.error(error);
    }
  };
  const label = (host: string | undefined) => list.data?.find((f) => f.host === host)?.label ?? host ?? "the forge";

  return (
    <section className="settings-section stack-sm" aria-labelledby="forges-title">
      <header className="card-head">
        <div>
          <h2 id="forges-title" className="section-title">
            Connected accounts
          </h2>
          <p className="muted small">
            Your GitLab, GitHub and Artifactory accounts. Environments get fresh tokens for them automatically: cloning, <code>git push</code>, <code>gh</code>, <code>glab</code>, T3 Code&apos;s pull requests and package downloads work as you, with no sign-in inside the environment.
          </p>
        </div>
      </header>
      {outcome &&
        (outcome.ok ? (
          <Callout tone="ok">Connected {label(outcome.host)}.</Callout>
        ) : (
          <Callout tone="bad" title={`Couldn't connect ${label(outcome.host)}`}>
            {outcome.error}
          </Callout>
        ))}
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <p className="muted small">Your operator hasn&apos;t configured any forges.</p>
      ) : (
        <ForgeList forges={list.data} now={now} busy={busy} onConnect={connect} onToken={setTokenFor} onDisconnect={disconnect} />
      )}
      {artifactory.data?.configured && <ArtifactoryRow view={artifactory.data} now={now} onToken={() => setArtifactoryDialog(true)} onDisconnect={disconnectArtifactory} />}
      <ArtifactoryTokenDialog
        open={artifactoryDialog}
        url={artifactory.data?.url}
        onClose={() => setArtifactoryDialog(false)}
        onSaved={(view) => {
          artifactory.set(view);
          toast.ok(`Connected Artifactory${view.username ? ` as ${view.username}` : ""}`);
          setArtifactoryDialog(false);
        }}
      />
      <ForgeTokenDialog
        forge={tokenFor}
        onClose={() => setTokenFor(undefined)}
        onSaved={(view) => {
          list.set((all = []) => all.map((f) => (f.host === view.host ? view : f)));
          toast.ok(`Connected ${view.label}${view.account ? ` as ${view.account}` : ""}`);
          setTokenFor(undefined);
        }}
      />
      {confirmDialog}
    </section>
  );
}

function ForgeTokenDialog({ forge, onClose, onSaved }: { forge: ForgeView | undefined; onClose: () => void; onSaved: (view: ForgeView) => void }) {
  const id = useId();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [forHost, setForHost] = useState<string>();
  if (forge?.host !== forHost) {
    setForHost(forge?.host);
    setValue("");
    setError(undefined);
  }
  const scopes = forge?.kind === "github" ? "repo, read:org and workflow" : "api and write_repository";
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!forge) return;
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api.forges.putToken(forge.host, value.trim()));
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={forge !== undefined}
      onClose={onClose}
      title={forge ? `Use a token for ${forge.label}` : ""}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!value.trim()} onClick={() => submit()}>
            Check and save
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Personal access token" htmlFor={`${id}-t`} error={error?.message} hint={`With the ${scopes} scopes. Hangar checks it with ${forge?.host ?? "the forge"} and never shows it again.`}>
          <TextInput id={`${id}-t`} type="password" className="mono" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        </Field>
      </form>
    </Dialog>
  );
}

function ArtifactoryTokenDialog({ open, url, onClose, onSaved }: { open: boolean; url: string | undefined; onClose: () => void; onSaved: (view: ArtifactoryView) => void }) {
  const id = useId();
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setToken("");
    setUsername("");
    setError(undefined);
  }
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api.artifactory.putToken(token.trim(), username.trim() || undefined));
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Use a token for Artifactory"
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!token.trim()} onClick={() => submit()}>
            Check and save
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Access or identity token" htmlFor={`${id}-t`} error={error?.path === "username" ? undefined : error?.message} hint={`From your Artifactory profile (Edit profile → Generate an identity token). Hangar checks it with ${url ?? "Artifactory"} and never shows it again.`}>
          <TextInput id={`${id}-t`} type="password" className="mono" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
        </Field>
        <Field label="Username" htmlFor={`${id}-u`} optional hint="Only needed when Artifactory can't tell from the token; pip, uv and docker send it with the token.">
          <TextInput id={`${id}-u`} autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}
