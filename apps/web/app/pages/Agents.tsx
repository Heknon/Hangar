import { useState } from "react";
import type { AgentEnrollment, AgentView } from "@islet/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Badge, Button, Callout, CodeBlock, Dialog, Empty, ErrorState, Loading, PageHeader, useConfirm, useToast } from "../components/ui.tsx";

/**
 * Agents: the processes you run that hold your provider credentials and connect out to Islet. Adding one shows the
 * command that starts it, with a one-time token; this page never asks for a credential.
 */
export function AgentsPage() {
  const list = useResource(() => api.agents.list(), []);
  const toast = useToast();
  const now = useNow(15_000);
  const [enrollment, setEnrollment] = useState<AgentEnrollment>();
  const [adding, setAdding] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  const add = async () => {
    setAdding(true);
    try {
      setEnrollment(await api.agents.enroll());
    } catch (error) {
      toast.error(error);
    } finally {
      setAdding(false);
    }
  };
  const revoke = async (agent: AgentView) => {
    if (
      !(await confirm(
        `Revoke ${agent.name}?`,
        <p>
          Its credential stops working now, calls waiting for it fail, and its gateway is unregistered. Environments on {agent.providers.map((p) => p.name).join(", ") || "its providers"} stay listed; nothing on your
          side is deleted.
        </p>,
        "Revoke",
      ))
    )
      return;
    try {
      await api.agents.revoke(agent.id);
      list.set((all = []) => all.filter((each) => each.id !== agent.id));
      toast.ok(`Revoked ${agent.name}`);
    } catch (error) {
      toast.error(error);
    }
  };
  const close = () => {
    setEnrollment(undefined);
    list.reload();
  };

  const addButton = (
    <Button variant="primary" icon="plus" busy={adding} onClick={add}>
      Add agent
    </Button>
  );
  return (
    <div className="page">
      <PageHeader title="Agents" description="Agents run your providers where your credentials are and connect out to Islet. Shells, ports and SSH go to their gateways." actions={addButton} />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="No agents" action={addButton}>
          <p>
            Start <code>islet agent</code> on a laptop, a server or in your cluster, with your providers in its <code>agent.yaml</code>. Their credentials stay there.
          </p>
        </Empty>
      ) : (
        <AgentTable agents={list.data} now={now} onRevoke={revoke} />
      )}
      <Dialog
        open={!!enrollment}
        onClose={close}
        title="Start an agent"
        description="Run this where your provider credentials are: a laptop, a server, or a pod in your cluster."
        size="md"
        footer={
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        }
      >
        {enrollment && <EnrollmentShown enrollment={enrollment} />}
      </Dialog>
      {confirmDialog}
    </div>
  );
}

/** Each agent: whether it polls, what it runs, where its gateway is, what waits for it. Never a credential. */
export function AgentTable({ agents, now, onRevoke }: { agents: AgentView[]; now: number; onRevoke: (agent: AgentView) => void }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">State</th>
            <th scope="col" className="hide-sm">
              Providers
            </th>
            <th scope="col" className="hide-md">
              Gateway
            </th>
            <th scope="col" className="hide-xl num">
              Queued
            </th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => (
            <tr key={agent.id}>
              <td>
                <span className="cell-main mono">{agent.name}</span>
                <div className="cell-sub mono">
                  {agent.id}
                  {agent.version ? ` · ${agent.version}` : ""}
                </div>
              </td>
              <td className="nowrap">
                <Badge tone={agent.online ? "ok" : "warn"}>{agent.online ? "Online" : "Offline"}</Badge>
                <div className="cell-sub" title={agent.lastSeenAt ? absoluteTime(agent.lastSeenAt) : undefined}>
                  {agent.lastSeenAt ? `seen ${relativeTime(agent.lastSeenAt, now)}` : "never seen"}
                </div>
              </td>
              <td className="hide-sm mono small">{agent.providers.length ? agent.providers.map((p) => `${p.name} (${p.kind})`).join(", ") : <span className="muted">none</span>}</td>
              <td className="hide-md mono small">{agent.gatewayUrl ?? <span className="muted">none</span>}</td>
              <td className="hide-xl num">{agent.queued}</td>
              <td className="row-actions">
                <Button size="sm" variant="ghost" icon="trash" aria-label={`Revoke ${agent.name}`} title="Revoke" onClick={() => onRevoke(agent)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The command that starts an agent, with its one-time token: the only thing "Add agent" shows. */
export function EnrollmentShown({ enrollment }: { enrollment: AgentEnrollment }) {
  return (
    <div className="stack-sm">
      <CodeBlock code={enrollment.command} label="Copy command" wrap />
      <p className="small">
        Add <code>--config agent.yaml</code> to give it your providers, as <code>broker.yaml</code> declares them; see <a href="/docs/agent">the agent guide</a>.
      </p>
      <Callout tone="warn">The token in this command works once, until {absoluteTime(enrollment.expiresAt)}. Islet does not show it again.</Callout>
    </div>
  );
}
