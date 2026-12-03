import { useState, type FormEvent } from "react";
import { CONTROL_PORT, type ExposedPort, type PreviewLink } from "@hangar/protocol";
import { api, describeError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Badge, Button, CopyButton, ErrorState, Loading, OverflowMenu, Select, TextInput, useConfirm, useToast } from "./ui.tsx";
import { Icon } from "./icons.tsx";

/** How long a share link may be asked for here; the broker's policy may cap it lower and says so. */
const LINK_DURATIONS = [
  { value: "1h", label: "1 hour" },
  { value: "8h", label: "8 hours" },
  { value: "24h", label: "24 hours" },
];

/** The console's own address for a preview: it gets a fresh token for whoever is signed in, then goes there. */
export const openHref = (envId: string, port: number) => `/open/${encodeURIComponent(envId)}/p${port}`;

/**
 * The environment's exposed ports and their previews (next.md section 4): open one, copy its address, share it
 * for a while with a link, or stop exposing it. `active` is false while the environment cannot serve (paused).
 * `access` is the caller's role on a shared environment: a viewer sees the ports, and opens, exposes and shares
 * none of them (previews need the user role).
 */
export function PortsSection({ envId, name, active, access }: { envId: string; name: string; active: boolean; access?: "viewer" | "user" | "admin" | "owner" | undefined }) {
  const viewer = access === "viewer";
  const ports = useResource(() => api.ports.list(envId), [envId]);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [adding, setAdding] = useState("");
  const [addError, setAddError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  /** The port whose share-link form is open, and the link just made (its secret is shown this once). */
  const [sharing, setSharing] = useState<number | undefined>();
  const [made, setMade] = useState<PreviewLink | undefined>();

  const run = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await work();
      ports.reload();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
    }
  };

  const expose = async (event: FormEvent) => {
    event.preventDefault();
    const port = Number(adding);
    if (!/^\d+$/.test(adding.trim()) || port < 1 || port > 65_535) return setAddError("A port is a number from 1 to 65535.");
    if (port === CONTROL_PORT) return setAddError(`Port ${CONTROL_PORT} is Hangar's own (the control runtime). Expose the port your app listens on.`);
    setAddError(undefined);
    setBusy("add");
    try {
      await api.ports.expose(envId, port);
      setAdding("");
      ports.reload();
    } catch (error) {
      setAddError(describeError(error));
    } finally {
      setBusy(undefined);
    }
  };

  const close = async (port: ExposedPort) => {
    const ok = await confirm(
      `Stop exposing port ${port.port}?`,
      <p>Its preview stops answering{port.links.length ? " and its share links stop working" : ""}. The app on the port keeps running.</p>,
      "Stop exposing",
    );
    if (ok) await run(`close-${port.port}`, () => api.ports.close(envId, port.port));
  };

  const makePrivate = (port: ExposedPort) => run(`private-${port.port}`, () => api.ports.expose(envId, port.port, "private"));

  return (
    <section className="stack-sm" aria-labelledby="ports-title">
      <div className="section-head">
        <h3 className="section-title" id="ports-title">
          Ports
        </h3>
        <span className="muted small">Web apps running inside, previewed through Hangar</span>
      </div>
      {ports.error !== undefined && !ports.data ? (
        <ErrorState error={ports.error} onRetry={ports.reload} />
      ) : !ports.data ? (
        <Loading label="Loading ports" />
      ) : (
        <>
          {viewer && <p className="muted small">You have viewer access: opening a preview needs the user role, which its owner can give you.</p>}
          {!viewer && !active && ports.data.length > 0 && <p className="muted small">The environment is not running: resume it to open its previews.</p>}
          {ports.data.length === 0 ? (
            <p className="muted small">No ports exposed yet. Start a web app in the environment, then expose its port below to open it in your browser.</p>
          ) : (
            <ul className="port-list">
              {ports.data.map((port) => (
                <li key={port.port}>
                  <div className="port-row">
                    <span className="port-number mono">{port.port}</span>
                    <span className="port-who">
                      <Badge tone={port.visibility === "link" ? "warn" : "neutral"}>{port.visibility === "link" ? "shared by link" : "private"}</Badge>
                      {port.source === "forwardPorts" && <span className="muted small"> from forwardPorts</span>}
                    </span>
                    {!viewer && (
                      <span className="port-actions">
                        {active ? (
                          <a className="btn btn-secondary btn-sm" href={openHref(envId, port.port)} target="_blank" rel="noopener noreferrer">
                            Open <Icon name="external" size={14} />
                          </a>
                        ) : (
                          <Button size="sm" disabled title="Resume the environment to open its previews">
                            Open
                          </Button>
                        )}
                        <CopyButton value={port.url} label="Copy URL" />
                        <OverflowMenu
                          label={`More for port ${port.port}`}
                          actions={[
                            { label: "Share a link…", hint: "Anyone with it can open the preview until it expires", onSelect: () => (setMade(undefined), setSharing(port.port)) },
                            ...(port.visibility === "link" ? [{ label: "Make private", hint: "Its share links stop working", onSelect: () => void makePrivate(port) }] : []),
                            { label: "Stop exposing", danger: true, onSelect: () => void close(port) },
                          ]}
                        />
                      </span>
                    )}
                  </div>
                  {port.links.length > 0 && <LinkLine port={port} />}
                  {sharing === port.port && (
                    <ShareLink
                      envId={envId}
                      port={port}
                      made={made}
                      onMade={(link) => (setMade(link), ports.reload())}
                      onDone={() => (setSharing(undefined), setMade(undefined))}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {!viewer && (
            <form className="port-add" onSubmit={expose} noValidate>
              <label className="field-label" htmlFor={`expose-${envId}`}>
                Expose a port
              </label>
              <div className="port-add-row">
                <TextInput
                  id={`expose-${envId}`}
                  inputMode="numeric"
                  placeholder="3000"
                  value={adding}
                  onChange={(event) => (setAdding(event.target.value), setAddError(undefined))}
                  invalid={!!addError}
                  aria-describedby={`expose-${envId}-hint`}
                  className="port-input"
                />
                <Button type="submit" busy={busy === "add"} disabled={!adding.trim()}>
                  Expose
                </Button>
              </div>
              <p className={addError ? "field-error" : "field-hint"} id={`expose-${envId}-hint`} role={addError ? "alert" : undefined}>
                {addError ?? (
                  <>
                    Only people who may connect to {name} can open it. The app must listen on 127.0.0.1 or 0.0.0.0. From a terminal: <code>hangar port forward {name} &lt;port&gt;</code>.
                  </>
                )}
              </p>
            </form>
          )}
        </>
      )}
      {confirmDialog}
    </section>
  );
}

function LinkLine({ port }: { port: ExposedPort }) {
  const now = useNow(30_000);
  const last = port.links.reduce((latest, link) => (link.expiresAt > latest ? link.expiresAt : latest), port.links[0]!.expiresAt);
  const count = port.links.length;
  const ends = <span title={absoluteTime(last)}>{relativeTime(last, now)}</span>;
  return (
    <p className="muted small port-links">
      {count === 1 ? <>1 share link works; it ends {ends}.</> : <>{count} share links work; the last ends {ends}.</>}
    </p>
  );
}

/** Make a share link in place: how long it lasts, then the link itself with a copy button. */
function ShareLink({ envId, port, made, onMade, onDone }: { envId: string; port: ExposedPort; made: PreviewLink | undefined; onMade: (link: PreviewLink) => void; onDone: () => void }) {
  const [duration, setDuration] = useState("1h");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const toast = useToast();
  const revoke = async () => {
    try {
      const { revoked } = await api.ports.revokeLinks(envId, port.port);
      toast.info(revoked === 1 ? "The share link no longer works." : `${revoked} share links no longer work.`);
      onDone();
    } catch (cause) {
      toast.error(cause);
    }
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      // A private port is opened to links first: that is what sharing it means.
      if (port.visibility !== "link") await api.ports.expose(envId, port.port, "link");
      onMade(await api.ports.link(envId, port.port, duration));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  if (made) {
    return (
      <div className="port-share">
        <p className="small">
          Anyone with this link can open port {port.port}; it ends <span title={absoluteTime(made.expiresAt)}>{relativeTime(made.expiresAt)}</span>. Copy it now: it is not shown again.
        </p>
        <div className="port-share-link">
          <code className="endpoint-value">{made.url}</code>
          <CopyButton value={made.url} label="Copy link" variant="secondary" />
        </div>
        <div className="port-share-actions">
          <Button size="sm" variant="ghost" onClick={onDone}>
            Done
          </Button>
          <Button size="sm" variant="ghost" onClick={revoke}>
            Revoke share links
          </Button>
        </div>
      </div>
    );
  }
  return (
    <form className="port-share" onSubmit={create}>
      <label className="field-label" htmlFor={`share-${port.port}`}>
        Share port {port.port} by link for
      </label>
      <div className="port-add-row">
        <Select id={`share-${port.port}`} value={duration} onChange={(event) => setDuration(event.target.value)}>
          {LINK_DURATIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <Button type="submit" busy={busy}>
          Create link
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="field-hint">Anyone with the link gets in, without signing in, until it expires or you revoke it.</p>
      )}
    </form>
  );
}
