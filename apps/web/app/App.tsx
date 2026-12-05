import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, onUnauthorized } from "./lib/api.ts";
import { clearSession, loadSession, saveSession, type Session } from "./lib/session.ts";
import { Link, match, navigate, useLocation } from "./lib/router.tsx";
import { Icon, Logo, type IconName } from "./components/icons.tsx";
import { cx, ToastProvider, useToast } from "./components/ui.tsx";
import { InvitePage, Landing } from "./pages/Landing.tsx";
import { OrgsPage } from "./pages/Orgs.tsx";
import { NetworksPage } from "./pages/Networks.tsx";
import { BillingPage } from "./pages/Billing.tsx";
import { EnvironmentsPage } from "./pages/Environments.tsx";
import { TemplatesPage } from "./pages/Templates.tsx";
import { TemplateBuilder } from "./pages/TemplateBuilder.tsx";
import { CatalogPage } from "./pages/Catalog.tsx";
import { ImagesPage } from "./pages/Images.tsx";
import { ProvidersPage } from "./pages/Providers.tsx";
import { WebhooksPage } from "./pages/Webhooks.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { ProviderFormPage } from "./pages/ProviderForm.tsx";
import { StoragePage } from "./pages/Storage.tsx";
import { AccountPage } from "./pages/Account.tsx";
import { ApprovalsPage } from "./pages/Approvals.tsx";
import { OpenPage } from "./pages/Open.tsx";
import { CostsPage } from "./pages/Costs.tsx";
import { CurrencyProvider } from "./lib/currency.tsx";

export function App() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}

function Root() {
  const [session, setSession] = useState<Session | undefined>(() => loadSession());
  // A reload knows nothing until the broker says whose cookie this is.
  const [checking, setChecking] = useState(() => !loadSession());
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const { path } = useLocation();

  useEffect(() => {
    if (!checking) return;
    api.session().then(
      (found) => {
        saveSession(found);
        setSession(found);
      },
      () => undefined,
    ).finally(() => setChecking(false));
  }, [checking]);

  useEffect(() => {
    onUnauthorized(() => {
      clearSession();
      setSession(undefined);
      toastRef.current.info("Your session ended. Sign in again to continue.");
    });
  }, []);

  const signedIn = (next: Session) => {
    saveSession(next);
    setSession(next);
  };
  // An invite link works signed in or not: it sets a password and signs in as its account.
  if (path === "/invite") return <InvitePage onSignedIn={signedIn} />;
  if (checking) return <div className="landing" aria-busy="true" />;
  if (!session) return <Landing onSignedIn={signedIn} />;
  return (
    // Amounts everywhere in the person's display currency; the Costs page reads an org's for its amounts.
    <CurrencyProvider>
      <Shell
        session={session}
        onSignOut={() => {
          void api.logout().catch(() => {});
          clearSession();
          setSession(undefined);
          navigate("/", { replace: true });
        }}
      />
    </CurrencyProvider>
  );
}

const NAV: { href: string; label: string; icon: IconName }[] = [
  { href: "/environments", label: "Environments", icon: "environments" },
  { href: "/costs", label: "Costs", icon: "costs" },
  { href: "/templates", label: "Templates", icon: "templates" },
  { href: "/catalog", label: "Catalog", icon: "catalog" },
  { href: "/images", label: "Images", icon: "images" },
  { href: "/providers", label: "Providers", icon: "providers" },
  { href: "/agents", label: "Agents", icon: "agent" },
  { href: "/networks", label: "Networks", icon: "network" },
  { href: "/storage", label: "Storage", icon: "storage" },
  { href: "/orgs", label: "Orgs", icon: "orgs" },
  { href: "/webhooks", label: "Webhooks", icon: "webhook" },
  { href: "/account", label: "Account", icon: "account" },
];

function routeFor(path: string, query: URLSearchParams = new URLSearchParams()): ReactNode {
  if (path === "/" || path === "/environments") return <EnvironmentsPage />;
  let m: Record<string, string> | undefined;
  if ((m = match("/open/:envId/:runtime", path))) return <OpenPage key={`${m.envId}/${m.runtime}`} envId={m.envId!} runtime={m.runtime!} path={query.get("path")} />;
  if ((m = match("/environments/:envId", path))) return <EnvironmentsPage envId={m.envId!} />;
  if (path === "/costs") return <CostsPage />;
  if (path === "/templates") return <TemplatesPage />;
  if (path === "/templates/new") return <TemplateBuilder key="new" />;
  if ((m = match("/templates/:name", path))) return <TemplateBuilder key={m.name} name={m.name!} />;
  if (path === "/catalog") return <CatalogPage />;
  if ((m = match("/catalog/:author/:name", path))) return <CatalogPage selected={`${m.author}/${m.name}`} />;
  if (path === "/images") return <ImagesPage />;
  if (path === "/providers") return <ProvidersPage />;
  if (path === "/providers/new") return <ProviderFormPage key="new" />;
  if ((m = match("/providers/:name", path))) return <ProviderFormPage key={m.name} name={m.name!} />;
  if (path === "/agents") return <AgentsPage />;
  if (path === "/storage") return <StoragePage />;
  if (path === "/account") return <AccountPage />;
  if (path === "/networks") return <NetworksPage />;
  if ((m = match("/networks/:ref", path))) return <NetworksPage key={m.ref} network={m.ref!} />;
  if (path === "/orgs") return <OrgsPage />;
  if ((m = match("/orgs/:slug", path))) return <OrgsPage key={m.slug} slug={m.slug!} />;
  if ((m = match("/orgs/:slug/billing", path))) return <BillingPage key={m.slug} slug={m.slug!} />;
  if (path === "/approvals") return <ApprovalsPage />;
  if (path === "/webhooks") return <WebhooksPage />;
  return (
    <div className="page">
      <h1>Not found</h1>
      <p className="muted">
        There's nothing at <code>{path}</code>. <Link href="/environments">Go to environments</Link>.
      </p>
    </div>
  );
}

function Shell({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const { path, query } = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [instance, setInstance] = useState<string>();
  useEffect(() => {
    api.wellKnown().then((w) => setInstance(w.instanceName), () => {});
  }, []);
  const section = [...NAV, { href: "/approvals" }].find((n) => path === n.href || path.startsWith(`${n.href}/`))?.href ?? (path === "/" ? "/environments" : undefined);

  // Close the mobile nav on navigation.
  const lastPath = useRef(path);
  if (lastPath.current !== path) {
    lastPath.current = path;
    if (navOpen) setNavOpen(false);
  }

  // Approvers see Approvals, with how many requests wait; everyone else never sees an empty page for it.
  const [approvals, setApprovals] = useState<{ approver: boolean; count: number }>({ approver: false, count: 0 });
  useEffect(() => {
    let stop = false;
    const load = () =>
      api.approvals
        .list()
        .then((r) => !stop && setApprovals({ approver: r.approver, count: r.items.length }))
        .catch(() => undefined);
    void load();
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 30_000);
    window.addEventListener("islet:approvals-changed", load);
    return () => {
      stop = true;
      clearInterval(timer);
      window.removeEventListener("islet:approvals-changed", load);
    };
  }, [path]);
  const nav = approvals.approver || approvals.count ? [...NAV.slice(0, 1), { href: "/approvals", label: "Approvals", icon: "approvals" as IconName }, ...NAV.slice(1)] : NAV;

  useEffect(() => {
    const label = [...NAV, { href: "/approvals", label: "Approvals" }].find((n) => n.href === section)?.label;
    document.title = label ? `${label} · Islet` : "Islet";
  }, [section]);

  return (
    <div className={cx("shell", navOpen && "nav-open")}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <button className="btn btn-ghost btn-icon" aria-label="Menu" aria-expanded={navOpen} aria-controls="sidebar" onClick={() => setNavOpen(!navOpen)}>
          <Icon name={navOpen ? "x" : "menu"} size={18} />
        </button>
        <Link href="/environments" className="brand">
          <Logo size={20} />
          <span className="brand-name">Islet</span>
          {instance && <span className="brand-instance">{instance}</span>}
        </Link>
      </header>
      <aside className="sidebar" id="sidebar">
        <Link href="/environments" className="brand sidebar-brand">
          <Logo size={20} />
          <span className="brand-name">Islet</span>
          {instance && (
            <span className="brand-instance" title={`Instance ${instance}`}>
              {instance}
            </span>
          )}
        </Link>
        <nav aria-label="Console">
          <ul>
            {nav.map((item) => (
              <li key={item.href}>
                <Link href={item.href} className={cx("nav-item", section === item.href && "on")} aria-current={section === item.href ? "page" : undefined}>
                  <Icon name={item.icon} size={16} />
                  {item.label}
                  {item.href === "/approvals" && approvals.count > 0 && (
                    <span className="nav-count" aria-label={`${approvals.count} waiting`}>
                      {approvals.count}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <UserMenu session={session} onSignOut={onSignOut} />
      </aside>
      <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
      <main id="main" className="main" tabIndex={-1}>
        {routeFor(path, query)}
      </main>
    </div>
  );
}

function UserMenu({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const user = session.user;
  const display = user.name ?? user.id;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="usermenu" ref={ref}>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-head">
            <strong>{display}</strong>
            <span className="muted">{user.email ?? user.id}</span>
            {user.admin && <span className="muted">Operator admin</span>}
          </div>
          <Link href="/account" role="menuitem" className="menu-item" onClick={() => setOpen(false)}>
            <Icon name="account" /> Account and API tokens
          </Link>
          <button role="menuitem" className="menu-item" onClick={onSignOut}>
            <Icon name="logout" /> Sign out
          </button>
        </div>
      )}
      <button className="usermenu-button" aria-label={`Account menu for ${display}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="usermenu-text">
          <span className="usermenu-name">{display}</span>
          <span className="usermenu-id">{user.id}</span>
        </span>
        <Icon name="chevronDown" size={14} />
      </button>
    </div>
  );
}
