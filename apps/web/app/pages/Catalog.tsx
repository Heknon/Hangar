import { useMemo, useState } from "react";
import type { TemplateView } from "@hangar/protocol";
import { api, isApiError } from "../lib/api.ts";
import { useDebounced, useResource } from "../lib/hooks.ts";
import { slugify } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { JsonEditor } from "../components/JsonEditor.tsx";
import { Button, Callout, Dialog, Empty, ErrorState, Field, Loading, PageHeader, TextInput, useToast } from "../components/ui.tsx";

export function CatalogPage({ selected }: { selected?: string }) {
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const query = useDebounced(q.trim(), 250);
  const list = useResource(() => api.catalog.list(query, tag), [query, tag]);
  const all = useResource(() => api.catalog.list(), []);
  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of all.data ?? []) for (const tg of t.tags) counts.set(tg, (counts.get(tg) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t]) => t);
  }, [all.data]);
  const [copying, setCopying] = useState<TemplateView>();
  const preview = selected ? (list.data ?? all.data)?.find((t) => t.ref === selected) : undefined;

  return (
    <div className="page">
      <PageHeader title="Catalog" description="Templates people on this Hangar made public. Start an environment from one as is, or copy it to your templates and change it." />
      <div className="catalog-bar">
        <div className="search">
          <Icon name="search" size={16} />
          <input className="input" type="search" placeholder="Search by name, author or tag" aria-label="Search the catalog" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="tag-filter" role="group" aria-label="Filter by tag">
          {tags.length > 0 && <span className="tag-filter-label">Tags</span>}
          {tags.map((t) => (
            <button key={t} type="button" className={`chip-button${tag === t ? " on" : ""}`} aria-pressed={tag === t} onClick={() => setTag(tag === t ? "" : t)}>
              {t}
            </button>
          ))}
        </div>
      </div>
      {list.error !== undefined && !list.data ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <Empty
          title={q || tag ? `Nothing matches ${[q && `"${q}"`, tag && `tag ${tag}`].filter(Boolean).join(" and ")}` : "Nobody has published a template yet"}
          action={
            tag ? (
              <Button size="sm" onClick={() => setTag("")}>
                Clear the tag filter
              </Button>
            ) : undefined
          }
        >
          {q || tag ? (
            <p>Search matches names, authors and tags.</p>
          ) : (
            <p>
              Publish one of your <Link href="/templates">templates</Link> by setting its visibility to public, and it shows up here for everyone.
            </p>
          )}
        </Empty>
      ) : (
        <div className="table-wrap" aria-live="polite">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Template</th>
                <th scope="col" className="hide-md">
                  Tags
                </th>
                <th scope="col" className="hide-sm num">
                  Uses
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((t) => {
                const href = `/catalog/${t.ref.split("/").map(encodeURIComponent).join("/")}`;
                return (
                  <tr key={t.ref}>
                    <td>
                      <Link href={href} className="cell-main mono">
                        {t.ref}
                      </Link>
                      <div className="cell-sub">{t.description ?? "No description"}</div>
                    </td>
                    <td className="hide-md">
                      <div className="tags">
                        {t.tags.map((tg) => (
                          <button key={tg} type="button" className="tag tag-button" onClick={() => setTag(tg)} aria-label={`Filter by tag ${tg}`}>
                            {tg}
                          </button>
                        ))}
                      </div>
                    </td>
                    <td className="hide-sm num" title="Environments created from it">
                      {t.uses.toLocaleString()}
                    </td>
                    <td className="row-actions">
                      <div className="actions">
                        <Button size="sm" variant="ghost" className="hide-sm" onClick={() => setCopying(t)}>
                          Copy
                        </Button>
                        <Button size="sm" onClick={() => navigate(`/environments?new=1&template=${encodeURIComponent(t.ref)}`)}>
                          Use
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Dialog
        open={!!selected}
        onClose={() => navigate("/catalog")}
        title={<span className="mono">{preview ? preview.ref : selected}</span>}
        description={preview?.description}
        size="lg"
        footer={
          preview && (
            <>
              <Button onClick={() => setCopying(preview)}>Copy to my templates</Button>
              <Button variant="primary" onClick={() => navigate(`/environments?new=1&template=${encodeURIComponent(preview.ref)}`)}>
                Use this template
              </Button>
            </>
          )
        }
      >
        {preview ? (
          <div className="stack-sm">
            <p className="muted small">
              By <span className="mono">{preview.author}</span> · used by {preview.uses.toLocaleString()} environments · {preview.tags.join(", ")}
            </p>
            <JsonEditor value={preview.source} readOnly label={`${preview.ref} source`} minLines={12} />
          </div>
        ) : list.data || all.data ? (
          <Callout tone="warn" title="Not in the catalog">
            It may have been unpublished.
          </Callout>
        ) : (
          <Loading />
        )}
      </Dialog>
      <CopyDialog template={copying} onClose={() => setCopying(undefined)} />
    </div>
  );
}

function CopyDialog({ template, onClose }: { template: TemplateView | undefined; onClose: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useToast();
  const [forRef, setForRef] = useState<string>();
  if (template && forRef !== template.ref) {
    setForRef(template.ref);
    setName(template.name);
    setError(undefined);
  }
  const submit = async () => {
    if (!template) return;
    setBusy(true);
    setError(undefined);
    try {
      const copy = await api.catalog.copy(template.ref, slugify(name) || undefined);
      toast.ok(`Copied to ${copy.ref}`);
      onClose();
      navigate(`/templates/${encodeURIComponent(copy.name)}`);
    } catch (e) {
      setError(isApiError(e) && e.code === "conflict" ? `You already have a template named ${slugify(name)}. Pick another name.` : String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!template}
      onClose={onClose}
      title="Copy to my templates"
      description={template && <>An independent, private copy of <code>{template.ref}</code>. It won't follow later changes by {template.author}.</>}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={submit}>
            Copy
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" htmlFor="copy-name" error={error} hint="lowercase letters, digits and dashes">
          <TextInput id="copy-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus spellCheck={false} />
        </Field>
      </form>
    </Dialog>
  );
}

