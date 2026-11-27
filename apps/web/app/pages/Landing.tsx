import { useEffect, useId, useState, type FormEvent } from "react";
import { api, isApiError } from "../lib/api.ts";
import { saveSession, type Session } from "../lib/session.ts";
import { Icon, Logo } from "../components/icons.tsx";
import { Button, Callout, Checkbox, Field, TextInput } from "../components/ui.tsx";

const POINTS = [
  {
    title: "Survives disconnects",
    body: "The agent runs in the environment, not on your laptop. Close the lid, reconnect from anywhere, the thread keeps going.",
  },
  {
    title: "Your cluster, any image",
    body: "Kubernetes, OpenShift, Docker or SSH hosts behind one protocol. Bring any image; Hangar injects the agent runtime.",
  },
  {
    title: "Configure agents once",
    body: "One devcontainer.json declares MCP servers, skills and secrets for Claude Code, Codex and OpenCode alike.",
  },
];

export function Landing({ onSignedIn }: { onSignedIn: (session: Session) => void }) {
  const [instance, setInstance] = useState<string>();
  useEffect(() => {
    api.wellKnown().then((w) => setInstance(w.instanceName), () => {});
  }, []);

  return (
    <div className="landing">
      <header className="landing-top">
        <div className="brand">
          <Logo size={26} />
          <span className="brand-name">Hangar</span>
          {instance && <span className="brand-instance">{instance}</span>}
        </div>
        <a className="landing-link" href="https://github.com/Heknon/Hangar" target="_blank" rel="noreferrer">
          Open source on GitHub <Icon name="external" size={13} />
        </a>
      </header>
      <main className="landing-main">
        <section className="hero" aria-labelledby="hero-title">
          <p className="eyebrow">Control plane · hangar/1</p>
          <h1 id="hero-title">Open-source cloud environments for coding agents</h1>
          <p className="hero-lede">
            One click gives your agent a fresh, isolated workspace on your own infrastructure that keeps running after you close your laptop.
          </p>
          <ul className="points">
            {POINTS.map((p) => (
              <li key={p.title}>
                <span className="point-mark" aria-hidden="true">
                  <Icon name="check" size={14} />
                </span>
                <div>
                  <strong>{p.title}</strong>
                  <p>{p.body}</p>
                </div>
              </li>
            ))}
          </ul>
          <ArchitectureDiagram />
        </section>
        <SignIn onSignedIn={onSignedIn} {...(instance ? { instance } : {})} />
      </main>
      <footer className="landing-footer">MIT licensed. Specs request capabilities; only the operator's policy grants them.</footer>
    </div>
  );
}

function ArchitectureDiagram() {
  return (
    <figure className="arch" aria-label="How Hangar works: harnesses call the broker, which asks a provider to run an environment; the gateway routes connections.">
      <svg viewBox="0 0 560 176" role="img" aria-hidden="true">
        <defs>
          <marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 8 4 0 8z" className="arch-arrowhead" />
          </marker>
        </defs>
        <g className="arch-box">
          <rect x="4" y="20" width="112" height="56" rx="10" />
          <text x="60" y="44" className="arch-title">Harness</text>
          <text x="60" y="62" className="arch-sub">T3 Code · CLI · CI</text>
        </g>
        <g className="arch-box arch-accent">
          <rect x="164" y="20" width="120" height="56" rx="10" />
          <text x="224" y="44" className="arch-title">Broker</text>
          <text x="224" y="62" className="arch-sub">templates · policy</text>
        </g>
        <g className="arch-box">
          <rect x="332" y="20" width="104" height="56" rx="10" />
          <text x="384" y="44" className="arch-title">Provider</text>
          <text x="384" y="62" className="arch-sub">k8s · OpenShift</text>
        </g>
        <g className="arch-box arch-env">
          <rect x="452" y="12" width="104" height="152" rx="12" />
          <text x="504" y="36" className="arch-title">Environment</text>
          <text x="504" y="58" className="arch-sub">any image</text>
          <text x="504" y="84" className="arch-chip">agents</text>
          <text x="504" y="106" className="arch-chip">MCP · skills</text>
          <text x="504" y="128" className="arch-chip">runtimes</text>
        </g>
        <g className="arch-box">
          <rect x="164" y="112" width="120" height="44" rx="10" />
          <text x="224" y="139" className="arch-title">Gateway</text>
        </g>
        <path d="M116 48h44" className="arch-line" markerEnd="url(#arr)" />
        <path d="M284 48h44" className="arch-line" markerEnd="url(#arr)" />
        <path d="M436 48h12" className="arch-line" markerEnd="url(#arr)" />
        <path d="M60 76v58h100" className="arch-line dashed" markerEnd="url(#arr)" />
        <path d="M284 134h164" className="arch-line dashed" markerEnd="url(#arr)" />
        <text x="138" y="40" className="arch-label">API</text>
        <text x="306" y="40" className="arch-label">create</text>
        <text x="366" y="128" className="arch-label">ws · ssh, short-lived token</text>
      </svg>
    </figure>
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
    <section className="signin card" aria-labelledby={`${formId}-title`}>
      <h2 id={`${formId}-title`}>Sign in{instance ? ` to ${instance}` : ""}</h2>
      <p className="muted">Use your company directory account.</p>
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
        Using the CLI or a harness? Sign in here once, then create a personal API token under Account.
      </p>
    </section>
  );
}
