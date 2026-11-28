import { useState } from "react";
import type { ZoneApproval } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";
import { Badge, Button, Empty, ErrorState, Loading, PageHeader, TextInput, useToast } from "../components/ui.tsx";
import { sizeText, ZONE_KIND_LABEL } from "../components/Zones.tsx";
import { repoName } from "./Environments.tsx";

const WHAT: Record<ZoneApproval["type"], string> = { create: "A new zone", resize: "More for a zone", extend: "More time for a zone" };

/** Zone requests past what policy grants without asking, for the people who decide. */
export function ApprovalsPage() {
  const approvals = useResource(() => api.approvals.list(), []);
  const items = approvals.data?.items ?? [];
  return (
    <div className="page">
      <PageHeader title="Approvals" description="Zone requests past what policy grants on its own." />
      {approvals.error !== undefined && !approvals.data ? (
        <ErrorState error={approvals.error} onRetry={approvals.reload} />
      ) : !approvals.data ? (
        <Loading label="Loading requests" />
      ) : items.length === 0 ? (
        <Empty icon="approvals" title="Nothing to decide">
          <p>{approvals.data.approver ? "When an agent asks for more than policy grants without asking, the request shows up here." : "You do not approve zone requests. Ask your operator if you should."}</p>
        </Empty>
      ) : (
        <div className="stack">
          {items.map((request) => (
            <ApprovalCard key={request.id} request={request} onDecided={approvals.reload} />
          ))}
        </div>
      )}
    </div>
  );
}

function ApprovalCard({ request, onDecided }: { request: ZoneApproval; onDecided: () => void }) {
  const toast = useToast();
  const now = useNow(15_000);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny">();
  const decide = async (approve: boolean) => {
    setBusy(approve ? "approve" : "deny");
    try {
      await api.approvals.decide(request.id, approve, note.trim() || undefined);
      toast.ok(approve ? "Approved" : "Denied");
      // The nav's count of waiting requests follows at once.
      window.dispatchEvent(new Event("hangar:approvals-changed"));
      onDecided();
    } catch (error) {
      toast.error(error);
    } finally {
      setBusy(undefined);
    }
  };
  const urgent = Date.parse(request.decideBy) - now < 60 * 60_000;
  return (
    <article className="approval-card card">
      <header className="approval-head">
        <div>
          <div className="approval-what">
            {WHAT[request.type]}
            {request.kind && <span className="muted approval-kind">: {ZONE_KIND_LABEL[request.kind] ?? request.kindDescription ?? request.kind}</span>}
          </div>
          <div className="muted small">
            for <strong>{request.owner}</strong> · <Link href={`/environments/${encodeURIComponent(request.envId)}`}>{request.repo ? repoName({ repo: { url: request.repo } }) : request.envId}</Link> · <span className="nowrap">rule {request.rule}</span>
          </div>
        </div>
        <Badge tone={urgent ? "warn" : "neutral"} title={`${absoluteTime(request.decideBy)}. Unanswered, the request lapses${request.type === "extend" ? " and the zone is released" : ""}.`}>
          Decide {relativeTime(request.decideBy, now)}
        </Badge>
      </header>
      <p className="approval-reason">“{request.reason}”</p>
      <dl className="facts approval-facts">
        <dt>Asks for</dt>
        <dd>
          {request.size ? sizeText(request.size) : request.until ? `until ${absoluteTime(request.until)}` : "more"}
          {Object.entries(request.options ?? {}).map(([k, v]) => ` · ${k} ${v}`)}
        </dd>
        <dt>Past policy</dt>
        <dd>
          <ul className="zone-why">
            {request.exceeds.split("; ").map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </dd>
      </dl>
      <footer className="approval-foot">
        <TextInput value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for them (optional)" aria-label="Note" />
        <div className="actions">
          <Button variant="ghost" busy={busy === "deny"} onClick={() => decide(false)}>
            Deny
          </Button>
          <Button variant="primary" icon="check" busy={busy === "approve"} onClick={() => decide(true)}>
            Approve
          </Button>
        </div>
      </footer>
    </article>
  );
}
