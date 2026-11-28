import type { TemplateView } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Button, Empty, ErrorState, Loading, PageHeader, useConfirm, useToast } from "../components/ui.tsx";

export function TemplatesPage() {
  const list = useResource(() => api.templates.list(), []);
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const now = useNow(60_000);
  const own = (list.data ?? []).filter((t) => t.scope === "user");
  const shared = (list.data ?? []).filter((t) => t.scope === "shared");

  const remove = async (t: TemplateView) => {
    const ok = await confirm(
      `Delete ${t.name}?`,
      <p>
        Environments already created from it keep running.{" "}
        {t.visibility === "public" ? "It disappears from the catalog; copies other people made are unaffected." : ""}
      </p>,
    );
    if (!ok) return;
    try {
      await api.templates.remove(t.name);
      list.set((all = []) => all.filter((x) => x.ref !== t.ref));
      toast.ok(`Deleted ${t.name}`);
    } catch (error) {
      toast.error(error);
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="Templates"
        description={
          <>
            Reusable <code>devcontainer.json</code> partials: image, resources, agents, MCP servers, skills and secrets. Every environment starts from one.
          </>
        }
        actions={
          <Button variant="primary" icon="plus" onClick={() => navigate("/templates/new")}>
            New template
          </Button>
        }
      />
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : (
        <>
          <section className="stack-sm" aria-labelledby="own-templates">
            <h2 className="section-title" id="own-templates">
              Yours
            </h2>
            {own.length === 0 ? (
              <Empty
                title="You have no templates"
                action={
                  <div className="row-gap">
                    <Button variant="primary" icon="plus" onClick={() => navigate("/templates/new")}>
                      New template
                    </Button>
                    <Link className="btn btn-secondary" href="/catalog">
                      Browse the catalog
                    </Link>
                  </div>
                }
              >
                <p>The builder writes the devcontainer.json as you fill in the form. Or copy a shared template below and change what you need.</p>
              </Empty>
            ) : (
              <TemplateTable items={own} now={now} onDelete={remove} />
            )}
          </section>
          {shared.length > 0 && (
            <section className="stack-sm" aria-labelledby="shared-templates">
              <h2 className="section-title" id="shared-templates">
                Shared by your operator
              </h2>
              <TemplateTable items={shared} now={now} />
            </section>
          )}
        </>
      )}
      {confirmDialog}
    </div>
  );
}

function TemplateTable({ items, now, onDelete }: { items: TemplateView[]; now: number; onDelete?: (t: TemplateView) => void }) {
  const own = !!onDelete;
  return (
    <div className="table-wrap">
      <table className="table template-table">
        <colgroup>
          <col />
          <col className="hide-md col-tags" />
          <col className="hide-sm col-visibility" />
          <col className="hide-sm col-uses" />
          <col className="hide-md col-updated" />
          <col className="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Template</th>
            <th scope="col" className="hide-md">
              Tags
            </th>
            <th scope="col" className="hide-sm">
              Visibility
            </th>
            <th scope="col" className="hide-sm num">
              Uses
            </th>
            <th scope="col" className="hide-md">
              Updated
            </th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => (
            <tr key={t.ref}>
              <td>
                {own ? (
                  <Link href={`/templates/${encodeURIComponent(t.name)}`} className="cell-main mono">
                    {t.ref}
                  </Link>
                ) : (
                  <span className="cell-main mono">{t.ref}</span>
                )}
                <div className="cell-sub">{t.description ?? "No description"}</div>
              </td>
              <td className="hide-md tag-list">{t.tags.length ? t.tags.join(", ") : "—"}</td>
              <td className="hide-sm">
                {!own ? (
                  <span className="visibility-cell" title="Shared by your operator with everyone">
                    <Icon name="globe" size={13} /> Everyone
                  </span>
                ) : t.visibility === "public" ? (
                    <span className="visibility-cell" title="Listed in the catalog">
                      <Icon name="globe" size={13} /> Public
                    </span>
                  ) : (
                    <span className="visibility-cell" title="Only you can see it">
                      <Icon name="lock" size={13} /> Private
                  </span>
                )}
              </td>
              <td className="hide-sm num">{t.uses.toLocaleString()}</td>
              <td className="hide-md nowrap muted" title={t.updatedAt}>
                {t.updatedAt ? relativeTime(t.updatedAt, now) : "—"}
              </td>
              <td className="row-actions">
                <div className="actions">
                  <Link className="btn btn-sm btn-secondary" href={`/environments?new=1&template=${encodeURIComponent(t.ref)}`}>
                    Use
                  </Link>
                  {own ? (
                    <>
                      <Link className="btn btn-sm btn-ghost hide-sm" href={`/templates/${encodeURIComponent(t.name)}`}>
                        Edit
                      </Link>
                      <Button size="sm" variant="ghost" icon="trash" aria-label={`Delete ${t.name}`} title="Delete" onClick={() => onDelete(t)} />
                    </>
                  ) : (
                    <Link className="btn btn-sm btn-ghost" href={`/templates/new?from=${encodeURIComponent(t.ref)}`}>
                      Copy and edit
                    </Link>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
