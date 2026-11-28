import { useEffect, useId, useState, type FormEvent } from "react";
import type { ForgeView } from "@hangar/protocol";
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
                <Button size="sm" variant={forge.via ? "ghost" : "primary"} busy={busy === forge.host} onClick={() => onConnect(forge)}>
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

export function ConnectedAccounts() {
  const list = useResource(() => api.forges.list(), []);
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
  const label = (host: string | undefined) => list.data?.find((f) => f.host === host)?.label ?? host ?? "the forge";

  return (
    <section className="settings-section stack-sm" aria-labelledby="forges-title">
      <header className="card-head">
        <div>
          <h2 id="forges-title" className="section-title">
            Connected accounts
          </h2>
          <p className="muted small">
            Your GitLab and GitHub accounts. Environments get fresh tokens for them automatically: cloning, <code>git push</code>, <code>gh</code>, <code>glab</code> and T3 Code&apos;s pull requests work as you, with no sign-in inside the environment.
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
