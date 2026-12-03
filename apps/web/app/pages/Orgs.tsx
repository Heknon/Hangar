import { useId, useState, type FormEvent } from "react";
import type { Org, OrgRole } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { loadSession } from "../lib/session.ts";
import { Badge, Button, Callout, Dialog, Empty, ErrorState, Field, Loading, PageHeader, Select, TextInput, useConfirm, useToast } from "../components/ui.tsx";
import { RetentionForm } from "./Account.tsx";

/**
 * Orgs (next.md section 17): optional groups of people. An org owns environments its members make in it,
 * can be shared with as a whole, chooses its own retention, and pauses then archives what a member who
 * leaves made in it. No one needs one.
 */
export function OrgsPage({ slug }: { slug?: string }) {
  return slug ? <OrgDetail slug={slug} /> : <OrgList />;
}

const ROLE_TEXT: Record<OrgRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

function OrgList() {
  const list = useResource(() => api.orgs.list(), []);
  const [creating, setCreating] = useState(false);
  return (
    <div className="page">
      <PageHeader
        title="Orgs"
        description="Optional groups: environments made in an org belong to it, it can be shared with as a whole, and it chooses its own retention."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            New org
          </Button>
        }
      />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="You are in no org">
          <p>You don't need one: you can share environments with people directly. Make an org when a team wants to own environments together.</p>
        </Empty>
      ) : (
        <div className="org-cards">
          {list.data.map((org) => (
            <Link key={org.slug} href={`/orgs/${encodeURIComponent(org.slug)}`} className="org-card">
              <strong>{org.name}</strong>
              <span className="org-slug mono">{org.slug}</span>
              <span>
                <Badge tone={org.role === "member" ? "neutral" : "accent"}>{ROLE_TEXT[org.role]}</Badge>
              </span>
            </Link>
          ))}
        </div>
      )}
      <CreateOrgDialog open={creating} onClose={() => setCreating(false)} onCreated={(org) => navigate(`/orgs/${encodeURIComponent(org.slug)}`)} />
    </div>
  );
}

function CreateOrgDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (org: Org) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const suggested = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39);
  const value = edited ? slug : suggested;
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onCreated(await api.orgs.create(value, name.trim()));
      onClose();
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
      title="New org"
      size="md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!name.trim() || !value} onClick={() => submit()}>
            Create org
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Name" htmlFor={`${id}-n`} error={error?.path === "name" ? error.message : undefined}>
          <TextInput id={`${id}-n`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Platform team" maxLength={100} autoFocus />
        </Field>
        <Field label="Short name" htmlFor={`${id}-s`} hint={`Its environments are addressed as ${value || "short-name"}/name.`} error={error && error.path !== "name" ? error.message : undefined}>
          <TextInput
            id={`${id}-s`}
            className="mono"
            value={value}
            onChange={(e) => {
              setEdited(true);
              setSlug(e.target.value.toLowerCase());
            }}
            maxLength={39}
          />
        </Field>
      </form>
    </Dialog>
  );
}

function OrgDetail({ slug }: { slug: string }) {
  const org = useResource(() => api.orgs.get(slug), [slug]);
  const retention = useResource(() => api.orgs.retention(slug), [slug]);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const now = useNow(60_000);
  const me = loadSession()?.user.id;
  const canManage = org.data?.role === "owner" || org.data?.role === "admin";
  // Billing exists only on the hosted service (cloud mode), for an org's owners and admins.
  const instance = useResource(() => api.wellKnown(), []);
  const billing = canManage && instance.data?.mode === "cloud";

  const remove = async (user: string) => {
    const leaving = user === me;
    const ok = await confirm(
      leaving ? `Leave ${org.data?.name ?? slug}?` : `Remove ${user} from ${org.data?.name ?? slug}?`,
      <p>
        {leaving ? "Environments you made in it are paused at once" : "Environments they made in it are paused at once"}, archived after a week and deleted after a month, unless an admin takes them over first. Their own environments stay theirs.
      </p>,
      leaving ? "Leave" : "Remove",
    );
    if (!ok) return;
    try {
      await api.orgs.removeMember(slug, user);
      if (leaving) navigate("/orgs");
      else org.reload();
      toast.ok(leaving ? `You left ${slug}` : `Removed ${user}`);
    } catch (error) {
      toast.error(error);
    }
  };
  const setRole = async (user: string, role: OrgRole) => {
    try {
      await api.orgs.putMember(slug, user, role);
      org.reload();
    } catch (error) {
      org.reload();
      toast.error(error);
    }
  };

  if (org.error !== undefined && !org.data) return <div className="page"><ErrorState error={org.error} onRetry={org.reload} /></div>;
  if (!org.data) return <div className="page"><Loading /></div>;
  const members = org.data.members ?? [];
  return (
    <div className="page">
      <PageHeader
        title={org.data.name}
        description={<>Short name <span className="mono">{org.data.slug}</span>; you are {ROLE_TEXT[org.data.role].toLowerCase()} here.</>}
        actions={billing && <Button onClick={() => navigate(`/orgs/${encodeURIComponent(slug)}/billing`)}>Billing</Button>}
      />
      <section className="settings-section stack-sm" aria-labelledby="members-title">
        <header className="card-head">
          <div>
            <h2 id="members-title" className="section-title">
              Members
            </h2>
            <p className="muted small">Owners and admins manage members and own every environment made in the org. Members see what is shared with the org.</p>
          </div>
        </header>
        {canManage && <AddMember slug={slug} onAdded={org.reload} />}
        <div className="table-wrap flush">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Role</th>
                <th scope="col" className="hide-sm">
                  Joined
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.user}>
                  <td>
                    <span className="cell-main">{m.name ?? m.user}</span>
                    {m.name && <span className="muted small block mono">{m.user}</span>}
                  </td>
                  <td>
                    {canManage && m.user !== me && (m.role !== "owner" || org.data!.role === "owner") ? (
                      <Select className="role-select" aria-label={`Role of ${m.user}`} value={m.role} onChange={(e) => void setRole(m.user, e.target.value as OrgRole)}>
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                        {org.data!.role === "owner" && <option value="owner">Owner</option>}
                      </Select>
                    ) : (
                      ROLE_TEXT[m.role]
                    )}
                  </td>
                  <td className="hide-sm" title={absoluteTime(m.joinedAt)}>
                    {relativeTime(m.joinedAt, now)}
                  </td>
                  <td className="row-actions">
                    {((canManage && (m.role !== "owner" || org.data!.role === "owner")) || m.user === me) && (
                      <Button size="sm" variant="ghost" onClick={() => remove(m.user)}>
                        {m.user === me ? "Leave" : "Remove"}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="settings-section stack-sm" aria-labelledby="org-retention-title">
        <header className="card-head">
          <div>
            <h2 id="org-retention-title" className="section-title">
              Retention
            </h2>
            <p className="muted small">How long the org keeps what is deleted from it. {canManage ? "Owners and admins choose." : "Its owners and admins choose."}</p>
          </div>
        </header>
        {retention.error !== undefined && !retention.data ? (
          <ErrorState error={retention.error} onRetry={retention.reload} />
        ) : !retention.data ? (
          <Loading />
        ) : (
          <RetentionForm view={retention.data} save={(s) => api.orgs.putRetention(slug, s)} onSaved={(v) => retention.set(() => v)} readOnly={!canManage} />
        )}
      </section>
      {confirmDialog}
    </div>
  );
}

function AddMember({ slug, onAdded }: { slug: string; onAdded: () => void }) {
  const id = useId();
  const [user, setUser] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.orgs.putMember(slug, user.trim(), role);
      setUser("");
      onAdded();
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack-xs">
      <div className="share-form">
        <Field label="Add someone" htmlFor={`${id}-u`}>
          <TextInput id={`${id}-u`} className="mono" autoCapitalize="off" value={user} onChange={(e) => setUser(e.target.value)} invalid={!!error} />
        </Field>
        <Field label="Role" htmlFor={`${id}-r`}>
          <Select id={`${id}-r`} value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </Select>
        </Field>
        <Button type="submit" busy={busy} disabled={!user.trim()}>
          Add
        </Button>
      </div>
      <p className="muted small">Their username; they must have signed in here once.</p>
      {error && (
        <Callout tone="bad" title="Not added">
          {error.message}
        </Callout>
      )}
    </form>
  );
}
