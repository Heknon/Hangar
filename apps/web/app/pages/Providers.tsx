import type { ProviderKindView, ProviderTestResult, ProviderView } from "@islet/protocol";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Button, Empty, ErrorState, Loading, PageHeader, useConfirm, useToast } from "../components/ui.tsx";

/** A kind's label, from the kinds the broker offers (a shared provider's kind is the operator's). */
export function kindLabel(kind: string, kinds: readonly ProviderKindView[] | undefined): string {
  if (kind === "operator") return "Operator";
  if (kind === "agent") return "On an agent";
  return kinds?.find((k) => k.kind === kind)?.label ?? kind;
}

/**
 * Where a user provider runs environments, in a word: the value of its kind's first required setting that is
 * not a URL or a credential (a Kubernetes namespace, a cloud's region).
 */
export function providerWhere(view: ProviderView, kinds: readonly ProviderKindView[] | undefined): string | undefined {
  const field = kinds?.find((k) => k.kind === view.kind)?.fields.find((f) => f.required && f.type === "text" && !f.key.startsWith("auth."));
  const value = field ? view[field.key] : undefined;
  return typeof value === "string" ? value : undefined;
}

export function TestSummary({ test, now }: { test: ProviderTestResult | undefined; now: number }) {
  if (!test) return <span className="muted small">Not tested</span>;
  const failed = test.checks.filter((c) => !c.ok);
  return (
    <span className={`test-summary ${test.ok ? "text-ok" : "text-bad"}`} title={absoluteTime(test.testedAt)}>
      <Icon name={test.ok ? "check" : "alert"} size={14} />
      {test.ok ? "Passed" : `${failed[0]?.name ?? "Failed"}`}
      <span className="muted small"> · {relativeTime(test.testedAt, now)}</span>
    </span>
  );
}

export function ProvidersPage() {
  const list = useResource(() => api.providers.list(), []);
  // Labels and the "where" column come from the kinds' own descriptions; without them, the raw names show.
  const kinds = useResource(() => api.providers.kinds().catch(() => []), []);
  const toast = useToast();
  const now = useNow(60_000);
  const [testing, setTesting] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();

  const test = async (p: ProviderView) => {
    setTesting(p.name);
    try {
      const result = await api.providers.testSaved(p.name);
      list.set((all = []) => all.map((x) => (x.name === p.name ? { ...x, lastTest: result } : x)));
      if (result.ok) toast.ok(`${p.name}: all checks passed`);
      else toast.error(new Error(`${p.name}: ${result.checks.find((c) => !c.ok)?.message ?? "a check failed"}`));
    } catch (error) {
      toast.error(error);
    } finally {
      setTesting(undefined);
    }
  };
  const remove = async (p: ProviderView) => {
    if (!(await confirm(`Remove ${p.name}?`, <p>Islet forgets the cluster and its credentials. Nothing on the cluster is deleted.{p.environments ? ` It still runs ${p.environments} environment${p.environments === 1 ? "" : "s"}; delete those first.` : ""}</p>, "Remove"))) return;
    try {
      await api.providers.remove(p.name);
      list.set((all = []) => all.filter((x) => x.name !== p.name));
      toast.ok(`Removed ${p.name}`);
    } catch (error) {
      toast.error(error);
    }
  };

  const own = (list.data ?? []).filter((p) => p.scope === "user");
  return (
    <div className="page">
      <PageHeader
        title="Providers"
        description={`Where environments run: ${kinds.data?.length ? `${kinds.data.map((k) => k.label).join(", ").replace(/, ([^,]*)$/, " or $1")}, added with your own credentials` : "your own, added with its credentials"}, or one your operator shares.`}
        actions={
          <Button variant="primary" icon="plus" onClick={() => navigate("/providers/new")}>
            Add provider
          </Button>
        }
      />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty title="No providers" action={<Button variant="primary" icon="plus" onClick={() => navigate("/providers/new")}>Add provider</Button>}>
          <p>Add one with credentials of its own: the form shows how to create them, and Islet tests the connection before saving.</p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Provider</th>
                <th scope="col" className="hide-sm">
                  Kind
                </th>
                <th scope="col" className="hide-md">
                  Where
                </th>
                <th scope="col" className="hide-xl num">
                  Environments
                </th>
                <th scope="col" className="hide-sm">
                  Last test
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((p) => (
                <tr key={p.name}>
                  <td>
                    {p.scope === "user" && p.kind !== "agent" ? (
                      <Link href={`/providers/${encodeURIComponent(p.name)}`} className="cell-main mono">
                        {p.name}
                      </Link>
                    ) : (
                      <span className="cell-main mono">{p.name}</span>
                    )}
                    <div className="cell-sub">
                      {p.scope === "shared" ? "Shared by your operator" : p.description ?? ""}
                      {p.scope === "shared" && p.description ? ` · ${p.description}` : ""}
                    </div>
                    <div className="show-sm cell-sub">
                      <TestSummary test={p.lastTest} now={now} />
                    </div>
                  </td>
                  <td className="hide-sm nowrap">
                    <span className={p.kind === "operator" ? "muted" : undefined}>{kindLabel(p.kind, kinds.data)}</span>
                  </td>
                  <td className="hide-md mono small nowrap">{providerWhere(p, kinds.data) ?? <span className="muted">—</span>}</td>
                  <td className="hide-xl num">{p.environments}</td>
                  <td className="hide-sm">
                    <TestSummary test={p.lastTest} now={now} />
                  </td>
                  <td className="row-actions">
                    <div className="actions">
                      {p.kind === "agent" ? (
                        <Link className="btn btn-sm btn-ghost" href="/agents">
                          Agents
                        </Link>
                      ) : (
                        <Button size="sm" busy={testing === p.name} onClick={() => test(p)} aria-label={`Test ${p.name}`}>
                          Test
                        </Button>
                      )}
                      {p.scope === "user" && p.kind !== "agent" && (
                        <>
                          <Link className="btn btn-sm btn-ghost btn-icon hide-sm" href={`/providers/${encodeURIComponent(p.name)}`} aria-label={`Edit ${p.name}`} title="Edit">
                            <Icon name="edit" size={14} />
                          </Link>
                          <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => remove(p)} />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.data && own.length === 0 && list.data.length > 0 && (
        <p className="muted small">
          Only shared providers so far. <Link href="/providers/new">Add your own</Link> to run environments with your own credentials.
        </p>
      )}
      {confirmDialog}
    </div>
  );
}
