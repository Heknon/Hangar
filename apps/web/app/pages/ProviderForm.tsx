import { useId, useRef, useState, type ReactNode } from "react";
import { fieldShown, fillSetup, providerInputFrom, type ProviderFormField, type ProviderInput, type ProviderKindView, type ProviderTestResult, type ProviderUpdate, type ProviderView } from "@hangar/protocol";
import { ProbesSection, ProbeTable, Waiting } from "../components/Probes.tsx";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { parseKubeconfig } from "../lib/kubeconfig.ts";
import { Icon } from "../components/icons.tsx";
import { Button, Callout, Checkbox, CodeBlock, cx, ErrorState, Field, Loading, Segmented, Select, TextArea, TextInput, useToast } from "../components/ui.tsx";

/**
 * Adding or editing a user provider of any kind. The form is the kind's own description (GET /v1/provider-kinds):
 * its fields, which apply when, its setup steps and the access it needs. Nothing here knows a kind; a kind the
 * broker adds shows up here as it is.
 */

const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
type Values = Record<string, string | boolean>;
type Problem = { path: string; message: string };

export function ProviderFormPage({ name }: { name?: string }) {
  const kinds = useResource(() => api.providers.kinds(), []);
  const list = useResource(() => (name ? api.providers.list() : Promise.resolve([])), [name]);
  const error = kinds.error ?? list.error;
  if (error !== undefined) return <div className="page"><ErrorState error={error} onRetry={() => (kinds.reload(), list.reload())} /></div>;
  if (!kinds.data || !list.data) return <div className="page"><Loading /></div>;
  if (kinds.data.length === 0)
    return (
      <div className="page">
        <Callout tone="warn" title="This Hangar doesn't let users add providers">
          Your operator has turned user providers off. <Link href="/providers">Back to providers</Link>
        </Callout>
      </div>
    );
  if (!name) return <ProviderForm kinds={kinds.data} />;
  const existing = list.data.find((p) => p.name === name);
  const kind = existing && kinds.data.find((k) => k.kind === existing.kind);
  if (!existing || existing.scope !== "user" || !kind)
    return (
      <div className="page">
        <Callout tone="warn" title={!existing ? `No provider named ${name}` : existing.scope !== "user" ? `${name} is managed by your operator` : `This Hangar no longer offers ${existing.kind} providers`}>
          <Link href="/providers">Back to providers</Link>
        </Callout>
      </div>
    );
  return <ProviderForm kinds={[kind]} existing={existing} />;
}

/** A kind's empty form: each field's default, or nothing. */
function initial(kind: ProviderKindView): Values {
  const values: Values = {};
  for (const field of kind.fields) values[field.key] = field.default ?? (field.type === "boolean" ? false : "");
  return values;
}

/** An existing provider's form: its settings as the view returns them; credentials are write-only and stay empty. */
function fromView(kind: ProviderKindView, view: ProviderView): Values {
  const values = initial(kind);
  for (const field of kind.fields) {
    if (field.key === "auth.method" && view.authMethod) values[field.key] = view.authMethod;
    if (field.key.startsWith("auth.")) continue;
    const value = view[field.key];
    if (typeof value === "string" || typeof value === "boolean") values[field.key] = value;
    else if (Array.isArray(value)) values[field.key] = value.join(", ");
  }
  return values;
}

/** The kind's fields that are filled in but empty, or do not match their pattern. */
export function problems(kind: ProviderKindView, values: Values, options: { keepCredentials: boolean }): Problem[] {
  const found: Problem[] = [];
  for (const field of kind.fields) {
    if (!fieldShown(field, values) || field.type === "boolean" || field.type === "choice") continue;
    if (field.key.startsWith("auth.") && options.keepCredentials) continue;
    const value = String(values[field.key] ?? "").trim();
    if (!value) {
      if (field.required) found.push({ path: field.key, message: `${field.label} is needed.` });
      continue;
    }
    if (field.pattern && field.type !== "list" && !new RegExp(field.pattern.regex).test(value)) found.push({ path: field.key, message: field.pattern.message });
    if (field.type === "url" && !URL.canParse(value)) found.push({ path: field.key, message: "A URL, like https://example.com" });
  }
  return found;
}

function ProviderForm({ kinds, existing }: { kinds: ProviderKindView[]; existing?: ProviderView }) {
  const id = useId();
  const toast = useToast();
  const now = useNow(30_000);
  const [kindName, setKindName] = useState(existing?.kind ?? kinds[0]!.kind);
  const kind = kinds.find((k) => k.kind === kindName) ?? kinds[0]!;
  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  // Each kind keeps what was typed for it while another is picked.
  const [valuesByKind, setValuesByKind] = useState<Record<string, Values>>(() => (existing ? { [kind.kind]: fromView(kind, existing) } : {}));
  const values = valuesByKind[kind.kind] ?? initial(kind);
  const set = (key: string, value: string | boolean) => setValuesByKind((all) => ({ ...all, [kind.kind]: { ...(all[kind.kind] ?? initial(kind)), [key]: value } }));
  const [advanced, setAdvanced] = useState(() => kind.fields.some((f) => f.advanced && !!existing && hasValue(existing[f.key])));
  const [error, setError] = useState<ApiError | Problem>();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<number>();
  const [test, setTest] = useState<ProviderTestResult | undefined>(existing?.lastTest);
  const [testIsDraft, setTestIsDraft] = useState(false);

  const shown = kind.fields.filter((f) => fieldShown(f, values));
  const credentialTyped = shown.some((f) => f.key.startsWith("auth.") && f.type !== "choice" && String(values[f.key] ?? "").trim());
  const methodField = kind.fields.find((f) => f.key === "auth.method");
  const sameMethod = !methodField || values["auth.method"] === existing?.authMethod;
  /** On edit, credentials are write-only: they are sent only when new ones were typed. */
  const keepCredentials = !!existing && sameMethod && !credentialTyped;

  const input = () => {
    const built = providerInputFrom(kind.fields, values, { withAuth: !keepCredentials });
    // "The kubeconfig's current context", chosen on an edit, is sent as "" (empty alone keeps the stored one).
    const auth = built.auth as Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(auth ?? {})) if (value === CURRENT_CHOICE) auth![key] = "";
    return { kind: kind.kind, ...(description.trim() ? { description: description.trim() } : {}), ...built };
  };

  const validate = (): Problem | undefined => {
    if (!existing && !NAME.test(name)) return { path: "name", message: "Use lowercase letters, digits and dashes." };
    return problems(kind, values, { keepCredentials })[0];
  };

  const runTest = async () => {
    const problem = validate();
    if (problem) return setError(problem);
    setError(undefined);
    setTesting(Date.now());
    try {
      setTest(existing ? await api.providers.testSaved(existing.name, input() as ProviderUpdate) : await api.providers.testDraft({ name, ...input() } as ProviderInput));
      setTestIsDraft(true);
    } catch (e) {
      if (isApiError(e) && e.path) setError(e);
      else toast.error(e);
    } finally {
      setTesting(undefined);
    }
  };

  const save = async () => {
    const problem = validate();
    if (problem) return setError(problem);
    setError(undefined);
    setSaving(true);
    try {
      const saved = existing ? await api.providers.update(existing.name, input() as ProviderUpdate) : await api.providers.create({ name, ...input() } as ProviderInput);
      toast.ok(existing ? `Saved ${saved.name}` : `Added ${saved.name}`);
      navigate("/providers");
    } catch (e) {
      if (isApiError(e)) setError(e);
      else toast.error(e);
    } finally {
      setSaving(false);
    }
  };

  const err = (path: string) => (error && (error.path === path || error.path?.startsWith(`${path}.`)) ? error.message : undefined);
  const onField = (path: string | undefined) => !!path && (path === "name" || kind.fields.some((f) => f.key === path && fieldShown(f, values)));
  const render = (field: ProviderFormField) => (
    <FieldInput
      key={field.key}
      id={`${id}-${field.key}`}
      field={field}
      value={values[field.key]}
      values={values}
      onChange={(v) => set(field.key, v)}
      error={err(field.key) ?? (field.key === "auth.method" ? undefined : field.key.startsWith("auth.") && error?.path === "auth" ? error.message : undefined)}
      stored={!!existing && sameMethod && field.key.startsWith("auth.") && field.type !== "choice"}
    />
  );
  const main = shown.filter((f) => !f.advanced);
  const extra = shown.filter((f) => f.advanced);
  const credentials = main.filter((f) => f.key.startsWith("auth."));
  const settings = main.filter((f) => !f.key.startsWith("auth."));

  return (
    <div className="page page-wide">
      <header className="page-header">
        <div>
          <p className="crumbs">
            <Link href="/providers">Providers</Link> <Icon name="chevronRight" size={12} /> {existing ? existing.name : "New"}
          </p>
          <h1>{existing ? `Edit ${existing.name}` : "Add a provider"}</h1>
          <p className="page-description">Where Hangar creates environments, using credentials you give it.</p>
        </div>
      </header>
      <div className="split">
        <form
          className="stack card form-card"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          noValidate
        >
          <div className="grid-2">
            <Field label="Name" htmlFor={`${id}-name`} error={err("name")} hint={existing ? "Names can't change." : "How you pick it when creating environments"}>
              <TextInput id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} disabled={!!existing} placeholder="prod-k8s" spellCheck={false} maxLength={40} invalid={!!err("name")} />
            </Field>
            <Field label="Description" htmlFor={`${id}-desc`} optional>
              <TextInput id={`${id}-desc`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Team namespace, us-east-1" maxLength={200} />
            </Field>
          </div>

          <div className="field">
            <span className="field-label">Kind</span>
            {existing ? (
              <p>{kind.label}</p>
            ) : kinds.length <= 4 ? (
              <Segmented label="Kind" value={kind.kind} onChange={setKindName} options={kinds.map((k) => ({ value: k.kind, label: k.label }))} />
            ) : (
              <Select aria-label="Kind" value={kind.kind} onChange={(e) => setKindName(e.target.value)}>
                {kinds.map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.label}
                  </option>
                ))}
              </Select>
            )}
            <p className="field-hint">{kind.description}</p>
          </div>

          {credentials.length > 0 && (
            <fieldset className="fieldset">
              <legend>Credentials</legend>
              {credentials.map(render)}
            </fieldset>
          )}
          <div className="grid-2 provider-fields">{settings.map(render)}</div>

          {extra.length > 0 && (
            <section className="advanced">
              <button type="button" className="disclosure" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
                <Icon name={advanced ? "chevronDown" : "chevronRight"} size={14} /> Advanced
              </button>
              {advanced && <div className="grid-2">{extra.map(render)}</div>}
            </section>
          )}

          {error && !onField(error.path) && !(error.path?.startsWith("auth") && credentials.length) && (
            <Callout tone="bad" title="Couldn't save">
              {error.message}
            </Callout>
          )}

          <div aria-live="polite">{test && <TestResults result={test} draft={testIsDraft} now={now} />}</div>

          {testing !== undefined && <Waiting since={testing}>Testing the connection and access, then what it allows for disk snapshots and fork.</Waiting>}

          <div className="form-actions">
            <Link className="btn btn-ghost" href="/providers">
              Cancel
            </Link>
            <Button icon="refresh" busy={testing !== undefined} onClick={runTest}>
              Test connection
            </Button>
            <Button type="submit" variant="primary" busy={saving}>
              {existing ? "Save" : "Add provider"}
            </Button>
          </div>

          {/* What its saved settings can do, after the form: it is about the provider, not the edit. */}
          {existing && (
            <ProbesSection
              key={test?.testedAt ?? ""}
              provider={existing.name}
              probes={!testIsDraft && test?.probe ? [test.probe, ...(existing.probes ?? []).filter((p) => JSON.stringify(p.scope) !== JSON.stringify(test.probe!.scope))] : existing.probes}
              now={now}
            />
          )}
        </form>
        <aside className="help card">
          <SetupHelp kind={kind} values={values} />
        </aside>
      </div>
    </div>
  );
}

const hasValue = (value: unknown) => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== "" && value !== false);

/** The value of "the kubeconfig's current context" chosen on an edit: sent as "", which the broker reads as that. */
export const CURRENT_CHOICE = ":current";

/** The most text read for a field's choices (a kubeconfig): one larger is not read, and the field is a text box. */
const CHOICES_MAX = 256 * 1024;

/** A field's likely values from another field (choicesFrom), read here: a kubeconfig's contexts. */
export function choicesFor(field: ProviderFormField, values: Values): { value: string; label: string }[] | undefined {
  const source = field.choicesFrom && values[field.choicesFrom.key];
  if (typeof source !== "string" || !source.trim() || source.length > CHOICES_MAX) return undefined;
  try {
    const parsed = parseKubeconfig(source);
    if (!parsed.contexts.length) return undefined;
    return parsed.contexts.map((c) => ({ value: c.name, label: `${c.name}${c.server ? ` (${c.server})` : ""}${c.name === parsed.currentContext ? ", current" : ""}` }));
  } catch {
    return undefined;
  }
}

/** One field of a kind's form, by its type. */
function FieldInput({ id, field, value, values, onChange, error, stored }: { id: string; field: ProviderFormField; value: string | boolean | undefined; values: Values; onChange: (value: string | boolean) => void; error?: string | undefined; stored: boolean }) {
  const text = typeof value === "string" ? value : "";
  const keep = stored ? "Stored. Leave empty to keep it." : undefined;
  const optional = !field.required && field.type !== "choice";
  const choices = field.type === "text" ? choicesFor(field, values) : undefined;
  if (choices)
    return (
      <Field label={field.label} htmlFor={id} error={error} hint={field.hint} optional={optional}>
        <Select id={id} className={field.code ? "mono" : undefined} value={text} onChange={(e) => onChange(e.target.value)}>
          <option value="">{stored ? "Keep the stored one" : "The kubeconfig's current context"}</option>
          {stored && <option value={CURRENT_CHOICE}>The kubeconfig's current context</option>}
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
          {text && text !== CURRENT_CHOICE && !choices.some((c) => c.value === text) && <option value={text}>{text} (not in this kubeconfig)</option>}
        </Select>
      </Field>
    );
  if (field.type === "choice")
    return (
      <div className="field field-wide">
        <span className="field-label">{field.label}</span>
        <Segmented label={field.label} value={text} onChange={onChange} options={(field.options ?? []).map((o) => ({ value: o.value, label: o.label }))} />
        {field.hint && <p className="field-hint">{field.hint}</p>}
      </div>
    );
  if (field.type === "boolean")
    return (
      <div className="field-wide stack-sm">
        <Checkbox label={field.label} hint={field.hint} checked={value === true} onChange={onChange} />
        {value === true && field.caution && (
          <Callout tone="warn" title={field.caution.title}>
            {field.caution.text}
          </Callout>
        )}
      </div>
    );
  if (field.type === "multiline")
    return (
      <div className="field-wide">
        <PemField id={id} label={field.label} value={text} onChange={onChange} error={error} placeholder={keep ?? field.placeholder} hint={field.hint} optional={optional} file={field.file} secret={field.masked} code={field.code} rows={field.key.startsWith("auth.") ? 5 : 3} />
      </div>
    );
  return (
    <Field label={field.label} htmlFor={id} error={error} hint={field.hint} optional={optional}>
      <TextInput
        id={id}
        type={field.type === "secret" ? "password" : "text"}
        inputMode={field.type === "url" ? "url" : undefined}
        className={field.code ? "mono" : undefined}
        autoComplete="off"
        spellCheck={false}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        placeholder={keep ?? field.placeholder}
        invalid={!!error}
      />
    </Field>
  );
}

function PemField({
  id,
  label,
  value,
  onChange,
  error,
  placeholder,
  hint,
  optional,
  file,
  rows = 4,
  secret,
  code,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string | undefined;
  placeholder?: string | undefined;
  hint?: ReactNode;
  optional?: boolean;
  file?: boolean | undefined;
  rows?: number;
  secret?: boolean | undefined;
  code?: boolean | undefined;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <Field label={label} htmlFor={id} error={error} hint={hint} optional={optional}>
      <div className="pem">
        <TextArea id={id} className={cx(code && "mono", secret && value && "secret-text")} rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} autoComplete="off" invalid={!!error} />
        {(file || value) && (
          <div className="pem-actions">
            {file && (
              <Button size="sm" variant="ghost" icon="upload" onClick={() => picker.current?.click()}>
                From file
              </Button>
            )}
            {value && (
              <Button size="sm" variant="ghost" icon="x" onClick={() => onChange("")}>
                Clear
              </Button>
            )}
            <input
              ref={picker}
              type="file"
              hidden
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) onChange(await f.text());
                e.target.value = "";
              }}
            />
          </div>
        )}
      </div>
    </Field>
  );
}

function TestResults({ result, draft, now }: { result: ProviderTestResult; draft: boolean; now: number }) {
  // Unsaved settings: what they would allow for disk snapshots and fork, before saving. Saved ones show it
  // below the form ("Snapshots and fork"), so it is not said twice.
  const probe = draft ? result.probe : undefined;
  return (
    <section className={cx("test-results", result.ok ? "test-ok" : "test-bad")}>
      <header>
        <Icon name={result.ok ? "check" : "alert"} size={16} />
        <strong>{result.ok ? "Connection works" : "Connection test failed"}</strong>
        <span className="muted small">
          {draft ? "with these settings" : "saved settings"} · {relativeTime(result.testedAt, now)}
        </span>
      </header>
      <ul className="checklist">
        {result.checks.map((c) => {
          const skipped = !c.ok && /^skipped/i.test(c.message);
          const warning = !c.ok && !skipped && c.warning === true;
          return (
            <li key={c.name} className={skipped ? "check-skip" : warning ? "check-warn" : c.ok ? "check-ok" : "check-bad"}>
              <span className="check-mark" aria-label={skipped ? "skipped" : warning ? "warning" : c.ok ? "passed" : "failed"}>
                <Icon name={skipped ? "dots" : warning ? "alert" : c.ok ? "check" : "x"} size={12} />
              </span>
              <div>
                <strong>{c.name}</strong>
                <p>{c.message}</p>
              </div>
            </li>
          );
        })}
      </ul>
      {probe && (
        <div className="stack-xs">
          <strong className="small">Snapshots and fork</strong>
          <ProbeTable probe={probe} now={now} />
        </div>
      )}
    </section>
  );
}

/** The kind's setup steps, filled in with what the form says so far, and the access it needs. */
function SetupHelp({ kind, values }: { kind: ProviderKindView; values: Values }) {
  const [open, setOpen] = useState(false);
  const setup = kind.setup;
  const fill = (text: string) => fillSetup(text, values, setup?.defaults);
  return (
    <div className="stack-sm">
      {setup ? (
        <>
          <h2 className="section-title">{setup.title}</h2>
          {setup.steps.map((step, i) => (
            <div key={i} className="stack-xs">
              <p className="small">{fill(step.text)}</p>
              {step.code && <CodeBlock code={fill(step.code)} {...(step.copy ? { label: step.copy } : {})} />}
            </div>
          ))}
          {setup.note && <p className="muted small">{fill(setup.note)}</p>}
        </>
      ) : (
        <p className="small">{kind.description}</p>
      )}
      {kind.permissions.length > 0 && (
        <section className="advanced">
          <button type="button" className="disclosure" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /> What Hangar needs, and why
          </button>
          {open && (
            <ul className="permission-list">
              {kind.permissions.map((p) => (
                <li key={p.name}>
                  <code>{p.name}</code> {p.verbs && <span className="muted small">{p.verbs.join(", ")}</span>}
                  {p.need !== "required" && <span className="badge badge-muted">optional</span>}
                  <p className="small muted">{p.why}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
