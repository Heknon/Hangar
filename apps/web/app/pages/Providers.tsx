import type { ProviderTestResult, ProviderView } from "@hangar/protocol";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Button, Empty, ErrorState, Loading, PageHeader, useConfirm, useToast } from "../components/ui.tsx";

export const KIND_LABEL: Record<ProviderView["kind"], string> = { kubernetes: "Kubernetes", openshift: "OpenShift", operator: "Operator" };

export function KindBadge({ kind }: { kind: ProviderView["kind"] }) {
  return <span className={kind === "operator" ? "muted" : undefined}>{KIND_LABEL[kind]}</span>;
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
    if (!(await confirm(`Remove ${p.name}?`, <p>Hangar forgets the cluster and its credentials. Nothing on the cluster is deleted.{p.environments ? ` It still runs ${p.environments} environment${p.environments === 1 ? "" : "s"}; delete those first.` : ""}</p>, "Remove"))) return;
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
        description="Where environments run: a Kubernetes or OpenShift namespace you add with your own credentials, or one your operator shares."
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
          <p>You need an API server URL, a namespace, and a service account token (or kubeconfig) with access to it. Hangar tests the connection before saving.</p>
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
                  Namespace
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
                    {p.scope === "user" ? (
                      <Link href={`/providers/${encodeURIComponent(p.name)}`} className="cell-main mono">
                        {p.name}
                      </Link>
                    ) : (
                      <span className="cell-main mono">{p.name}</span>
                    )}
                    <div className="cell-sub">
                      {p.scope === "shared" ? "Shared by your operator" : p.description ?? p.apiServer ?? ""}
                      {p.scope === "shared" && p.description ? ` · ${p.description}` : ""}
                    </div>
                    <div className="show-sm cell-sub">
                      <TestSummary test={p.lastTest} now={now} />
                    </div>
                  </td>
                  <td className="hide-sm nowrap">
                    <KindBadge kind={p.kind} />
                  </td>
                  <td className="hide-md mono small nowrap">{p.kind === "operator" ? <span className="muted">—</span> : p.namespace}</td>
                  <td className="hide-xl num">{p.environments}</td>
                  <td className="hide-sm">
                    <TestSummary test={p.lastTest} now={now} />
                  </td>
                  <td className="row-actions">
                    <div className="actions">
                      <Button size="sm" busy={testing === p.name} onClick={() => test(p)} aria-label={`Test ${p.name}`}>
                        Test
                      </Button>
                      {p.scope === "user" && (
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
          Only shared providers so far. <Link href="/providers/new">Add your own cluster</Link> to run environments in your namespace.
        </p>
      )}
      {confirmDialog}
    </div>
  );
}
