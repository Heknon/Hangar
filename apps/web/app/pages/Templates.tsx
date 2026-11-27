import type { TemplateView } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Badge, Button, Empty, ErrorState, Loading, PageHeader, useConfirm, useToast } from "../components/ui.tsx";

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
        description="devcontainer.json partials: an image, resources, agents, MCP servers and skills, reusable for every environment."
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
          <section className="stack-sm">
            <h2 className="section-title">Your templates</h2>
            {own.length === 0 ? (
              <Empty
                icon="templates"
                title="No templates of your own yet"
                action={
                  <div className="row-gap">
                    <Button variant="primary" icon="plus" onClick={() => navigate("/templates/new")}>
                      Build one
                    </Button>
                    <Link className="btn btn-secondary" href="/catalog">
                      Browse the catalog
                    </Link>
                  </div>
                }
              >
                <p>The builder writes the devcontainer.json for you. Start from scratch, or copy a shared or public template and adjust it.</p>
              </Empty>
            ) : (
              <div className="card-grid">
                {own.map((t) => (
                  <TemplateCard key={t.ref} t={t} now={now} onDelete={() => remove(t)} />
                ))}
              </div>
            )}
          </section>
          {shared.length > 0 && (
            <section className="stack-sm">
              <h2 className="section-title">Shared by your operator</h2>
              <div className="card-grid">
                {shared.map((t) => (
                  <TemplateCard key={t.ref} t={t} now={now} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
      {confirmDialog}
    </div>
  );
}

function TemplateCard({ t, now, onDelete }: { t: TemplateView; now: number; onDelete?: () => void }) {
  const editable = t.scope === "user";
  return (
    <article className="card tcard">
      <header className="tcard-head">
        <h3>
          {editable ? (
            <Link href={`/templates/${encodeURIComponent(t.name)}`}>{t.name}</Link>
          ) : (
            <span>{t.name}</span>
          )}
        </h3>
        {t.scope === "shared" ? (
          <Badge tone="accent">shared</Badge>
        ) : t.visibility === "public" ? (
          <Badge tone="ok" title="Listed in the catalog">
            <Icon name="globe" size={11} /> public
          </Badge>
        ) : (
          <Badge tone="muted">
            <Icon name="lock" size={11} /> private
          </Badge>
        )}
      </header>
      <p className="tcard-desc">{t.description ?? <span className="muted">No description</span>}</p>
      {t.tags.length > 0 && (
        <div className="tags">
          {t.tags.map((tag) => (
            <span key={tag} className="tag">
              {tag}
            </span>
          ))}
        </div>
      )}
      <footer className="tcard-foot">
        <span className="muted small">
          <span className="mono">{t.ref}</span> · {t.uses} {t.uses === 1 ? "use" : "uses"}
          {t.updatedAt && <> · updated {relativeTime(t.updatedAt, now)}</>}
        </span>
        <div className="actions">
          <Link className="btn btn-sm btn-secondary" href={`/environments?new=1&template=${encodeURIComponent(t.ref)}`}>
            <Icon name="play" size={14} /> Use
          </Link>
          {editable ? (
            <>
              <Link className="btn btn-sm btn-ghost" href={`/templates/${encodeURIComponent(t.name)}`}>
                <Icon name="edit" size={14} /> Edit
              </Link>
              <Button size="sm" variant="ghost" icon="trash" aria-label={`Delete ${t.name}`} onClick={onDelete} />
            </>
          ) : (
            <Link className="btn btn-sm btn-ghost" href={`/templates/new?from=${encodeURIComponent(t.ref)}`}>
              <Icon name="copy" size={14} /> Copy and edit
            </Link>
          )}
        </div>
      </footer>
    </article>
  );
}
