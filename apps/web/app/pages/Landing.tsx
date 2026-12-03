import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import type { AuthProviderInfo } from "@hangar/protocol";
import { api, isApiError } from "../lib/api.ts";
import { navigate } from "../lib/router.tsx";
import type { Session } from "../lib/session.ts";
import { Logo } from "../components/icons.tsx";
import { Button, Callout, Checkbox, Field, Loading, Select, TextInput } from "../components/ui.tsx";

type SignedIn = (session: Session) => void;

/** The page around sign-in and invites: the brand, the instance, and the protocol it speaks. */
function Frame({ children }: { children: ReactNode }) {
  const [protocols, setProtocols] = useState<string[]>([]);
  useEffect(() => {
    api.wellKnown().then((w) => setProtocols(w.protocols), () => {});
  }, []);
  return (
    <div className="landing">
      <header className="landing-top">
        <span className="brand">
          <Logo size={20} />
          <span className="brand-name">Hangar</span>
        </span>
      </header>
      <main className="landing-main">{children}</main>
      <footer className="landing-footer">
        <span>Hangar, open source (MIT)</span>
        {protocols.length > 0 && <span className="mono">{protocols.join(" ")}</span>}
      </footer>
    </div>
  );
}

function useInstance(title: string): string | undefined {
  const [instance, setInstance] = useState<string>();
  useEffect(() => {
    api.wellKnown().then((w) => setInstance(w.instanceName), () => {});
  }, []);
  useEffect(() => {
    document.title = instance ? `${title} · ${instance} · Hangar` : `${title} · Hangar`;
  }, [instance, title]);
  return instance;
}

export function Landing({ onSignedIn }: { onSignedIn: SignedIn }) {
  const instance = useInstance("Sign in");
  return (
    <Frame>
      <SignIn onSignedIn={onSignedIn} {...(instance ? { instance } : {})} />
    </Frame>
  );
}

/** What an identity provider's failed sign-in came back with (the broker's own words, in the query). */
function takeSignInError(): string | undefined {
  const params = new URLSearchParams(window.location.search);
  const message = params.get("signin_error") ?? undefined;
  if (message) {
    params.delete("signin_error");
    const rest = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
  }
  return message;
}

function SignIn({ onSignedIn, instance }: { onSignedIn: SignedIn; instance?: string }) {
  const [providers, setProviders] = useState<AuthProviderInfo[]>();
  const [returned] = useState(takeSignInError);
  const [remember, setRemember] = useState(false);
  const formId = useId();
  useEffect(() => {
    api.signInProviders().then(setProviders, () => setProviders([]));
  }, []);
  const browser = providers?.filter((p) => p.kind === "oidc") ?? [];
  const password = providers?.filter((p) => p.kind !== "oidc") ?? [];
  // Back to where the person was going, never off this origin: with its query, which /open's `path` is in.
  const returnTo = window.location.pathname.startsWith("/") && window.location.pathname !== "/invite" ? window.location.pathname + window.location.search : "/environments";

  return (
    <section className="signin" aria-labelledby={`${formId}-title`}>
      <h1 id={`${formId}-title`}>
        Sign in{instance ? <> to <span className="mono">{instance}</span></> : null}
      </h1>
      <p className="signin-lede">Cloud dev environments for coding agents, on your company&apos;s clusters.</p>
      {returned && (
        <Callout tone="bad" title="Sign-in did not finish">
          {returned}
        </Callout>
      )}
      {!providers ? (
        <Loading label="Loading sign-in options" />
      ) : (
        <>
          {browser.length > 0 && (
            <div className="signin-providers">
              {browser.map((p) => (
                <a key={p.id} className="btn btn-secondary btn-block" href={api.oidcStartUrl(p.id, returnTo, remember)}>
                  Continue with {p.label}
                </a>
              ))}
            </div>
          )}
          {browser.length > 0 && password.length > 0 && (
            <p className="signin-or" role="separator">
              <span>or</span>
            </p>
          )}
          {password.length > 0 && <PasswordForm providers={password} remember={remember} onSignedIn={onSignedIn} formId={formId} />}
          {providers.length === 0 && (
            <Callout tone="warn" title="No sign-in method is set up">
              This broker offers no sign-in for the console. Ask your operator, or use an API token with the CLI.
            </Callout>
          )}
          <Checkbox label="Keep me signed in" hint="On this device, until the session expires. Leave off on shared machines." checked={remember} onChange={setRemember} />
        </>
      )}
      <p className="signin-foot muted">
        Using the <code>hangar</code> CLI, T3 Code or CI? Sign in here once, then create an API token under Account.
      </p>
    </section>
  );
}

function PasswordForm({ providers, remember, onSignedIn, formId }: { providers: AuthProviderInfo[]; remember: boolean; onSignedIn: SignedIn; formId: string }) {
  const [provider, setProvider] = useState(providers[0]!.id);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; body: string; field?: "username" | "password" } | undefined>();
  const [lockedUntil, setLockedUntil] = useState<number>();
  const [now, setNow] = useState(Date.now());
  const chosen = providers.find((p) => p.id === provider) ?? providers[0]!;
  const directory = chosen.kind === "ldap";

  useEffect(() => {
    if (!lockedUntil) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= lockedUntil) {
        setLockedUntil(undefined);
        setError(undefined);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [lockedUntil]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError({ title: "Enter your username and password", body: directory ? "Use your directory (LDAP) account." : "Use the account your invite set up.", field: !username.trim() ? "username" : "password" });
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      onSignedIn(await api.login(username.trim(), password, { provider: chosen.id, remember }));
    } catch (cause) {
      setPassword("");
      if (!isApiError(cause)) setError({ title: "Sign-in failed", body: String(cause) });
      else if (cause.code === "unauthorized") setError({ title: "Wrong username or password", body: directory ? "Check both and try again. Your password is your directory (LDAP) password." : "Check both and try again.", field: "password" });
      else if (cause.code === "quota_exceeded" || cause.status === 429) {
        const seconds = cause.retryAfter ?? 60;
        setLockedUntil(Date.now() + seconds * 1000);
        setNow(Date.now());
        setError({ title: "Too many attempts", body: "Sign-in is paused for this account to protect it." });
      } else if (cause.code === "backend_unavailable") setError({ title: "The directory is unavailable", body: `The broker can't reach ${chosen.label} right now${cause.message ? ` (${cause.message})` : ""}. This is not your password; try again in a minute or contact your operator.` });
      else if (cause.code === "network") setError({ title: "Can't reach Hangar", body: "The broker did not answer. Check your connection or VPN." });
      else setError({ title: "Sign-in failed", body: cause.message });
    } finally {
      setBusy(false);
    }
  };

  const wait = lockedUntil ? Math.max(0, Math.ceil((lockedUntil - now) / 1000)) : 0;
  return (
    <form onSubmit={submit} noValidate>
      {providers.length > 1 && (
        <Field label="Account" htmlFor={`${formId}-provider`}>
          <Select id={`${formId}-provider`} value={provider} onChange={(e) => setProvider(e.target.value)}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="Username" htmlFor={`${formId}-user`} error={error?.field === "username" ? error.title : undefined}>
        <TextInput id={`${formId}-user`} autoComplete="username" autoCapitalize="off" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} invalid={error?.field === "username"} autoFocus />
      </Field>
      <Field label="Password" htmlFor={`${formId}-pass`}>
        <TextInput id={`${formId}-pass`} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} invalid={error?.field === "password"} />
      </Field>
      <div aria-live="assertive">
        {error && (
          <Callout tone={lockedUntil ? "warn" : "bad"} title={error.title}>
            {error.body}
            {wait > 0 && <> Try again in {wait}s.</>}
          </Callout>
        )}
      </div>
      <Button type="submit" variant="primary" busy={busy} disabled={wait > 0} className="btn-block">
        {busy ? "Signing in" : providers.length > 1 ? `Sign in with ${chosen.label}` : "Sign in"}
      </Button>
    </form>
  );
}

/**
 * /invite#<token>: an admin's one-time link. The token is in the fragment, so it never reaches a server log
 * or a Referer; the page sends it once, with the password the person chooses, and is then signed in.
 */
export function InvitePage({ onSignedIn }: { onSignedIn: SignedIn }) {
  const instance = useInstance("Set your password");
  const [token] = useState(() => window.location.hash.slice(1));
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; body: string; field?: "password" | "again" }>();
  const formId = useId();

  useEffect(() => {
    // Out of the address bar and history once read.
    if (window.location.hash) window.history.replaceState(null, "", "/invite");
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 12) return setError({ title: "Choose a longer password", body: "At least 12 characters. A few unrelated words work well.", field: "password" });
    if (password !== again) return setError({ title: "The passwords differ", body: "Type the same password twice.", field: "again" });
    setBusy(true);
    setError(undefined);
    try {
      const session = await api.acceptInvite(token, password, remember);
      onSignedIn(session);
      navigate("/environments", { replace: true });
    } catch (cause) {
      if (isApiError(cause) && cause.code === "unauthorized") setError({ title: "This invite no longer works", body: "It was used already or has expired. Ask whoever invited you for a new link." });
      else if (isApiError(cause) && cause.code === "invalid_spec") setError({ title: "Choose another password", body: cause.message, field: "password" });
      else setError({ title: "Could not set your password", body: isApiError(cause) ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame>
      <section className="signin" aria-labelledby={`${formId}-title`}>
        <h1 id={`${formId}-title`}>
          Set your password{instance ? <> for <span className="mono">{instance}</span></> : null}
        </h1>
        {!token ? (
          <Callout tone="bad" title="This link is incomplete">
            Open the whole link from your invite; the part after <code>#</code> is missing.
          </Callout>
        ) : (
          <form onSubmit={submit} noValidate>
            <p className="signin-lede">You were invited to a Hangar account. Choose the password you will sign in with.</p>
            <Field label="Password" htmlFor={`${formId}-pass`} hint="At least 12 characters." error={error?.field === "password" ? error.title : undefined}>
              <TextInput id={`${formId}-pass`} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} invalid={error?.field === "password"} autoFocus />
            </Field>
            <Field label="Password again" htmlFor={`${formId}-again`} error={error?.field === "again" ? error.title : undefined}>
              <TextInput id={`${formId}-again`} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} invalid={error?.field === "again"} />
            </Field>
            <Checkbox label="Keep me signed in" hint="On this device, until the session expires." checked={remember} onChange={setRemember} />
            <div aria-live="assertive">
              {error && !error.field && (
                <Callout tone="bad" title={error.title}>
                  {error.body}
                </Callout>
              )}
            </div>
            <Button type="submit" variant="primary" busy={busy} className="btn-block">
              {busy ? "Setting your password" : "Set password and sign in"}
            </Button>
          </form>
        )}
      </section>
    </Frame>
  );
}
