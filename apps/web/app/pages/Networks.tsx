import { useId, useState, type FormEvent } from "react";
import { NetworkName, type Network, type NetworkMember, type NetworkPair } from "@hangar/protocol";
import { api, describeError, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Badge, Button, Callout, Dialog, Empty, ErrorState, Field, Loading, PageHeader, Select, TextInput, useConfirm, useToast } from "../components/ui.tsx";

/**
 * Environment networks (next.md section 19): environments on any providers that reach each other by name
 * (`<env>.<network>.hangar`), only on the ports each one exposes, end to end encrypted, directly where two
 * providers share a private network and through Hangar's gateway otherwise.
 */
export function NetworksPage({ network }: { network?: string }) {
  return network ? <NetworkDetail reference={network} /> : <NetworkList />;
}

const ownerText = (network: Network) => (network.org ? `Org ${network.org}` : network.owner);

function NetworkList() {
  const list = useResource(() => api.networks.list(), []);
  const [creating, setCreating] = useState(false);
  const now = useNow(60_000);
  return (
    <div className="page">
      <PageHeader
        title="Networks"
        description="Environments in a network reach each other by name, wherever each runs, on the ports each one exposes. Nothing is made public."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            New network
          </Button>
        }
      />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="No networks yet">
          <p>
            Make one when an app in one environment needs a database or a service in another: <span className="mono">api</span> reaches <span className="mono">db.staging.hangar:5432</span>, even when one runs on Docker and the other on Kubernetes.
          </p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Network</th>
                <th scope="col">Owner</th>
                <th scope="col" className="num">
                  Members
                </th>
                <th scope="col" className="hide-sm">
                  Made
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((n) => (
                <tr key={n.id}>
                  <td>
                    <Link className="cell-main mono" href={`/networks/${encodeURIComponent(n.org ? `${n.org}/${n.name}` : n.name)}`}>
                      {n.name}
                    </Link>
                    <span className="muted small block">{[...new Set(n.members.map((m) => m.provider))].join(", ") || "no members yet"}</span>
                  </td>
                  <td>{ownerText(n)}</td>
                  <td className="num">{n.members.length}</td>
                  <td className="hide-sm" title={absoluteTime(n.createdAt)}>
                    {relativeTime(n.createdAt, now)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CreateNetworkDialog open={creating} onClose={() => setCreating(false)} onCreated={(n) => navigate(`/networks/${encodeURIComponent(n.org ? `${n.org}/${n.name}` : n.name)}`)} />
    </div>
  );
}

function CreateNetworkDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (network: Network) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [org, setOrg] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  // Only orgs where the caller may make one: an org's network needs its admin role.
  const orgs = useResource(() => (open ? api.orgs.list() : Promise.resolve([])), [open]);
  const managed = (orgs.data ?? []).filter((o) => o.role !== "member");
  const check = NetworkName.safeParse(name);
  const live = name && !check.success ? check.error.issues[0]?.message : undefined;
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!check.success) return;
    setBusy(true);
    setError(undefined);
    try {
      onCreated(await api.networks.create(name, org || undefined));
      setName("");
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
      title="New network"
      size="md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!check.success} onClick={() => submit()}>
            Create network
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Name" htmlFor={`${id}-n`} hint={`Members are reached as <env>.${name || "name"}.hangar.`} error={error && error.path !== "org" ? error.message : live}>
          <TextInput id={`${id}-n`} className="mono" value={name} onChange={(e) => (setName(e.target.value.toLowerCase()), setError(undefined))} placeholder="staging" maxLength={39} autoFocus invalid={!!error || !!live} />
        </Field>
        {managed.length > 0 && (
          <Field label="Belongs to" htmlFor={`${id}-o`} hint="An org's network takes only the org's environments." error={error?.path === "org" ? error.message : undefined}>
            <Select id={`${id}-o`} value={org} onChange={(e) => setOrg(e.target.value)}>
              <option value="">You</option>
              {managed.map((o) => (
                <option key={o.slug} value={o.slug}>
                  Org {o.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </form>
    </Dialog>
  );
}

/** How a member's names reach its programs. */
const NAMES_TEXT = { hosts: "/etc/hosts", file: "HANGAR_PEERS only" } as const;

function NetworkDetail({ reference }: { reference: string }) {
  const network = useResource(() => api.networks.get(reference), [reference]);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const now = useNow(30_000);

  const removeNetwork = async () => {
    const ok = await confirm(`Delete network ${network.data?.name ?? reference}?`, <p>Its members stop reaching each other by name. The environments themselves are not touched.</p>, "Delete network");
    if (!ok) return;
    try {
      await api.networks.remove(reference);
      toast.ok(`Deleted network ${network.data?.name ?? reference}`);
      navigate("/networks");
    } catch (error) {
      toast.error(error);
    }
  };
  const removeMember = async (member: NetworkMember) => {
    const ok = await confirm(`Take ${member.ref} out of ${network.data?.name ?? reference}?`, <p>Relayed connections to and from it end at once; its peers forget its name within seconds.</p>, "Take out");
    if (!ok) return;
    try {
      await api.networks.removeMember(reference, member.ref);
      network.reload();
    } catch (error) {
      toast.error(error);
    }
  };

  if (network.error !== undefined && !network.data) return <div className="page"><ErrorState error={network.error} onRetry={network.reload} /></div>;
  if (!network.data) return <div className="page"><Loading /></div>;
  const n = network.data;
  return (
    <div className="page">
      <PageHeader
        title={<span className="mono">{n.name}</span>}
        description={
          <>
            {ownerText(n)}'s network, made {relativeTime(n.createdAt, now)}. Members reach each other as <span className="mono">{`<env>.${n.name}.hangar`}</span>.
          </>
        }
        actions={
          <Button variant="ghost" icon="trash" onClick={removeNetwork}>
            Delete
          </Button>
        }
      />
      <section className="settings-section stack-sm" aria-labelledby="net-members-title">
        <header className="card-head">
          <div>
            <h2 id="net-members-title" className="section-title">
              Members
            </h2>
            <p className="muted small">Each member reaches the others' exposed ports by name. Adding one needs its admin role.</p>
          </div>
        </header>
        <AddMember reference={reference} onAdded={network.reload} />
        {n.members.length === 0 ? (
          <p className="muted small">No members yet.</p>
        ) : (
          <ul className="net-members" aria-label="Members">
            {n.members.map((m) => (
              <li key={m.envId}>
                <div className="net-member-who">
                  <Link className="cell-main" href={`/environments/${encodeURIComponent(m.envId)}`}>
                    {m.ref}
                  </Link>
                  <span className="muted small mono net-host">{m.host}</span>
                </div>
                <div className="net-member-facts">
                  <span className="small">{m.provider}</span>
                  {m.joined ? (
                    <Badge tone="ok" title={m.names ? `Peers' names are in ${NAMES_TEXT[m.names]}` : undefined}>
                      Joined
                    </Badge>
                  ) : (
                    <Badge tone="muted" title="Its control runtime has not registered its key since it last started: it joins when it runs.">
                      Not joined yet
                    </Badge>
                  )}
                  {m.names === "file" && <span className="muted small">names in HANGAR_PEERS</span>}
                </div>
                <div className="net-member-ports">
                  <span className="muted small">Exposed</span>
                  <MemberPorts member={m} network={n.id} onChanged={network.reload} />
                </div>
                <Button size="sm" variant="ghost" className="net-member-out" onClick={() => removeMember(m)} aria-label={`Take ${m.ref} out`}>
                  Take out
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="settings-section stack-sm" aria-labelledby="net-paths-title">
        <header className="card-head">
          <div>
            <h2 id="net-paths-title" className="section-title">
              Paths
            </h2>
            <p className="muted small">How each pair that has talked reaches the other: directly, where both providers share a private network, or relayed through Hangar's gateway. Encrypted end to end either way.</p>
          </div>
        </header>
        <Pairs network={n} pairs={n.pairs ?? []} now={now} />
      </section>
      {confirmDialog}
    </div>
  );
}

function Pairs({ network, pairs, now }: { network: Network; pairs: NetworkPair[]; now: number }) {
  if (!pairs.length) return <p className="muted small">No pair has talked yet. Paths show up once one member connects to another.</p>;
  const name = (envId: string) => network.members.find((m) => m.envId === envId)?.ref ?? envId;
  return (
    <ul className="net-pairs">
      {pairs.map((p) => (
        <li key={`${p.from}>${p.to}`}>
          <span className="net-pair-ends">
            <span className="mono">{name(p.from)}</span>
            <span aria-label="to" className="muted">
              {" → "}
            </span>
            <span className="mono">{name(p.to)}</span>
          </span>
          <span className="net-pair-path">
            <Badge tone={p.path === "direct" ? "ok" : "neutral"}>{p.path === "direct" ? "Direct" : "Relayed"}</Badge>
            {p.latencyMs !== undefined && <span className="small">{Math.round(p.latencyMs)} ms</span>}
            <span className="muted small" title={absoluteTime(p.at)}>
              {relativeTime(p.at, now)}
            </span>
          </span>
          {p.reason && <span className="muted small net-pair-why">{p.reason}</span>}
        </li>
      ))}
    </ul>
  );
}

/** A member's ports exposed to this network (not to its other networks), each removable, and one more to add. */
function MemberPorts({ member, network, onChanged }: { member: NetworkMember; network: string; onChanged: () => void }) {
  const id = useId();
  const [adding, setAdding] = useState(false);
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const valid = /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const change = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="net-ports">
      {member.ports.map((p) => (
        <span key={p} className="label-chip net-port">
          <span className="mono">{p}</span>
          <button type="button" className="chip-x" aria-label={`Stop exposing ${p} on ${member.ref}`} disabled={busy} onClick={() => void change(() => api.environments.unexposeFromNetworks(member.envId, p, network))}>
            ×
          </button>
        </span>
      ))}
      {adding ? (
        <form
          className="net-port-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) void change(async () => (await api.environments.exposeToNetworks(member.envId, Number(port), network), setPort(""), setAdding(false)));
          }}
        >
          <label className="sr-only" htmlFor={`${id}-p`}>
            Port to expose on {member.ref}
          </label>
          <input
            id={`${id}-p`}
            className="input input-sm mono"
            inputMode="numeric"
            value={port}
            autoFocus
            placeholder="5432"
            onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))}
            onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), setAdding(false))}
          />
          <Button size="sm" type="submit" busy={busy} disabled={!valid}>
            Expose
          </Button>
        </form>
      ) : (
        <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(true)} aria-label={`Expose a port on ${member.ref}`}>
          {member.ports.length ? "" : "Expose a port"}
        </Button>
      )}
    </div>
  );
}

function AddMember({ reference, onAdded }: { reference: string; onAdded: () => void }) {
  const id = useId();
  const [env, setEnv] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const mine = useResource(() => api.environments.list({ limit: 100 }), []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.networks.addMember(reference, env.trim());
      setEnv("");
      onAdded();
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="stack-xs">
      <div className="net-add-form">
        <Field label="Add an environment" htmlFor={`${id}-e`}>
          <TextInput id={`${id}-e`} className="mono" list={`${id}-envs`} autoCapitalize="off" spellCheck={false} placeholder="api, or owner/name" value={env} onChange={(e) => (setEnv(e.target.value), setError(undefined))} invalid={!!error} />
        </Field>
        <datalist id={`${id}-envs`}>
          {(mine.data?.items ?? []).map((e) => (
            <option key={e.envId} value={e.name} />
          ))}
        </datalist>
        <Button type="submit" busy={busy} disabled={!env.trim()}>
          Add
        </Button>
      </div>
      {error && (
        <Callout tone="bad" title="Not added">
          {describeError(error)}
        </Callout>
      )}
    </form>
  );
}
