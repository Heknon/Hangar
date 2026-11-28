import { useEffect, useId, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import type { JSONPath } from "jsonc-parser";
import type { ForgeView, ImageView, SpecPreviewResponse, TemplateView } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import {
  coerceScalar,
  declareSecrets,
  getIn,
  HANGAR,
  isObject,
  lineOfPath,
  NEW_TEMPLATE_SOURCE,
  parseSource,
  pathFromDotted,
  pathMatches,
  readEnvMap,
  readStrings,
  SECRET_NAME,
  setIn,
  setInRaw,
  setMap,
  skillHint,
  spliceSecretRef,
  toggleInList,
  validateLocally,
  type JsonObject,
} from "../lib/devcontainer.ts";
import { useDebounced, useResource } from "../lib/hooks.ts";
import { getHello, KNOWN_AGENTS } from "../lib/shared.ts";
import { navigate, setNavigationGuard, useLocation, Link } from "../lib/router.tsx";
import { shortHash, slugify } from "../lib/format.ts";
import { Icon } from "../components/icons.tsx";
import { JsonEditor } from "../components/JsonEditor.tsx";
import { KeyValueRows, type Pairs, type ValueSlotProps } from "../components/KeyValueRows.tsx";
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  cx,
  ErrorState,
  Field,
  Loading,
  Segmented,
  Select,
  Tabs,
  TextArea,
  TextInput,
  useToast,
} from "../components/ui.tsx";

const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

interface Meta {
  name: string;
  description: string;
  tags: string[];
  visibility: "private" | "public";
}

export function TemplateBuilder({ name }: { name?: string }) {
  const { query } = useLocation();
  const from = query.get("from");
  const templates = useResource(() => api.templates.list(), []);
  const catalog = useResource(() => (from && from.includes("/") ? api.catalog.list() : Promise.resolve([])), [from]);

  const existing = name ? templates.data?.find((t) => t.scope === "user" && t.name === name) : undefined;
  const base = from ? [...(templates.data ?? []), ...(catalog.data ?? [])].find((t) => t.ref === from) : undefined;

  if (templates.error !== undefined) return <div className="page"><ErrorState error={templates.error} onRetry={templates.reload} /></div>;
  if (!templates.data || (from && !catalog.data)) return <div className="page"><Loading label="Loading template" /></div>;
  if (name && !existing) {
    const shared = templates.data.find((t) => t.name === name);
    return (
      <div className="page">
        <Callout tone="warn" title={shared ? `${name} is a shared template` : `No template named ${name}`}>
          {shared ? (
            <p>
              Shared templates are managed by your operator. <Link href={`/templates/new?from=${encodeURIComponent(shared.ref)}`}>Make your own copy</Link> to change it.
            </p>
          ) : (
            <p>
              <Link href="/templates">Back to templates</Link>
            </p>
          )}
        </Callout>
      </div>
    );
  }
  return <Builder existing={existing} base={base} />;
}

function Builder({ existing, base }: { existing: TemplateView | undefined; base: TemplateView | undefined }) {
  const toast = useToast();
  const initialSource = existing?.source ?? base?.source ?? NEW_TEMPLATE_SOURCE;
  const initialMeta: Meta = {
    name: existing?.name ?? (base ? `${base.name}-copy` : ""),
    description: existing?.description ?? base?.description ?? "",
    tags: existing?.tags ?? base?.tags ?? [],
    visibility: existing?.visibility ?? "private",
  };
  const [source, setSource] = useState(initialSource);
  const [meta, setMeta] = useState<Meta>(initialMeta);
  const [saved, setSaved] = useState({ source: initialSource, meta: JSON.stringify(initialMeta) });
  const [saveError, setSaveError] = useState<ApiError | Error>();
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<"json" | "resolved">("json");
  const [previewProvider, setPreviewProvider] = useState("");

  const images = useResource(() => api.images.list(), []);
  const credentials = useResource(() => api.credentials.list(), []);
  const providers = useResource(() => api.providers.list(), []);
  const forges = useResource(() => api.forges.list(), []);
  const hello = useResource(() => getHello(), []);

  const parsed = useMemo(() => parseSource(source), [source]);
  const lastGood = useRef<JsonObject>(parsed.value ?? {});
  if (parsed.value) lastGood.current = parsed.value;
  const doc = parsed.value ?? lastGood.current;
  const local = useMemo(() => (parsed.value ? validateLocally(parsed.value) : undefined), [parsed.value]);

  const preview = usePreview(source, previewProvider, !parsed.syntaxError);
  const problem: { path: string | undefined; message: string; origin: "syntax" | "schema" | "broker" } | undefined = parsed.syntaxError
    ? { path: undefined, message: `Line ${parsed.syntaxError.line}: ${parsed.syntaxError.message}`, origin: "syntax" }
    : local
      ? { ...local, origin: "schema" }
      : preview.data && !preview.data.ok && preview.data.error
        ? { path: preview.data.error.path, message: preview.data.error.message, origin: "broker" }
        : undefined;
  const errorLine = parsed.syntaxError?.line ?? (problem?.path ? lineOfPath(source, pathFromDotted(problem.path)) : undefined);

  const dirty = source !== saved.source || JSON.stringify(meta) !== saved.meta;
  useEffect(() => {
    if (!dirty) return;
    setNavigationGuard(() => confirm("You have unsaved changes to this template. Leave anyway?"));
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setNavigationGuard(undefined);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [dirty]);

  const edit = (fn: (text: string) => string) =>
    setSource((prev) => {
      try {
        return fn(prev);
      } catch {
        return prev;
      }
    });
  const set = (path: JSONPath, value: unknown) => edit((t) => setIn(t, path, value));
  const errorAt = (path: string) => (problem?.path && pathMatches(problem.path, path) ? problem.message : undefined);

  const secretsDeclared = readStrings(getIn(doc, [...HANGAR, "secrets"]));
  const secretChoices = { declared: secretsDeclared, credentials: credentials.data ?? [] };

  const save = async () => {
    setSaveError(undefined);
    if (!NAME.test(meta.name)) {
      setSaveError(Object.assign(new Error("Use lowercase letters, digits and dashes (max 40)."), { path: "name" }));
      return;
    }
    setSaving(true);
    try {
      const input = { name: meta.name, source, visibility: meta.visibility, tags: meta.tags, ...(meta.description.trim() ? { description: meta.description.trim() } : {}) };
      const result = existing ? await api.templates.update(existing.name, input) : await api.templates.create(input);
      setSaved({ source, meta: JSON.stringify(meta) });
      toast.ok(existing ? `Saved ${result.name}` : `Created ${result.name}`);
      if (!existing) {
        setNavigationGuard(undefined);
        navigate(`/templates/${encodeURIComponent(result.name)}`, { replace: true });
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setSaving(false);
    }
  };
  const saveFieldError = (path: string) => (saveError && (saveError as { path?: string }).path === path ? saveError.message : undefined);

  const sectionProps = { doc, set, edit, errorAt, disabled: !!parsed.syntaxError };
  const [view, setView] = useState<"form" | "json">("form");

  return (
    <div className="page page-wide builder">
      <header className="page-header builder-header">
        <div>
          <p className="crumbs">
            <Link href="/templates">Templates</Link> <Icon name="chevronRight" size={12} /> {existing ? existing.name : "New"}
          </p>
          <h1>{existing ? <span className="mono">{existing.ref}</span> : base ? <>New template from <span className="mono">{base.ref}</span></> : "New template"}</h1>
        </div>
        <div className="page-actions">
          {dirty && <span className="muted small" aria-live="polite">Unsaved changes</span>}
          {existing && (
            <Link className="btn btn-secondary" href={`/environments?new=1&template=${encodeURIComponent(existing.ref)}`}>
              New environment from it
            </Link>
          )}
          <Button variant="primary" onClick={save} busy={saving} disabled={!dirty && !!existing}>
            {existing ? "Save" : "Create template"}
          </Button>
        </div>
      </header>

      {saveError && !saveFieldError("name") && (
        <Callout tone="bad" title="Couldn't save">
          {saveError.message}
          {isApiError(saveError) && saveError.path ? <> (at <code>{saveError.path}</code>)</> : null}
        </Callout>
      )}

      <MetaCard meta={meta} setMeta={setMeta} existing={!!existing} nameError={saveFieldError("name")} />

      <div className="builder-viewswitch">
        <Segmented
        label="Edit with"
        value={view}
        onChange={setView}
        options={[
          { value: "form", label: "Form" },
          {
            value: "json",
            label: (
              <>
                JSON {problem && <span className="dot tone-bad" aria-label="has a problem" />}
              </>
            ),
          },
        ]}
        />
      </div>
      <div className="builder-panes" data-view={view}>
        <div className="builder-form" aria-label="Template form">
          {parsed.syntaxError && (
            <Callout tone="warn" title="The JSON has a syntax error">
              Line {parsed.syntaxError.line}, column {parsed.syntaxError.column}: {parsed.syntaxError.message}. The form is paused until the JSON parses again.
            </Callout>
          )}
          {problem && problem.origin !== "syntax" && problem.path && !FORM_PATHS.some((p) => pathMatches(problem.path, p)) && (
            <Callout tone="bad" title={`Problem at ${problem.path}`}>
              {problem.message}
            </Callout>
          )}
          <fieldset className="builder-fieldset" disabled={!!parsed.syntaxError}>
            <BaseSection {...sectionProps} images={images.data ?? []} />
            <UserSection {...sectionProps} />
            <ResourcesSection {...sectionProps} />
            <EnvSection {...sectionProps} secrets={secretChoices} />
            <CommandsSection {...sectionProps} />
            <AgentsSection {...sectionProps} />
            <McpSection {...sectionProps} secrets={secretChoices} />
            <SkillsSection {...sectionProps} />
            <SecretsSection {...sectionProps} credentials={credentials.data ?? []} />
            <FeaturesSection {...sectionProps} />
            <RuntimeSection {...sectionProps} runtimes={hello.data?.runtimes ?? []} />
            <LifetimeSection {...sectionProps} />
            <RepoSection {...sectionProps} />
            <ForgesSection {...sectionProps} forges={forges.data} />
            <InstructionsSection {...sectionProps} preview={preview.data} />
            <PackagesSection {...sectionProps} preview={preview.data} />
          </fieldset>
        </div>

        <div className="builder-side">
          <div className="builder-side-inner">
            <div className="builder-side-head">
              <Tabs
                label="Output"
                value={tab}
                onChange={setTab}
                tabs={[
                  { value: "json", label: "devcontainer.json" },
                  {
                    value: "resolved",
                    label: (
                      <>
                        Resolved{" "}
                        {preview.data && (preview.data.ok ? <span className="dot tone-ok" aria-label="ok" /> : <span className="dot tone-bad" aria-label="error" />)}
                      </>
                    ),
                  },
                ]}
              />
              <StatusLine problem={problem} pending={preview.pending} />
            </div>
            {tab === "json" ? (
              <JsonEditor value={source} onChange={setSource} label="devcontainer.json" errorLine={errorLine} errorMessage={problem?.message} minLines={24} />
            ) : (
              <ResolvedPane preview={preview} provider={previewProvider} setProvider={setPreviewProvider} providers={providers.data ?? []} />
            )}
            <p className="muted small builder-note">
              Comments and fields the form doesn't show are kept as you edit. <code>{"${secret:name}"}</code> works in env maps and MCP env/headers.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function StatusLine({ problem, pending }: { problem: { path: string | undefined; message: string; origin: string } | undefined; pending: boolean }) {
  return (
    <div className={cx("statusline", problem ? "statusline-bad" : "statusline-ok")} aria-live="polite">
      {problem ? (
        <>
          <Icon name="alert" size={14} />
          <span>
            {problem.path && <code>{problem.path}</code>} {problem.message}
          </span>
        </>
      ) : pending ? (
        <span className="muted">Checking…</span>
      ) : (
        <>
          <Icon name="check" size={14} /> <span>Valid against policy</span>
        </>
      )}
    </div>
  );
}

/** Debounced POST /v1/specs:preview; stale responses are dropped. */
function usePreview(source: string, provider: string, enabled: boolean) {
  const debouncedSource = useDebounced(source, 400);
  const [state, setState] = useState<{ data?: SpecPreviewResponse; error?: unknown; for?: string }>({});
  const key = `${provider}\u0000${debouncedSource}`;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    api.specs.preview(debouncedSource, provider || undefined, controller.signal).then(
      (data) => setState({ data, for: key }),
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ error, for: key });
      },
    );
    return () => controller.abort();
  }, [key, enabled, debouncedSource, provider]);
  return { ...state, pending: enabled && (debouncedSource !== source || state.for !== key) };
}

function ResolvedPane({
  preview,
  provider,
  setProvider,
  providers,
}: {
  preview: ReturnType<typeof usePreview>;
  provider: string;
  setProvider: (p: string) => void;
  providers: { name: string; kind: string }[];
}) {
  const text = useMemo(() => (preview.data?.resolved ? JSON.stringify(preview.data.resolved, null, 2) : ""), [preview.data?.resolved]);
  return (
    <div className="stack-sm">
      <div className="resolved-bar">
        <Field label="Check against provider" htmlFor="preview-provider" className="field-inline">
          <Select id="preview-provider" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">Any (policy only)</option>
            {providers.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} ({p.kind})
              </option>
            ))}
          </Select>
        </Field>
        {preview.data?.specHash && (
          <span className="spec-hash" title={preview.data.specHash}>
            specHash <code>{shortHash(preview.data.specHash)}</code>
          </span>
        )}
      </div>
      {preview.error !== undefined && <ErrorState error={preview.error} />}
      {preview.data && !preview.data.ok && preview.data.error && (
        <Callout tone="bad" title={preview.data.error.code.replace(/_/g, " ")}>
          {preview.data.error.message}
          {preview.data.error.path && (
            <>
              {" "}
              at <code>{preview.data.error.path}</code>
            </>
          )}
        </Callout>
      )}
      {preview.data && preview.data.unsupported.length > 0 && (
        <Callout tone="warn" title={`${provider || "This provider"} would refuse ${preview.data.unsupported.length === 1 ? "a field" : "some fields"}`}>
          <ul className="small">
            {preview.data.unsupported.map((u) => (
              <li key={u.field}>
                <code>{u.field}</code>: {u.reason}
              </li>
            ))}
          </ul>
          <p className="small">Remove them, or pick another provider.</p>
        </Callout>
      )}
      {text ? (
        <JsonEditor value={text} readOnly label="Resolved spec" minLines={20} />
      ) : !preview.data && !preview.error ? (
        <Loading label="Resolving" />
      ) : null}
      <p className="muted small">The template merged over your operator's defaults and your personal overrides, after policy. This is what a provider receives.</p>
      {preview.data?.instructions && (
        <div className="stack-xs">
          <span className="field-label">What agents read</span>
          <div className="codeblock">
            <pre className="wrap" aria-label="Resolved instructions">
              {preview.data.instructions.text}
            </pre>
          </div>
          <p className="muted small">Written to each agent&apos;s user-scope CLAUDE.md or AGENTS.md at every start, with placeholders filled from the environment (the apt repository is the one for the image&apos;s release).</p>
        </div>
      )}
    </div>
  );
}

function MetaCard({ meta, setMeta, existing, nameError }: { meta: Meta; setMeta: (m: Meta) => void; existing: boolean; nameError: string | undefined }) {
  const id = useId();
  const [tagDraft, setTagDraft] = useState("");
  const addTag = () => {
    const tag = slugify(tagDraft).slice(0, 30);
    if (tag && !meta.tags.includes(tag) && meta.tags.length < 10) setMeta({ ...meta, tags: [...meta.tags, tag] });
    setTagDraft("");
  };
  return (
    <section className="card meta-card" aria-label="Template details">
      <div className="meta-grid">
        <Field label="Name" htmlFor={`${id}-name`} error={nameError} hint={existing ? "Names can't change after creation." : "lowercase-and-dashes; your ref will be you/name"}>
          <TextInput
            id={`${id}-name`}
            value={meta.name}
            onChange={(e) => setMeta({ ...meta, name: e.target.value.toLowerCase() })}
            onBlur={() => setMeta({ ...meta, name: slugify(meta.name) })}
            disabled={existing}
            maxLength={40}
            placeholder="python-uv"
            spellCheck={false}
            invalid={!!nameError}
          />
        </Field>
        <Field label="Description" htmlFor={`${id}-desc`} optional>
          <TextInput id={`${id}-desc`} value={meta.description} maxLength={200} onChange={(e) => setMeta({ ...meta, description: e.target.value })} placeholder="Python 3.12 with uv and our review skills" />
        </Field>
        <Field label="Tags" htmlFor={`${id}-tags`} optional hint="Enter to add. Helps people find it in the catalog.">
          <div className="tags-input">
            {meta.tags.map((t) => (
              <span key={t} className="tag">
                {t}
                <button type="button" aria-label={`Remove tag ${t}`} onClick={() => setMeta({ ...meta, tags: meta.tags.filter((x) => x !== t) })}>
                  <Icon name="x" size={11} />
                </button>
              </span>
            ))}
            <input
              id={`${id}-tags`}
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  addTag();
                } else if (e.key === "Backspace" && !tagDraft && meta.tags.length) setMeta({ ...meta, tags: meta.tags.slice(0, -1) });
              }}
              onBlur={addTag}
              placeholder={meta.tags.length ? "" : "python, gpu"}
            />
          </div>
        </Field>
        <div className="field visibility">
          <span className="field-label" id={`${id}-vis`}>
            Visibility
          </span>
          <Segmented
            label="Visibility"
            value={meta.visibility}
            onChange={(visibility) => setMeta({ ...meta, visibility })}
            options={[
              { value: "private", label: <><Icon name="lock" size={13} /> Private</> },
              { value: "public", label: <><Icon name="globe" size={13} /> Public</> },
            ]}
          />
          <p className="field-hint">
            {meta.visibility === "public"
              ? "Listed in the catalog for everyone on this Hangar. Anyone can start environments from it or copy it; copies don't follow your later edits. Only secret names are shared, never values."
              : "Only you can see and use it. Publish it to share it in the catalog."}
          </p>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// Form sections

export interface SectionProps {
  doc: JsonObject;
  set: (path: JSONPath, value: unknown) => void;
  edit: (fn: (text: string) => string) => void;
  errorAt: (path: string) => string | undefined;
  disabled: boolean;
}

/** Paths the form renders, so errors elsewhere get a general callout instead. */
const FORM_PATHS = [
  "image",
  "build",
  "remoteUser",
  "workspaceFolder",
  "hostRequirements",
  "containerEnv",
  "remoteEnv",
  "customizations.hangar.env",
  "onCreateCommand",
  "postCreateCommand",
  "postStartCommand",
  "features",
  "customizations.hangar.agents",
  "customizations.hangar.mcp",
  "customizations.hangar.skills",
  "customizations.hangar.secrets",
  "customizations.hangar.network",
  "customizations.hangar.lifecycle",
  "customizations.hangar.runtimes",
  "customizations.hangar.repo",
  "customizations.hangar.forges",
  "customizations.hangar.instructions",
  "customizations.hangar.packages",
];

export function Section({ title, description, children, paths, errorAt, summary, defaultOpen = true }: { title: string; description?: ReactNode; children: ReactNode; paths: string[]; errorAt: SectionProps["errorAt"]; summary?: ReactNode; defaultOpen?: boolean }) {
  const hasError = paths.some((p) => errorAt(p));
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const isOpen = open || hasError;
  return (
    <section className={cx("bsection", hasError && "bsection-error")}>
      <h2 className="bsection-title">
        <button type="button" aria-expanded={isOpen} aria-controls={id} onClick={() => setOpen(!isOpen)}>
          <Icon name={isOpen ? "chevronDown" : "chevronRight"} size={14} />
          <span>{title}</span>
          {hasError && <Badge tone="bad">error</Badge>}
          {!isOpen && summary && <span className="bsection-summary">{summary}</span>}
        </button>
      </h2>
      {isOpen && (
        <div className="bsection-body" id={id}>
          {description && <p className="bsection-desc">{description}</p>}
          {children}
        </div>
      )}
    </section>
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const H = (...rest: string[]): JSONPath => [...HANGAR, ...rest];

function BaseSection({ doc, set, edit, errorAt, images }: SectionProps & { images: ImageView[] }) {
  const id = useId();
  const build = isObject(doc.build) ? doc.build : undefined;
  const mode = build ? "build" : "image";
  const image = str(doc.image);
  const known = images.find((i) => i.ref === image);
  const [custom, setCustom] = useState(false);
  const showCustom = custom || (!!image && !known && images.length > 0);
  return (
    <Section title="Base" paths={["image", "build"]} errorAt={errorAt} description="Any image with glibc and a POSIX shell; Hangar adds the agent runtime.">
      <Segmented
        label="Base"
        value={mode}
        onChange={(m) => {
          if (m === mode) return;
          if (m === "build") edit((t) => setIn(setIn(t, ["image"], undefined), ["build"], { dockerfile: "Dockerfile", context: "." }));
          else edit((t) => setIn(setIn(t, ["build"], undefined), ["image"], images[0]?.ref ?? "mirror.gcr.io/library/buildpack-deps:bookworm-scm"));
        }}
        options={[
          { value: "image", label: "Image" },
          { value: "build", label: "Dockerfile" },
        ]}
      />
      {mode === "image" ? (
        <>
          <Field label="Image" htmlFor={`${id}-img`} error={errorAt("image")} hint={known?.description ?? (showCustom ? "registry/repo:tag or @sha256: digest. Policy decides which registries are allowed." : undefined)}>
            <Select
              id={`${id}-img`}
              value={showCustom ? "__custom" : image}
              onChange={(e) => {
                if (e.target.value === "__custom") return setCustom(true);
                setCustom(false);
                const chosen = images.find((i) => i.ref === e.target.value);
                edit((t) => {
                  let out = setIn(t, ["image"], e.target.value);
                  if (chosen?.defaultUser && !str(parseSource(out).value?.remoteUser)) out = setIn(out, ["remoteUser"], chosen.defaultUser);
                  return out;
                });
              }}
            >
              {!image && <option value="">Choose an image…</option>}
              {images.some((i) => i.scope === "user") && (
                <optgroup label="Your images">
                  {images.filter((i) => i.scope === "user").map((i) => <option key={i.id} value={i.ref}>{i.label}</option>)}
                </optgroup>
              )}
              <optgroup label="Image catalog">
                {images.filter((i) => i.scope === "shared").map((i) => <option key={i.id} value={i.ref}>{i.label}</option>)}
              </optgroup>
              <option value="__custom">Custom image reference…</option>
            </Select>
          </Field>
          {showCustom ? (
            <Field label="Image reference" htmlFor={`${id}-ref`}>
              <TextInput id={`${id}-ref`} invalid={!!errorAt("image")} className="mono" value={image} onChange={(e) => set(["image"], e.target.value || undefined)} placeholder="registry.internal/team/image:1.2" spellCheck={false} />
            </Field>
          ) : (
            image && <p className="mono small muted ref-line">{image}</p>
          )}
        </>
      ) : (
        <>
          <div className="grid-2">
            <Field label="Dockerfile" htmlFor={`${id}-df`} error={errorAt("build.dockerfile")} hint="Relative to the repo root">
              <TextInput id={`${id}-df`} className="mono" value={str(build?.dockerfile)} onChange={(e) => set(["build", "dockerfile"], e.target.value)} placeholder="Dockerfile" />
            </Field>
            <Field label="Context" htmlFor={`${id}-ctx`} optional>
              <TextInput id={`${id}-ctx`} className="mono" value={str(build?.context)} onChange={(e) => set(["build", "context"], e.target.value || undefined)} placeholder="." />
            </Field>
          </div>
          <Field label="Build args" optional error={errorAt("build.args")}>
            <KeyValueRows value={readEnvMap(build?.args)} onChange={(next) => edit((t) => setMap(t, ["build", "args"], next))} keyPlaceholder="ARG" addLabel="Add build arg" />
          </Field>
          <Callout tone="info">Building needs a provider with an image builder; Kubernetes and OpenShift providers refuse <code>build</code>. The Resolved tab shows what a provider would refuse.</Callout>
        </>
      )}
    </Section>
  );
}

function UserSection({ doc, set, errorAt }: SectionProps) {
  const id = useId();
  return (
    <Section title="User and workspace" paths={["remoteUser", "workspaceFolder"]} errorAt={errorAt}>
      <div className="grid-2">
        <Field label="Remote user" htmlFor={`${id}-u`} error={errorAt("remoteUser")} hint="Created if the image lacks it. Ignored on OpenShift, which picks a random UID." optional>
          <TextInput id={`${id}-u`} className="mono" value={str(doc.remoteUser)} onChange={(e) => set(["remoteUser"], e.target.value || undefined)} placeholder="dev" spellCheck={false} />
        </Field>
        <Field label="Workspace folder" htmlFor={`${id}-w`} error={errorAt("workspaceFolder")} hint="Where the repo is cloned; kept on the persistent disk." optional>
          <TextInput id={`${id}-w`} className="mono" value={str(doc.workspaceFolder)} onChange={(e) => set(["workspaceFolder"], e.target.value || undefined)} placeholder="/workspace" spellCheck={false} />
        </Field>
      </div>
    </Section>
  );
}

const SIZES = ["2gb", "4gb", "8gb", "16gb", "32gb", "64gb"];

function ResourcesSection({ doc, set, errorAt }: SectionProps) {
  const id = useId();
  const hr = isObject(doc.hostRequirements) ? doc.hostRequirements : {};
  const P = (k: string): JSONPath => ["hostRequirements", k];
  const gpu = hr.gpu === true ? "true" : hr.gpu === "optional" ? "optional" : "";
  const summary = [hr.cpus && `${hr.cpus} CPU`, hr.memory, hr.storage, hr.gpu && "GPU"].filter(Boolean).join(" · ");
  return (
    <Section title="Resources" paths={["hostRequirements"]} errorAt={errorAt} summary={summary} description="Requests, capped by policy.">
      <div className="grid-4">
        <Field label="CPUs" htmlFor={`${id}-c`} error={errorAt("hostRequirements.cpus")}>
          <TextInput
            id={`${id}-c`}
            type="number"
            min={0.5}
            step={0.5}
            inputMode="decimal"
            value={typeof hr.cpus === "number" ? String(hr.cpus) : ""}
            onChange={(e) => {
              const n = e.target.valueAsNumber;
              set(P("cpus"), e.target.value === "" || Number.isNaN(n) ? undefined : n);
            }}
            placeholder="2"
          />
        </Field>
        <Field label="Memory" htmlFor={`${id}-m`} error={errorAt("hostRequirements.memory")}>
          <TextInput id={`${id}-m`} list={`${id}-sizes`} value={str(hr.memory)} onChange={(e) => set(P("memory"), e.target.value.trim() || undefined)} placeholder="8gb" spellCheck={false} />
        </Field>
        <Field label="Storage" htmlFor={`${id}-s`} error={errorAt("hostRequirements.storage")}>
          <TextInput id={`${id}-s`} list={`${id}-sizes`} value={str(hr.storage)} onChange={(e) => set(P("storage"), e.target.value.trim() || undefined)} placeholder="20gb" spellCheck={false} />
        </Field>
        <Field label="GPU" htmlFor={`${id}-g`} error={errorAt("hostRequirements.gpu")}>
          <Select id={`${id}-g`} value={gpu} onChange={(e) => set(P("gpu"), e.target.value === "" ? undefined : e.target.value === "true" ? true : "optional")}>
            <option value="">None</option>
            <option value="true">Required</option>
            <option value="optional">If available</option>
          </Select>
        </Field>
      </div>
      <datalist id={`${id}-sizes`}>
        {SIZES.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </Section>
  );
}

interface SecretChoices {
  declared: string[];
  credentials: string[];
}

/** The key button next to an env value: inserts `${secret:name}` at the caret and declares it. */
function SecretPicker({ slot, choices, onDeclare }: { slot: ValueSlotProps; choices: SecretChoices; onDeclare: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const caret = useRef({ start: slot.value.length, end: slot.value.length });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const insert = (name: string) => {
    if (!SECRET_NAME.test(name)) return;
    const result = spliceSecretRef(slot.value, caret.current, name);
    slot.set(result.value, result.caret);
    onDeclare(name);
    setOpen(false);
    setDraft("");
  };
  const fromCredentials = choices.credentials.filter((c) => !choices.declared.includes(c));
  return (
    <div className="secret-picker" ref={ref}>
      <Button
        size="sm"
        variant="ghost"
        icon="key"
        aria-label="Insert a secret reference"
        title="Insert ${secret:…}"
        aria-expanded={open}
        onMouseDown={() => {
          const input = slot.input;
          if (input && document.activeElement === input) caret.current = { start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length };
          else caret.current = { start: slot.value.length, end: slot.value.length };
        }}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <div className="popover" role="dialog" aria-label="Insert a secret">
          <p className="popover-title">Insert a secret reference</p>
          {choices.declared.length > 0 && (
            <>
              <p className="popover-group">Declared in this template</p>
              {choices.declared.map((s) => (
                <button type="button" key={s} className="popover-item" onClick={() => insert(s)}>
                  <Icon name="key" size={13} /> <span className="mono">{s}</span>
                </button>
              ))}
            </>
          )}
          {fromCredentials.length > 0 && (
            <>
              <p className="popover-group">Your credentials</p>
              {fromCredentials.map((s) => (
                <button type="button" key={s} className="popover-item" onClick={() => insert(s)}>
                  <Icon name="account" size={13} /> <span className="mono">{s}</span>
                </button>
              ))}
            </>
          )}
          <form
            className="popover-new"
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              insert(draft.trim());
            }}
          >
            <input className="input" aria-label="Secret name" placeholder="other-secret" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
            <Button size="sm" type="submit" disabled={!SECRET_NAME.test(draft.trim())}>
              Insert
            </Button>
          </form>
          <p className="popover-foot">Names must be defined in your operator's policy. The value is resolved per user at create time and never stored in the spec.</p>
        </div>
      )}
    </div>
  );
}

function EnvSection({ doc, edit, errorAt, secrets }: SectionProps & { secrets: SecretChoices }) {
  const [scope, setScope] = useState<"containerEnv" | "remoteEnv" | "hangar">("containerEnv");
  const path: JSONPath = scope === "hangar" ? H("env") : [scope];
  const dotted = scope === "hangar" ? "customizations.hangar.env" : scope;
  const map = readEnvMap(getIn(doc, path));
  const counts = {
    containerEnv: Object.keys(readEnvMap(doc.containerEnv)).length,
    remoteEnv: Object.keys(readEnvMap(doc.remoteEnv)).length,
    hangar: Object.keys(readEnvMap(getIn(doc, H("env")))).length,
  };
  const total = counts.containerEnv + counts.remoteEnv + counts.hangar;
  const declare = (name: string) => edit((t) => declareSecrets(t, [name]));
  return (
    <Section
      title="Environment variables"
      paths={["containerEnv", "remoteEnv", "customizations.hangar.env"]}
      errorAt={errorAt}
      summary={total ? `${total} set` : undefined}
      description={
        scope === "containerEnv"
          ? "On the container: every process sees them."
          : scope === "remoteEnv"
            ? "For the remote user's sessions and commands."
            : "For agents and runtimes; user overrides can change them."
      }
    >
      <Segmented
        label="Scope"
        value={scope}
        onChange={setScope}
        options={[
          { value: "containerEnv", label: <>Container {counts.containerEnv > 0 && <span className="count">{counts.containerEnv}</span>}</> },
          { value: "remoteEnv", label: <>Remote {counts.remoteEnv > 0 && <span className="count">{counts.remoteEnv}</span>}</> },
          { value: "hangar", label: <>Agents {counts.hangar > 0 && <span className="count">{counts.hangar}</span>}</> },
        ]}
      />
      <KeyValueRows
        key={scope}
        value={map}
        onChange={(next: Pairs) => edit((t) => setMap(t, path, next))}
        keyPattern={/^[A-Za-z_][A-Za-z0-9_]*$/}
        errorFor={(k) => errorAt(`${dotted}.${k}`)}
        valueSlot={(slot) => <SecretPicker slot={slot} choices={secrets} onDeclare={declare} />}
      />
    </Section>
  );
}

function CommandsSection({ doc, set, errorAt }: SectionProps) {
  const id = useId();
  const hooks = [
    ["onCreateCommand", "On create", "First start only, before anything else. Install system packages here."],
    ["postCreateCommand", "Post create", "First start only, after the repo is cloned. e.g. uv sync, pnpm install"],
    ["postStartCommand", "Post start", "Every start, including restarts."],
  ] as const;
  const count = hooks.filter(([k]) => doc[k] !== undefined).length;
  return (
    <Section title="Lifecycle commands" paths={hooks.map(([k]) => k)} errorAt={errorAt} summary={count ? `${count} set` : undefined} description="Run as the remote user in the workspace.">
      {hooks.map(([key, label, hint]) => {
        const value = doc[key];
        return (
          <Field key={key} label={label} htmlFor={`${id}-${key}`} error={errorAt(key)} hint={hint} optional>
            {value === undefined || typeof value === "string" ? (
              <TextArea id={`${id}-${key}`} className="mono" rows={2} value={str(value)} onChange={(e) => set([key], e.target.value || undefined)} placeholder={key === "postCreateCommand" ? "uv sync" : ""} spellCheck={false} />
            ) : (
              <div className="readonly-note">
                <code>{Array.isArray(value) ? `[${value.length} args]` : `{${Object.keys(value as object).join(", ")}}`}</code>
                <span className="muted small">{Array.isArray(value) ? "Exec form (argv)." : "Named commands, run in key order."} Edit it in the JSON pane.</span>
                <Button size="sm" variant="ghost" onClick={() => set([key], Array.isArray(value) ? value.join(" ") : undefined)}>
                  {Array.isArray(value) ? "Convert to a shell command" : "Clear"}
                </Button>
              </div>
            )}
          </Field>
        );
      })}
    </Section>
  );
}

function AgentsSection({ doc, edit, errorAt }: SectionProps) {
  const agents = readStrings(getIn(doc, H("agents")));
  const extra = agents.filter((a) => !KNOWN_AGENTS.some((k) => k.id === a));
  return (
    <Section title="Agents" paths={["customizations.hangar.agents"]} errorAt={errorAt} summary={agents.join(", ") || "operator default"} description="Agent CLIs to install, each configured with the MCP servers and skills below.">
      <div className="check-grid">
        {KNOWN_AGENTS.map((a) => (
          <Checkbox key={a.id} label={a.label} hint={<span className="mono">{a.id}</span>} checked={agents.includes(a.id)} onChange={(on) => edit((t) => toggleInList(t, H("agents"), a.id, on))} />
        ))}
        {extra.map((a) => (
          <Checkbox key={a} label={a} hint="from the JSON" checked onChange={(on) => edit((t) => toggleInList(t, H("agents"), a, on))} />
        ))}
      </div>
      {agents.length === 0 && <p className="muted small">None selected: the operator's default agents apply.</p>}
      {errorAt("customizations.hangar.agents") && <p className="field-error">{errorAt("customizations.hangar.agents")}</p>}
    </Section>
  );
}

/** Edit locally, commit on blur or Enter. For keys (renames would otherwise churn per keystroke). */
function CommitInput({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [draft, setDraft] = useState(value);
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setDraft(value);
  }
  return (
    <input
      className="input"
      {...rest}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (draft !== value) onCommit(draft);
        }
      }}
    />
  );
}

/** Rename one key of an object while keeping the key order. */
function renameKey(text: string, path: JSONPath, from: string, to: string): string {
  const obj = getIn(parseSource(text).value, path);
  if (!isObject(obj) || !(from in obj) || (to in obj && to !== from)) return text;
  const next: JsonObject = {};
  for (const [k, v] of Object.entries(obj)) next[k === from ? to : k] = v;
  return setIn(text, path, next);
}

function McpSection({ doc, set, edit, errorAt, secrets }: SectionProps & { secrets: SecretChoices }) {
  const id = useId();
  const servers = isObject(getIn(doc, H("mcp"))) ? (getIn(doc, H("mcp")) as JsonObject) : {};
  const names = Object.keys(servers);
  const declare = (name: string) => edit((t) => declareSecrets(t, [name]));
  const add = (type: "stdio" | "http") => {
    let n = 1;
    let name = type === "stdio" ? "server" : "remote";
    while (name in servers) name = `${type === "stdio" ? "server" : "remote"}-${++n}`;
    set(H("mcp", name), type === "stdio" ? { type, command: "/opt/mcp/" } : { type, url: "https://" });
  };
  return (
    <Section title="MCP servers" paths={["customizations.hangar.mcp"]} errorAt={errorAt} summary={names.length ? names.join(", ") : undefined} description="Configured for every agent; stdio commands are absolute paths or pinned packages.">
      {names.map((name) => {
        const server = servers[name];
        const P = (...rest: string[]) => H("mcp", name, ...rest);
        const dotted = `customizations.hangar.mcp.${name}`;
        if (!isObject(server)) {
          return (
            <div key={name} className="mcp-card card-inset">
              <div className="mcp-head">
                <span className="mono">{name}</span> <Badge tone="muted">disabled (null)</Badge>
                <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${name}`} onClick={() => set(P(), undefined)} />
              </div>
              <p className="muted small">null turns off a server inherited from another layer.</p>
            </div>
          );
        }
        const type = server.type === "http" ? "http" : "stdio";
        const args = readStrings(server.args);
        return (
          <div key={name} className={cx("mcp-card card-inset", errorAt(dotted) && "card-error")}>
            <div className="mcp-head">
              <CommitInput aria-label="Server name" className="input mono mcp-name" value={name} onCommit={(to) => to.trim() && edit((t) => renameKey(t, H("mcp"), name, to.trim()))} />
              <Segmented
                label={`${name} transport`}
                value={type}
                onChange={(t) => t !== type && set(P(), t === "stdio" ? { type: t, command: "/opt/mcp/" } : { type: t, url: "https://" })}
                options={[
                  { value: "stdio", label: "stdio" },
                  { value: "http", label: "http" },
                ]}
              />
              <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${name}`} onClick={() => set(P(), undefined)} />
            </div>
            {errorAt(dotted) && !errorAt(`${dotted}.command`) && !errorAt(`${dotted}.url`) && <p className="field-error">{errorAt(dotted)}</p>}
            {type === "stdio" ? (
              <>
                <div className="grid-2">
                  <Field label="Command" htmlFor={`${id}-${name}-cmd`} error={errorAt(`${dotted}.command`)}>
                    <TextInput id={`${id}-${name}-cmd`} className="mono" value={str(server.command)} onChange={(e) => set(P("command"), e.target.value)} placeholder="/opt/mcp/gitlab-mcp" spellCheck={false} />
                  </Field>
                  <Field label="Arguments" htmlFor={`${id}-${name}-args`} hint="One per line" optional error={errorAt(`${dotted}.args`)}>
                    <TextArea
                      id={`${id}-${name}-args`}
                      className="mono"
                      rows={Math.max(1, Math.min(4, args.length))}
                      value={args.join("\n")}
                      onChange={(e) => {
                        const next = e.target.value.split("\n");
                        set(P("args"), next.length === 1 && next[0] === "" ? undefined : next);
                      }}
                      spellCheck={false}
                    />
                  </Field>
                </div>
                <Field label="Environment" optional error={undefined}>
                  <KeyValueRows value={readEnvMap(server.env)} onChange={(next) => edit((t) => setMap(t, P("env"), next))} errorFor={(k) => errorAt(`${dotted}.env.${k}`)} valueSlot={(slot) => <SecretPicker slot={slot} choices={secrets} onDeclare={declare} />} />
                </Field>
              </>
            ) : (
              <>
                <Field label="URL" htmlFor={`${id}-${name}-url`} error={errorAt(`${dotted}.url`)}>
                  <TextInput id={`${id}-${name}-url`} className="mono" value={str(server.url)} onChange={(e) => set(P("url"), e.target.value)} placeholder="https://mcp.example.internal/sse" spellCheck={false} />
                </Field>
                <Field label="Headers" optional>
                  <KeyValueRows value={readEnvMap(server.headers)} onChange={(next) => edit((t) => setMap(t, P("headers"), next))} keyLabel="Header" keyPlaceholder="Authorization" valuePlaceholder="Bearer ${secret:…}" addLabel="Add header" errorFor={(k) => errorAt(`${dotted}.headers.${k}`)} valueSlot={(slot) => <SecretPicker slot={slot} choices={secrets} onDeclare={declare} />} />
                </Field>
              </>
            )}
          </div>
        );
      })}
      <div className="row-gap">
        <Button size="sm" icon="plus" onClick={() => add("stdio")}>
          stdio server
        </Button>
        <Button size="sm" icon="plus" onClick={() => add("http")}>
          http server
        </Button>
      </div>
    </Section>
  );
}

function ListEditor({ items, onChange, placeholder, hint, addLabel, ariaLabel }: { items: string[]; onChange: (next: string[]) => void; placeholder: string; hint?: (v: string) => ReactNode; addLabel: string; ariaLabel: string }) {
  const [draft, setDraft] = useState("");
  return (
    <div className="list-editor">
      {items.map((item, i) => (
        <div key={i} className="list-row">
          <div className="list-main">
            <input className="input mono" aria-label={`${ariaLabel} ${i + 1}`} value={item} onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))} spellCheck={false} />
            {hint?.(item)}
          </div>
          <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${item}`} onClick={() => onChange(items.filter((_, j) => j !== i))} />
        </div>
      ))}
      <form
        className="list-row"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!draft.trim()) return;
          onChange([...items, draft.trim()]);
          setDraft("");
        }}
      >
        <div className="list-main">
          <input className="input mono" aria-label={`New ${ariaLabel}`} placeholder={placeholder} value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
          {draft && hint?.(draft)}
        </div>
        <Button size="sm" type="submit" icon="plus" disabled={!draft.trim()}>
          {addLabel}
        </Button>
      </form>
    </div>
  );
}

function SkillHint({ value }: { value: string }) {
  const h = skillHint(value);
  return <span className={cx("hint-line", `hint-${h.level}`)}>{h.level === "ok" ? <Icon name="check" size={12} /> : <Icon name="alert" size={12} />} {h.message}</span>;
}

function SkillsSection({ doc, set, errorAt }: SectionProps) {
  const skills = readStrings(getIn(doc, H("skills")));
  return (
    <Section title="Skills" paths={["customizations.hangar.skills"]} errorAt={errorAt} summary={skills.length ? `${skills.length}` : undefined} description="Skill bundles for every agent, pinned to a tag, commit or digest.">
      <ListEditor
        items={skills}
        onChange={(next) => set(H("skills"), next.length ? next : undefined)}
        placeholder="oci://registry.internal/skills/review:1.3"
        hint={(v) => <SkillHint value={v} />}
        addLabel="Add"
        ariaLabel="Skill"
      />
      <p className="muted small">
        Forms: <code>oci://registry/repo:tag</code> or <code>@sha256:…</code> · <code>git+https://host/repo.git#v1.2/path</code> · <code>file:///opt/skills/name</code>
      </p>
      {errorAt("customizations.hangar.skills") && <p className="field-error">{errorAt("customizations.hangar.skills")}</p>}
    </Section>
  );
}

function SecretsSection({ doc, set, errorAt, credentials }: SectionProps & { credentials: string[] }) {
  const secrets = readStrings(getIn(doc, H("secrets")));
  const suggestions = credentials.filter((c) => !secrets.includes(c));
  return (
    <Section title="Secrets" paths={["customizations.hangar.secrets"]} errorAt={errorAt} summary={secrets.join(", ") || undefined} description="Named secrets; policy maps each to a vault path or your Account credential.">
      <ListEditor items={secrets} onChange={(next) => set(H("secrets"), next.length ? next : undefined)} placeholder="another-secret" addLabel="Declare" ariaLabel="Secret" hint={(v) => (SECRET_NAME.test(v) ? null : <span className="hint-line hint-error"><Icon name="alert" size={12} /> letters, digits, . _ - only</span>)} />
      {suggestions.length > 0 && (
        <div className="suggestions">
          <span className="muted small">Your credentials:</span>
          {suggestions.map((s) => (
            <button key={s} type="button" className="chip-button" onClick={() => set(H("secrets"), [...secrets, s])}>
              <Icon name="plus" size={11} /> {s}
            </button>
          ))}
        </div>
      )}
      {errorAt("customizations.hangar.secrets") && <p className="field-error">{errorAt("customizations.hangar.secrets")}</p>}
    </Section>
  );
}

function FeaturesSection({ doc, set, edit, errorAt }: SectionProps) {
  const features = isObject(doc.features) ? doc.features : {};
  const refs = Object.keys(features);
  const [draft, setDraft] = useState("");
  return (
    <Section title="Features" paths={["features"]} errorAt={errorAt} summary={refs.length ? `${refs.length}` : undefined} defaultOpen={refs.length > 0} description="Dev container features; they need a provider with an image builder.">
      {refs.map((ref) => {
        const options = isObject(features[ref]) ? (features[ref] as JsonObject) : {};
        const asPairs: Pairs = Object.fromEntries(Object.entries(options).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
        return (
          <div key={ref} className={cx("card-inset feature", errorAt(`features.${ref}`) && "card-error")}>
            <div className="mcp-head">
              <CommitInput aria-label="Feature reference" className="input mono" value={ref} onCommit={(to) => to.trim() && edit((t) => renameKey(t, ["features"], ref, to.trim()))} />
              <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${ref}`} onClick={() => set(["features", ref], undefined)} />
            </div>
            {errorAt(`features.${ref}`) && <p className="field-error">{errorAt(`features.${ref}`)}</p>}
            <KeyValueRows
              value={asPairs}
              keyLabel="Option"
              keyPlaceholder="version"
              valuePlaceholder="latest"
              addLabel="Add option"
              onChange={(next) => {
                const typed = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v === null ? null : coerceScalar(v)]));
                // No options is `{}` ("use the feature's defaults"), not a removal.
                edit((t) => setInRaw(t, ["features", ref], typed));
              }}
            />
          </div>
        );
      })}
      <form
        className="list-row"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const ref = draft.trim();
          if (!ref || ref in features) return;
          edit((t) => {
            const parsed = parseSource(t).value;
            const current = isObject(parsed?.features) ? parsed.features : {};
            return setIn(t, ["features"], { ...current, [ref]: {} });
          });
          setDraft("");
        }}
      >
        <div className="list-main">
          <input className="input mono" aria-label="New feature" placeholder="ghcr.io/devcontainers/features/node:1" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
        </div>
        <Button size="sm" type="submit" icon="plus" disabled={!draft.trim()}>
          Add
        </Button>
      </form>
    </Section>
  );
}

function RuntimeSection({ doc, edit, errorAt, runtimes: all }: SectionProps & { runtimes: { name: string; version: string; kind: string; hidden?: boolean | undefined }[] }) {
  const selected = readStrings(getIn(doc, H("runtimes")));
  const runtimes = all.filter((r) => !r.hidden || selected.some((s) => s.split("@")[0] === r.name));
  const extra = selected.filter((r) => !all.some((x) => x.name === r.split("@")[0]));
  return (
    <Section title="Runtimes" paths={["customizations.hangar.runtimes"]} errorAt={errorAt} summary={selected.join(", ") || undefined} defaultOpen={selected.length > 0} description="Started by default; harnesses can ask for more.">
      <div className="check-grid">
        {runtimes.map((r) => (
          <Checkbox
            key={r.name}
            label={<><span className="mono">{r.name}</span> <Badge tone="muted">{r.kind === "none" ? "background" : r.kind}</Badge></>}
            hint={`v${r.version}`}
            checked={selected.some((s) => s.split("@")[0] === r.name)}
            onChange={(on) => {
              const existing = selected.find((s) => s.split("@")[0] === r.name) ?? r.name;
              edit((t) => toggleInList(t, H("runtimes"), existing, on));
            }}
          />
        ))}
        {extra.map((r) => (
          <Checkbox key={r} label={<span className="mono">{r}</span>} hint="not offered by this broker" checked onChange={() => edit((t) => toggleInList(t, H("runtimes"), r, false))} />
        ))}
      </div>
    </Section>
  );
}

function LifetimeSection({ doc, set, errorAt }: SectionProps) {
  const id = useId();
  const lc = isObject(getIn(doc, H("lifecycle"))) ? (getIn(doc, H("lifecycle")) as JsonObject) : {};
  const network = str(getIn(doc, H("network")));
  const persistent = lc.persistent === true ? "true" : lc.persistent === false ? "false" : "";
  const summary = [network && `network ${network}`, lc.idleTimeout && `pause after ${lc.idleTimeout} idle`, lc.ttl && `delete after ${lc.ttl} unused`, lc.persistent === false && "disk wiped on pause"]
    .filter(Boolean)
    .join(" · ");
  return (
    <Section title="Network and lifetime" paths={["customizations.hangar.network", "customizations.hangar.lifecycle"]} errorAt={errorAt} summary={summary || undefined}>
      <div className="grid-2">
        <Field label="Network profile" htmlFor={`${id}-net`} error={errorAt("customizations.hangar.network")} hint="A profile name from your operator's policy, e.g. open or restricted. Empty uses the default." optional>
          <TextInput id={`${id}-net`} list={`${id}-nets`} value={network} onChange={(e) => set(H("network"), e.target.value.trim() || undefined)} placeholder="default" spellCheck={false} />
          <datalist id={`${id}-nets`}>
            <option value="open" />
            <option value="restricted" />
          </datalist>
        </Field>
        <Field
          label="Persistent disk"
          htmlFor={`${id}-p`}
          error={errorAt("customizations.hangar.lifecycle.persistent")}
          hint={persistent === "false" ? "The disk is wiped on pause: the workspace, home directory and agent history are lost, including after an idle pause." : "Keep the workspace and home directory across pause and resume (the default)."}
        >
          <Select id={`${id}-p`} value={persistent} onChange={(e) => set(H("lifecycle", "persistent"), e.target.value === "" ? undefined : e.target.value === "true")}>
            <option value="">Default (keep the disk)</option>
            <option value="true">Yes, keep the disk</option>
            <option value="false">No, disk is wiped on pause</option>
          </Select>
        </Field>
        <Field label="Stop after idle" htmlFor={`${id}-idle`} error={errorAt("customizations.hangar.lifecycle.idleTimeout")} hint="Stop after this long with no client connected and no agent working: 30m, 2h, 7d" optional>
          <TextInput id={`${id}-idle`} value={str(lc.idleTimeout)} onChange={(e) => set(H("lifecycle", "idleTimeout"), e.target.value.trim() || undefined)} placeholder="2h" spellCheck={false} />
        </Field>
        <Field
          label="Delete after inactive (TTL)"
          htmlFor={`${id}-ttl`}
          error={errorAt("customizations.hangar.lifecycle.ttl")}
          hint="Delete this long after it was last used, paused or not. Deleting removes the disk: push your work. Must be longer than the idle pause."
          optional
        >
          <TextInput id={`${id}-ttl`} value={str(lc.ttl)} onChange={(e) => set(H("lifecycle", "ttl"), e.target.value.trim() || undefined)} placeholder="14d" spellCheck={false} />
        </Field>
      </div>
    </Section>
  );
}

/** `customizations.hangar.forges`: which connected forges' tokens the environment gets. None chosen means all of them. */
export function ForgesSection({ doc, edit, errorAt, forges }: SectionProps & { forges: ForgeView[] | undefined }) {
  const selected = readStrings(getIn(doc, H("forges")));
  const unknown = selected.filter((host) => forges && !forges.some((f) => f.host === host));
  if (forges && forges.length === 0 && selected.length === 0) return null;
  return (
    <Section
      title="Forges"
      paths={["customizations.hangar.forges"]}
      errorAt={errorAt}
      summary={selected.join(", ") || "every connected forge"}
      defaultOpen={selected.length > 0}
      description="Whose tokens the environment gets for git and the forge's API; none checked means every forge you've connected."
    >
      {!forges ? (
        <p className="muted small">Loading…</p>
      ) : (
        <div className="stack-xs">
          {forges.map((forge) => (
            <div key={forge.host} className="forge-choice">
              <Checkbox
                label={<span className="mono">{forge.host}</span>}
                hint={forge.label !== forge.host ? forge.label : undefined}
                checked={selected.includes(forge.host)}
                onChange={(on) => edit((t) => toggleInList(t, H("forges"), forge.host, on))}
              />
              <span className="forge-state small">
                {forge.connected ? (
                  <span className="state tone-ok">
                    <span className="dot" aria-hidden="true" />
                    <span>connected{forge.account ? ` as ${forge.account}` : ""}</span>
                  </span>
                ) : (
                  <>
                    <span className="state tone-muted">
                      <span className="dot" aria-hidden="true" />
                      <span>not connected</span>
                    </span>{" "}
                    · <Link href="/account">Connect in Account</Link>
                  </>
                )}
              </span>
            </div>
          ))}
          {unknown.map((host) => (
            <Checkbox key={host} label={<span className="mono">{host}</span>} hint="not configured on this broker" checked onChange={() => edit((t) => toggleInList(t, H("forges"), host, false))} />
          ))}
        </div>
      )}
      {errorAt("customizations.hangar.forges") && <p className="field-error">{errorAt("customizations.hangar.forges")}</p>}
    </Section>
  );
}

function RepoSection({ doc, set, errorAt }: SectionProps) {
  const id = useId();
  const repo = isObject(getIn(doc, H("repo"))) ? (getIn(doc, H("repo")) as JsonObject) : {};
  return (
    <Section title="Repository" paths={["customizations.hangar.repo"]} errorAt={errorAt} summary={str(repo.url) || undefined} defaultOpen={!!repo.url} description="Cloned by default; people can pick another when creating.">
      <div className="grid-2">
        <Field label="Git URL" htmlFor={`${id}-url`} error={errorAt("customizations.hangar.repo.url") ?? errorAt("customizations.hangar.repo")} optional>
          <TextInput id={`${id}-url`} className="mono" value={str(repo.url)} onChange={(e) => set(H("repo", "url"), e.target.value.trim() || undefined)} placeholder="https://git.example.internal/team/app.git" spellCheck={false} />
        </Field>
        <Field label="Ref" htmlFor={`${id}-ref`} optional>
          <TextInput id={`${id}-ref`} className="mono" value={str(repo.ref)} onChange={(e) => set(H("repo", "ref"), e.target.value.trim() || undefined)} placeholder="main" disabled={!repo.url} spellCheck={false} />
        </Field>
      </div>
    </Section>
  );
}

/** Environment instructions: the operator's block (always first, read-only) and this template's markdown. */
export function InstructionsSection({ doc, set, errorAt, preview }: SectionProps & { preview: SpecPreviewResponse | undefined }) {
  const id = useId();
  const value = getIn(doc, H("instructions"));
  const layered = isObject(value);
  const text = typeof value === "string" ? value : "";
  const operator = preview?.instructions?.operator;
  const placeholders = Object.entries(preview?.instructions?.placeholders ?? {});
  return (
    <Section
      title="Instructions"
      paths={["customizations.hangar.instructions"]}
      errorAt={errorAt}
      summary={text ? `${text.split("\n")[0]!.slice(0, 60)}` : operator ? "operator's only" : undefined}
      defaultOpen={!!text}
      description="What every agent reads first, outside the repository."
    >
      {operator && (
        <div className="stack-xs">
          <div className="small">
            <strong>From your operator</strong> <Badge tone="muted">always included</Badge>
          </div>
          <div className="codeblock">
            <pre className="wrap" aria-label="Operator instructions">
              {operator}
            </pre>
          </div>
        </div>
      )}
      {layered ? (
        <Callout tone="warn">This template keys instructions by layer; edit them in the JSON.</Callout>
      ) : (
        <Field label="This template's instructions" htmlFor={`${id}-text`} error={errorAt("customizations.hangar.instructions")} optional hint="Markdown, added after the operator's. Users can add their own after this in their overrides.">
          <TextArea id={`${id}-text`} rows={8} value={text} onChange={(e) => set(H("instructions"), e.target.value === "" ? undefined : e.target.value)} placeholder={"Run the test suite with `make test` before committing."} />
        </Field>
      )}
      {placeholders.length > 0 && (
        <details className="small">
          <summary>Placeholders</summary>
          <table className="placeholder-table">
            <tbody>
              {placeholders.map(([name, resolved]) => (
                <tr key={name}>
                  <td>
                    <code>{`{{${name}}}`}</code>
                  </td>
                  <td className="muted">{resolved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </Section>
  );
}

const SINGLE = ["pypi", "npm", "docker", "maven", "go"] as const;
const BY_RELEASE = ["apt", "rpm"] as const;
const LABELS: Record<string, string> = { pypi: "Python (pip, uv)", npm: "npm", docker: "Container images", maven: "Maven", go: "Go modules", apt: "Debian / Ubuntu (apt)", rpm: "RHEL / Rocky / Fedora (dnf, yum)" };

function RepoPicker({ ecosystem, value, placeholder, onChange, id }: { ecosystem: string; value: string; placeholder: string; onChange: (next: string) => void; id: string }) {
  const repos = useResource(() => api.artifactory.repositories(ecosystem), [ecosystem]);
  return (
    <>
      <TextInput id={id} className="mono" list={`${id}-repos`} value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder={placeholder} spellCheck={false} />
      <datalist id={`${id}-repos`}>
        {(repos.data ?? []).map((repo) => (
          <option key={repo.key} value={repo.key}>
            {repo.type.toLowerCase()}
          </option>
        ))}
      </datalist>
      {repos.error !== undefined && <p className="field-hint">{isApiError(repos.error) ? repos.error.message : "Can't list repositories"}</p>}
    </>
  );
}

/** Package sources: one default Artifactory repository per ecosystem; empty keeps the operator's. */
export function PackagesSection({ doc, set, errorAt, preview }: SectionProps & { preview: SpecPreviewResponse | undefined }) {
  const id = useId();
  const artifactory = preview?.artifactory;
  const packages = isObject(getIn(doc, H("packages"))) ? (getIn(doc, H("packages")) as JsonObject) : {};
  const overridden = Object.keys(packages);
  if (!artifactory && !overridden.length) return null;
  const operatorDefault = (eco: string) => artifactory?.defaults[eco];
  const ecosystems = [...SINGLE, ...BY_RELEASE].filter((eco) => operatorDefault(eco) !== undefined || eco in packages);
  return (
    <Section
      title="Package sources"
      paths={["customizations.hangar.packages"]}
      errorAt={errorAt}
      summary={overridden.length ? overridden.join(", ") : undefined}
      defaultOpen={overridden.length > 0}
      description={
        <>
          Each tool's default repository{artifactory ? <> in <span className="mono">{artifactory.url}</span></> : null}; agents find the rest with <code>find_package</code>.
        </>
      }
    >
      {artifactory && artifactory.allowRepos.join() !== "**" && (
        <p className="muted small">
          Your operator allows <code>{artifactory.allowRepos.join(", ")}</code>.
        </p>
      )}
      {ecosystems.length === 0 && <p className="muted small">Your operator hasn't set up any ecosystems in Artifactory.</p>}
      {ecosystems.map((eco) => {
        const path = `customizations.hangar.packages.${eco}`;
        const current = isObject(packages[eco]) ? (packages[eco] as JsonObject).default : undefined;
        const base = operatorDefault(eco);
        if ((BY_RELEASE as readonly string[]).includes(eco)) {
          const map = isObject(current) ? (Object.fromEntries(Object.entries(current).map(([k, v]) => [k, str(v)])) as Pairs) : {};
          const inherited = typeof base === "object" ? Object.entries(base).map(([release, repo]) => `${release}: ${repo}`).join(", ") : "";
          return (
            <div key={eco} className="stack-xs">
              <span className="field-label">{LABELS[eco]}</span>
              <p className="field-hint">{inherited ? `Operator defaults: ${inherited}.` : "The operator maps no releases; the environment picks a repository named after its release."} Add a release (e.g. {eco === "rpm" ? "rhel-9" : "debian-12"}) to override.</p>
              <KeyValueRows value={map} keyLabel="Release" valueLabel="Repository" keyPlaceholder="debian-12" valuePlaceholder="debian-bookworm" addLabel="Add release" onChange={(next) => set(H("packages", eco), Object.keys(next).length ? { default: next } : undefined)} />
              {errorAt(path) && <p className="field-error">{errorAt(path)}</p>}
            </div>
          );
        }
        return (
          <Field key={eco} label={LABELS[eco] ?? eco} htmlFor={`${id}-${eco}`} error={errorAt(path)} optional hint={typeof base === "string" ? `Empty uses the operator's ${base}.` : "Not configured by your operator."}>
            <RepoPicker id={`${id}-${eco}`} ecosystem={eco} value={str(current)} placeholder={typeof base === "string" ? base : ""} onChange={(next) => set(H("packages", eco), next ? { default: next } : undefined)} />
          </Field>
        );
      })}
    </Section>
  );
}
