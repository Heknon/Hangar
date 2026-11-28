import { useEffect, useId, useState, type FormEvent } from "react";
import { api, isApiError } from "../lib/api.ts";
import { saveSession, type Session } from "../lib/session.ts";
import { Logo } from "../components/icons.tsx";
import { Button, Callout, Checkbox, Field, TextInput } from "../components/ui.tsx";

export function Landing({ onSignedIn }: { onSignedIn: (session: Session) => void }) {
  const [instance, setInstance] = useState<string>();
  const [protocols, setProtocols] = useState<string[]>([]);
  useEffect(() => {
    api.wellKnown().then(
      (w) => {
        setInstance(w.instanceName);
        setProtocols(w.protocols);
      },
      () => {},
    );
  }, []);
  useEffect(() => {
    document.title = instance ? `Sign in · ${instance} · Hangar` : "Sign in · Hangar";
  }, [instance]);

  return (
    <div className="landing">
      <header className="landing-top">
        <span className="brand">
          <Logo size={20} />
          <span className="brand-name">Hangar</span>
        </span>
      </header>
      <main className="landing-main">
        <SignIn onSignedIn={onSignedIn} {...(instance ? { instance } : {})} />
      </main>
      <footer className="landing-footer">
        <span>Hangar, open source (MIT)</span>
        {protocols.length > 0 && <span className="mono">{protocols.join(" ")}</span>}
      </footer>
    </div>
  );
}

function SignIn({ onSignedIn, instance }: { onSignedIn: (session: Session) => void; instance?: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; body: string; field?: "username" | "password" } | undefined>();
  const [lockedUntil, setLockedUntil] = useState<number>();
  const [now, setNow] = useState(Date.now());
  const formId = useId();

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
      setError({ title: "Enter your username and password", body: "Use your directory (LDAP) account.", field: !username.trim() ? "username" : "password" });
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const response = await api.login(username.trim(), password);
      saveSession(response, remember);
      onSignedIn(response);
    } catch (cause) {
      setPassword("");
      if (!isApiError(cause)) setError({ title: "Sign-in failed", body: String(cause) });
      else if (cause.code === "unauthorized") setError({ title: "Wrong username or password", body: "Check both and try again. Your password is your directory (LDAP) password.", field: "password" });
      else if (cause.code === "quota_exceeded" || cause.status === 429) {
        const seconds = cause.retryAfter ?? 60;
        setLockedUntil(Date.now() + seconds * 1000);
        setNow(Date.now());
        setError({ title: "Too many attempts", body: "Sign-in is paused for this account to protect it." });
      } else if (cause.code === "backend_unavailable") setError({ title: "The directory is unavailable", body: `The broker can't reach the LDAP server right now${cause.message ? ` (${cause.message})` : ""}. This is not your password; try again in a minute or contact your operator.` });
      else if (cause.code === "network") setError({ title: "Can't reach Hangar", body: "The broker did not answer. Check your connection or VPN." });
      else if (cause.code === "not_found") setError({ title: "Password sign-in is not enabled", body: "This broker doesn't offer username and password sign-in. Ask your operator for an API token and use the CLI." });
      else setError({ title: "Sign-in failed", body: cause.message });
    } finally {
      setBusy(false);
    }
  };

  const wait = lockedUntil ? Math.max(0, Math.ceil((lockedUntil - now) / 1000)) : 0;

  return (
    <section className="signin" aria-labelledby={`${formId}-title`}>
      <h1 id={`${formId}-title`}>
        Sign in{instance ? <> to <span className="mono">{instance}</span></> : null}
      </h1>
      <p className="signin-lede">Cloud dev environments for coding agents, on your company&apos;s clusters. Use your directory (LDAP) account.</p>
      <form onSubmit={submit} noValidate>
        <Field label="Username" htmlFor={`${formId}-user`} error={error?.field === "username" ? error.title : undefined}>
          <TextInput
            id={`${formId}-user`}
            autoComplete="username"
            autoCapitalize="off"
            spellCheck={false}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            invalid={error?.field === "username"}
            autoFocus
          />
        </Field>
        <Field label="Password" htmlFor={`${formId}-pass`}>
          <TextInput
            id={`${formId}-pass`}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            invalid={error?.field === "password"}
          />
        </Field>
        <Checkbox label="Keep me signed in" hint="On this device, until the session expires. Leave off on shared machines." checked={remember} onChange={setRemember} />
        <div aria-live="assertive">
          {error && (
            <Callout tone={lockedUntil ? "warn" : "bad"} title={error.title}>
              {error.body}
              {wait > 0 && <> Try again in {wait}s.</>}
            </Callout>
          )}
        </div>
        <Button type="submit" variant="primary" busy={busy} disabled={wait > 0} className="btn-block">
          {busy ? "Signing in" : "Sign in"}
        </Button>
      </form>
      <p className="signin-foot muted">
        Using the <code>hangar</code> CLI, T3 Code or CI? Sign in here once, then create an API token under Account.
      </p>
    </section>
  );
}
