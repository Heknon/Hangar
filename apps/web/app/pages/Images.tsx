import { useId, useState, type FormEvent } from "react";
import type { ImageView } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Badge, Button, CopyButton, Dialog, Empty, ErrorState, Field, Loading, PageHeader, TextInput, useConfirm, useToast } from "../components/ui.tsx";

export function ImagesPage() {
  const list = useResource(() => api.images.list(), []);
  const [adding, setAdding] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const own = (list.data ?? []).filter((i) => i.scope === "user");
  const shared = (list.data ?? []).filter((i) => i.scope === "shared");

  const remove = async (image: ImageView) => {
    if (!(await confirm(`Remove ${image.label}?`, <p>It disappears from the builder's image picker. Templates that use <code>{image.ref}</code> keep working.</p>, "Remove"))) return;
    try {
      await api.images.remove(image.id);
      list.set((all = []) => all.filter((i) => i.id !== image.id));
      toast.ok(`Removed ${image.label}`);
    } catch (error) {
      toast.error(error);
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="Images"
        description="The base images the template builder offers. Any image with glibc and a POSIX shell works; Hangar adds the agent runtime when the environment starts."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
            Add image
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
            <h2 className="section-title">Yours</h2>
            {own.length === 0 ? (
              <Empty title="You haven't added any images" action={<Button onClick={() => setAdding(true)}>Add image</Button>}>
                <p>Add images you build yourself so they show up in the builder&apos;s picker. Your operator&apos;s policy still decides which registries are allowed.</p>
              </Empty>
            ) : (
              <ImageTable images={own} onRemove={remove} />
            )}
          </section>
          {shared.length > 0 && (
            <section className="stack-sm">
              <h2 className="section-title">Shared by your operator</h2>
              <ImageTable images={shared} />
            </section>
          )}
        </>
      )}
      <AddImageDialog
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={(image) => {
          list.set((all = []) => [...all, image]);
          toast.ok(`Added ${image.label}`);
          setAdding(false);
        }}
      />
      {confirmDialog}
    </div>
  );
}

function ImageTable({ images, onRemove }: { images: ImageView[]; onRemove?: (image: ImageView) => void }) {
  return (
    <div className="table-wrap">
      <table className="table images-table">
        <thead>
          <tr>
            <th scope="col">Image</th>
            <th scope="col" className="hide-sm">
              Default user
            </th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {images.map((image) => (
            <tr key={image.id}>
              <td>
                <div className="image-label">
                  <span className="cell-main">{image.label}</span>
                  {image.ref.includes("@sha256:") && (
                    <Badge tone="muted" title="Pinned to a digest: it can't change under you">
                      digest
                    </Badge>
                  )}
                </div>
                <div className="mono small image-ref" title={image.ref}>
                  {image.ref}
                </div>
                {image.description && <div className="cell-sub">{image.description}</div>}
              </td>
              <td className="hide-sm mono small nowrap">{image.defaultUser ?? <span className="muted">—</span>}</td>
              <td className="row-actions">
                <div className="actions">
                  <CopyButton value={image.ref} label="Copy ref" />
                  {onRemove && <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${image.label}`} onClick={() => onRemove(image)} />}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AddImageDialog({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: (image: ImageView) => void }) {
  const id = useId();
  const [form, setForm] = useState({ ref: "", label: "", description: "", defaultUser: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const image = await api.images.create({
        ref: form.ref.trim(),
        label: form.label.trim() || form.ref.trim().split("/").pop()!,
        ...(form.description.trim() ? { description: form.description.trim() } : {}),
        ...(form.defaultUser.trim() ? { defaultUser: form.defaultUser.trim() } : {}),
      });
      setForm({ ref: "", label: "", description: "", defaultUser: "" });
      onAdded(image);
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const err = (path: string) => (error?.path === path ? error.message : undefined);
  const floating = form.ref && !/[:@]/.test(form.ref.split("/").pop() ?? "") ? "No tag: the registry's default (often latest) moves. Pin a tag or digest." : undefined;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add an image"
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!form.ref.trim()} onClick={() => submit()}>
            Add image
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="stack-sm">
        <Field label="Reference" htmlFor={`${id}-ref`} error={err("ref")} hint={floating ?? "registry/repo:tag, or @sha256: to pin a digest"}>
          <TextInput id={`${id}-ref`} className="mono" value={form.ref} onChange={(e) => setForm({ ...form, ref: e.target.value })} placeholder="registry.internal/team/toolbox:2.1" autoFocus spellCheck={false} />
        </Field>
        <Field label="Label" htmlFor={`${id}-label`} error={err("label")}>
          <TextInput id={`${id}-label`} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="Team toolbox" maxLength={80} />
        </Field>
        <Field label="Description" htmlFor={`${id}-desc`} optional>
          <TextInput id={`${id}-desc`} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} maxLength={200} />
        </Field>
        <Field label="Default user" htmlFor={`${id}-user`} optional hint="The builder fills remoteUser with this when you pick the image.">
          <TextInput id={`${id}-user`} className="mono" value={form.defaultUser} onChange={(e) => setForm({ ...form, defaultUser: e.target.value })} placeholder="dev" />
        </Field>
        {error && !error.path && <p className="field-error">{error.message}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
