import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ProbesSection, ProbeTable, Waiting } from "../components/Probes.tsx";
import type { ClusterAuth, ProviderInput, ProviderTestResult, ProviderUpdate, ProviderView } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import type { ParsedKubeconfig } from "../lib/kubeconfig.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { relativeTime } from "../lib/format.ts";
import { Link, navigate } from "../lib/router.tsx";
import { Icon } from "../components/icons.tsx";
import { Button, Callout, Checkbox, CodeBlock, cx, ErrorState, Field, Loading, Segmented, Select, TextArea, TextInput, useToast } from "../components/ui.tsx";
import { KIND_LABEL } from "./Providers.tsx";

type Method = ClusterAuth["method"];
const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

interface Form {
  name: string;
  description: string;
  kind: "kubernetes" | "openshift";
  apiServer: string;
  namespace: string;
  method: Method;
  token: string;
  certificate: string;
  key: string;
  kubeconfig: string;
  context: string;
  caCertificate: string;
  insecureSkipTlsVerify: boolean;
  bundleImage: string;
  storageClass: string;
  runtimeClassName: string;
  imagePullSecrets: string;
}

const EMPTY: Form = {
  name: "",
  description: "",
  kind: "kubernetes",
  apiServer: "",
  namespace: "",
  method: "token",
  token: "",
  certificate: "",
  key: "",
  kubeconfig: "",
  context: "",
  caCertificate: "",
  insecureSkipTlsVerify: false,
  bundleImage: "",
  storageClass: "",
  runtimeClassName: "",
  imagePullSecrets: "",
};

function fromView(p: ProviderView): Form {
  return {
    ...EMPTY,
    name: p.name,
    description: p.description ?? "",
    kind: p.kind === "openshift" ? "openshift" : "kubernetes",
    apiServer: p.apiServer ?? "",
    namespace: p.namespace ?? "",
    method: p.authMethod ?? "token",
    caCertificate: p.caCertificate ?? "",
    insecureSkipTlsVerify: p.insecureSkipTlsVerify,
    bundleImage: p.bundleImage ?? "",
    storageClass: p.storageClass ?? "",
    runtimeClassName: p.runtimeClassName ?? "",
    imagePullSecrets: p.imagePullSecrets.join(", "),
  };
}

export function ProviderFormPage({ name }: { name?: string }) {
  const list = useResource(() => (name ? api.providers.list() : Promise.resolve([])), [name]);
  if (!name) return <ProviderForm />;
  if (list.error !== undefined) return <div className="page"><ErrorState error={list.error} onRetry={list.reload} /></div>;
  if (!list.data) return <div className="page"><Loading /></div>;
  const existing = list.data.find((p) => p.name === name);
  if (!existing || existing.scope !== "user")
    return (
      <div className="page">
        <Callout tone="warn" title={existing ? `${name} is managed by your operator` : `No provider named ${name}`}>
          <Link href="/providers">Back to providers</Link>
        </Callout>
      </div>
    );
  return <ProviderForm existing={existing} />;
}

function ProviderForm({ existing }: { existing?: ProviderView }) {
  const id = useId();
  const toast = useToast();
  const now = useNow(30_000);
  const [form, setForm] = useState<Form>(() => (existing ? fromView(existing) : EMPTY));
  const [advanced, setAdvanced] = useState(!!(existing && (existing.bundleImage || existing.storageClass || existing.runtimeClassName || existing.imagePullSecrets.length)));
  const [error, setError] = useState<ApiError | { path: string; message: string }>();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<number>();
  const [test, setTest] = useState<ProviderTestResult | undefined>(existing?.lastTest);
  const [testIsDraft, setTestIsDraft] = useState(false);
  const up = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  // The YAML parser is only needed for kubeconfig auth, so it loads on demand.
  const [kubeParser, setKubeParser] = useState<typeof import("../lib/kubeconfig.ts")>();
  useEffect(() => {
    if (form.method === "kubeconfig" && !kubeParser) void import("../lib/kubeconfig.ts").then(setKubeParser);
  }, [form.method, kubeParser]);
  const kube = useMemo((): { parsed?: ParsedKubeconfig; error?: string } => {
    if (form.method !== "kubeconfig" || !form.kubeconfig.trim() || !kubeParser) return {};
    try {
      return { parsed: kubeParser.parseKubeconfig(form.kubeconfig) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [form.method, form.kubeconfig, kubeParser]);
  const contextName = form.context || kube.parsed?.currentContext || kube.parsed?.contexts[0]?.name || "";
  const context = kube.parsed?.contexts.find((c) => c.name === contextName);

  const storedMethod = existing?.authMethod;
  const secretTyped = form.method === "token" ? !!form.token.trim() : form.method === "clientCertificate" ? !!(form.certificate.trim() || form.key.trim()) : !!form.kubeconfig.trim();
  /** On edit, credentials are write-only: send auth only when the user typed a new one. */
  const keepStored = !!existing && form.method === storedMethod && !secretTyped;

  const auth = (): ClusterAuth | undefined => {
    if (keepStored) return undefined;
    if (form.method === "token") return { method: "token", token: form.token.trim() };
    if (form.method === "clientCertificate") return { method: "clientCertificate", certificate: form.certificate.trim(), key: form.key.trim() };
    return { method: "kubeconfig", kubeconfig: form.kubeconfig, ...(contextName ? { context: contextName } : {}) };
  };

  const settings = (): Omit<ProviderUpdate, "auth"> => ({
    kind: form.kind,
    namespace: form.namespace.trim(),
    insecureSkipTlsVerify: form.insecureSkipTlsVerify,
    imagePullSecrets: form.imagePullSecrets.split(/[\s,]+/).filter(Boolean),
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    ...(form.method !== "kubeconfig" && form.apiServer.trim() ? { apiServer: form.apiServer.trim() } : {}),
    ...(form.caCertificate.trim() ? { caCertificate: form.caCertificate.trim() } : {}),
    ...(form.bundleImage.trim() ? { bundleImage: form.bundleImage.trim() } : {}),
    ...(form.storageClass.trim() ? { storageClass: form.storageClass.trim() } : {}),
    ...(form.runtimeClassName.trim() ? { runtimeClassName: form.runtimeClassName.trim() } : {}),
  });

  const validate = (): { path: string; message: string } | undefined => {
    if (!existing && !NAME.test(form.name)) return { path: "name", message: "Use lowercase letters, digits and dashes." };
    if (form.method !== "kubeconfig" && !/^https:\/\/.+/.test(form.apiServer.trim())) return { path: "apiServer", message: "An https:// URL, e.g. https://api.cluster.example:6443" };
    if (!NAME.test(form.namespace.trim())) return { path: "namespace", message: "A namespace name: lowercase letters, digits and dashes." };
    if (!keepStored) {
      if (form.method === "token" && !form.token.trim()) return { path: "auth.token", message: "Paste the service account token." };
      if (form.method === "clientCertificate" && !form.certificate.trim()) return { path: "auth.certificate", message: "Paste the client certificate (PEM)." };
      if (form.method === "clientCertificate" && !form.key.trim()) return { path: "auth.key", message: "Paste the private key (PEM)." };
      if (form.method === "kubeconfig" && (!form.kubeconfig.trim() || kube.error)) return { path: "auth.kubeconfig", message: kube.error ?? "Paste or upload a kubeconfig." };
    }
    return undefined;
  };

  const runTest = async () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setError(undefined);
    setTesting(Date.now());
    try {
      const a = auth();
      if (existing && !a) {
        // Unsaved settings can only be tested with a credential (the stored one is write-only),
        // so without a newly typed one this tests what is saved.
        setTest(await api.providers.testSaved(existing.name));
        setTestIsDraft(false);
      } else {
        const name = existing?.name ?? form.name;
        setTest(await api.providers.testDraft({ name, ...settings(), auth: a! } as ProviderInput));
        setTestIsDraft(true);
      }
    } catch (e) {
      if (isApiError(e) && e.path) setError(e);
      else toast.error(e);
    } finally {
      setTesting(undefined);
    }
  };

  const save = async () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setError(undefined);
    setSaving(true);
    try {
      const a = auth();
      const saved = existing ? await api.providers.update(existing.name, { ...settings(), ...(a ? { auth: a } : {}) }) : await api.providers.create({ name: form.name, ...settings(), auth: a! });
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
  const stored = (method: Method) => (existing && storedMethod === method ? "Stored. Leave empty to keep it." : undefined);
  const cli = form.kind === "openshift" ? "oc" : "kubectl";
  const namespace = form.namespace.trim() || (context?.namespace ?? "hangar-envs");

  return (
    <div className="page page-wide">
      <header className="page-header">
        <div>
          <p className="crumbs">
            <Link href="/providers">Providers</Link> <Icon name="chevronRight" size={12} /> {existing ? existing.name : "New"}
          </p>
          <h1>{existing ? `Edit ${existing.name}` : "Add a provider"}</h1>
          <p className="page-description">A cluster namespace Hangar creates environments in, using credentials you give it.</p>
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
              <TextInput id={`${id}-name`} value={form.name} onChange={(e) => up("name", e.target.value.toLowerCase())} disabled={!!existing} placeholder="prod-k8s" spellCheck={false} maxLength={40} invalid={!!err("name")} />
            </Field>
            <Field label="Description" htmlFor={`${id}-desc`} optional>
              <TextInput id={`${id}-desc`} value={form.description} onChange={(e) => up("description", e.target.value)} placeholder="EKS us-east-1, team namespace" maxLength={200} />
            </Field>
          </div>

          <div className="field">
            <span className="field-label">Kind</span>
            <Segmented
              label="Kind"
              value={form.kind}
              onChange={(k) => up("kind", k)}
              options={[
                { value: "kubernetes", label: "Kubernetes" },
                { value: "openshift", label: "OpenShift" },
              ]}
            />
            <p className="field-hint">
              {form.kind === "openshift"
                ? "OpenShift runs environments under the restricted security context: a random non-root UID, no privilege escalation. Images must work without root; remoteUser is ignored and root-only runtimes like sshd are skipped."
                : "Any conformant Kubernetes (EKS, GKE, AKS, k3s, …). Environments run as the template's remoteUser; init can run as root to set it up."}
            </p>
          </div>

          <fieldset className="fieldset">
            <legend>Authentication</legend>
            <Segmented
              label="Authentication method"
              value={form.method}
              onChange={(m) => up("method", m)}
              options={[
                { value: "token", label: "Service account token" },
                { value: "clientCertificate", label: "Client certificate" },
                { value: "kubeconfig", label: "Kubeconfig" },
              ]}
            />
            {form.method === "token" && (
              <Field label="Token" htmlFor={`${id}-token`} error={err("auth.token") ?? err("auth")} hint={stored("token") ? undefined : `From ${cli} create token, see the guide on the right.`}>
                <TextInput id={`${id}-token`} type="password" className="mono" autoComplete="off" value={form.token} onChange={(e) => up("token", e.target.value)} placeholder={stored("token") ?? "eyJhbGciOiJSUzI1NiIsImtpZCI6…"} invalid={!!err("auth.token")} />
              </Field>
            )}
            {form.method === "clientCertificate" && (
              <div className="grid-2">
                <PemField id={`${id}-cert`} label="Client certificate" value={form.certificate} onChange={(v) => up("certificate", v)} error={err("auth.certificate")} placeholder={stored("clientCertificate") ?? "-----BEGIN CERTIFICATE-----"} />
                <PemField id={`${id}-key`} label="Private key" value={form.key} onChange={(v) => up("key", v)} error={err("auth.key")} placeholder={stored("clientCertificate") ?? "-----BEGIN EC PRIVATE KEY-----"} secret />
              </div>
            )}
            {form.method === "kubeconfig" && (
              <>
                <PemField
                  id={`${id}-kc`}
                  label="Kubeconfig"
                  value={form.kubeconfig}
                  onChange={(v) => {
                    up("kubeconfig", v);
                    up("context", "");
                  }}
                  error={err("auth.kubeconfig") ?? kube.error}
                  placeholder={stored("kubeconfig") ?? "apiVersion: v1\nkind: Config\nclusters: …"}
                  accept=".yaml,.yml,.conf,.config,text/yaml"
                  hint="Parsed here in your browser to list contexts. Prefer a kubeconfig for a service account: personal ones expire."
                  rows={6}
                  secret
                />
                {kube.parsed && (
                  <div className="grid-2">
                    <Field label="Context" htmlFor={`${id}-ctx`} hint={context?.server ? <>Server <code>{context.server}</code></> : undefined}>
                      <Select id={`${id}-ctx`} value={contextName} onChange={(e) => up("context", e.target.value)}>
                        {kube.parsed.contexts.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                            {c.name === kube.parsed?.currentContext ? " (current)" : ""}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    {context?.namespace && context.namespace !== form.namespace && (
                      <div className="field field-action">
                        <Button size="sm" onClick={() => up("namespace", context.namespace!)}>
                          Use namespace {context.namespace}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                {(context?.userAuth === "exec" || context?.userAuth === "authProvider") && (
                  <Callout tone="warn" title="This context signs in with an external command">
                    The broker can't run <code>{context.userAuth === "exec" ? "exec" : "auth-provider"}</code> plugins (kubelogin, gcloud, aws). Use a service account token instead.
                  </Callout>
                )}
              </>
            )}
          </fieldset>

          <div className="grid-2">
            {form.method !== "kubeconfig" ? (
              <Field label="API server" htmlFor={`${id}-api`} error={err("apiServer")} hint={`${cli} cluster-info shows it`}>
                <TextInput id={`${id}-api`} className="mono" inputMode="url" value={form.apiServer} onChange={(e) => up("apiServer", e.target.value)} placeholder="https://api.cluster.example:6443" spellCheck={false} invalid={!!err("apiServer")} />
              </Field>
            ) : (
              <Field label="API server" hint="Taken from the kubeconfig context">
                <TextInput className="mono" value={context?.server ?? ""} disabled placeholder="from kubeconfig" />
              </Field>
            )}
            <Field label="Namespace" htmlFor={`${id}-ns`} error={err("namespace")} hint="Environments, their secrets and disks live here">
              <TextInput id={`${id}-ns`} className="mono" value={form.namespace} onChange={(e) => up("namespace", e.target.value)} placeholder="hangar-envs" spellCheck={false} invalid={!!err("namespace")} />
            </Field>
          </div>

          <PemField
            id={`${id}-ca`}
            label="CA certificate"
            value={form.caCertificate}
            onChange={(v) => up("caCertificate", v)}
            error={err("caCertificate")}
            placeholder="-----BEGIN CERTIFICATE-----"
            optional
            hint="For clusters with a private CA. Leave empty to use the system trust store (and the kubeconfig's CA, if any)."
            rows={3}
          />
          <Checkbox label="Skip TLS verification" hint="Not recommended." checked={form.insecureSkipTlsVerify} onChange={(v) => up("insecureSkipTlsVerify", v)} />
          {form.insecureSkipTlsVerify && (
            <Callout tone="warn" title="Credentials can be intercepted">
              Without verification, anyone between the broker and the cluster can impersonate the API server and capture the token. Paste the cluster's CA certificate instead.
            </Callout>
          )}

          <section className="advanced">
            <button type="button" className="disclosure" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
              <Icon name={advanced ? "chevronDown" : "chevronRight"} size={14} /> Advanced
            </button>
            {advanced && (
              <div className="grid-2">
                <Field label="Bundle image" htmlFor={`${id}-bundle`} optional hint="Where the cluster pulls Hangar's runtime bundle; defaults to the broker's. Mirror it into your Artifactory registry on an air-gapped cluster, e.g. artifactory.corp/docker-local/hangar-bundle:0.1.0">
                  <TextInput id={`${id}-bundle`} className="mono" value={form.bundleImage} onChange={(e) => up("bundleImage", e.target.value)} placeholder="registry.internal/hangar/bundle:0.1.0" spellCheck={false} />
                </Field>
                <Field label="Storage class" htmlFor={`${id}-sc`} optional hint="For persistent disks">
                  <TextInput id={`${id}-sc`} className="mono" value={form.storageClass} onChange={(e) => up("storageClass", e.target.value)} placeholder="gp3" spellCheck={false} />
                </Field>
                <Field label="Runtime class" htmlFor={`${id}-rc`} optional hint="e.g. gvisor or kata for sandboxed isolation">
                  <TextInput id={`${id}-rc`} className="mono" value={form.runtimeClassName} onChange={(e) => up("runtimeClassName", e.target.value)} placeholder="gvisor" spellCheck={false} />
                </Field>
                <Field label="Image pull secrets" htmlFor={`${id}-ips`} optional hint="Secret names in the namespace, comma separated. Environment and bundle images from a private registry such as Artifactory need one (kubectl create secret docker-registry …); Test checks that each exists.">
                  <TextInput id={`${id}-ips`} className="mono" value={form.imagePullSecrets} onChange={(e) => up("imagePullSecrets", e.target.value)} placeholder="artifactory-pull" spellCheck={false} />
                </Field>
              </div>
            )}
          </section>

          {error && !["name", "apiServer", "namespace", "caCertificate"].some((p) => error.path === p) && !error.path?.startsWith("auth") && (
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
          <RbacHelp kind={form.kind} namespace={namespace} />
        </aside>
      </div>
    </div>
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
  accept = ".pem,.crt,.cer,.key,text/plain",
  rows = 4,
  secret,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string | undefined;
  placeholder?: string;
  hint?: ReactNode;
  optional?: boolean;
  accept?: string;
  rows?: number;
  secret?: boolean;
}) {
  const file = useRef<HTMLInputElement>(null);
  return (
    <Field label={label} htmlFor={id} error={error} hint={hint} optional={optional}>
      <div className="pem">
        <TextArea id={id} className={cx("mono", secret && value && "secret-text")} rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} autoComplete="off" invalid={!!error} />
        <div className="pem-actions">
          <Button size="sm" variant="ghost" icon="upload" onClick={() => file.current?.click()}>
            From file
          </Button>
          {value && (
            <Button size="sm" variant="ghost" icon="x" onClick={() => onChange("")}>
              Clear
            </Button>
          )}
          <input
            ref={file}
            type="file"
            hidden
            accept={accept}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) onChange(await f.text());
              e.target.value = "";
            }}
          />
        </div>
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

function RbacHelp({ kind, namespace }: { kind: "kubernetes" | "openshift"; namespace: string }) {
  const cli = kind === "openshift" ? "oc" : "kubectl";
  const yaml = `apiVersion: v1
kind: ServiceAccount
metadata:
  name: hangar
  namespace: ${namespace}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: hangar
  namespace: ${namespace}
rules:
  # Everything here is namespaced: no CRDs and no cluster-scoped rights.
  - apiGroups: [""]
    resources: ["pods", "persistentvolumeclaims"]
    verbs: ["create", "get", "list", "patch", "delete"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["create", "get", "list", "patch", "update", "delete"]
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["create", "get", "patch", "delete"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["create", "get", "delete"]
  # Optional: lets Hangar explain failures with events and container logs.
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  # Optional: disk snapshots and forks that copy the whole disk, where the
  # cluster has the VolumeSnapshot API. Light ones work without it.
  - apiGroups: ["snapshot.storage.k8s.io"]
    resources: ["volumesnapshots"]
    verbs: ["create", "get", "list", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: hangar
  namespace: ${namespace}
subjects:
  - kind: ServiceAccount
    name: hangar
    namespace: ${namespace}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: hangar
`;
  const commands = `${kind === "openshift" ? `oc new-project ${namespace}` : `kubectl create namespace ${namespace}`}
${cli} apply -f hangar-rbac.yaml
${cli} create token hangar -n ${namespace} --duration=8760h`;
  return (
    <div className="stack-sm">
      <h2 className="section-title">Create a service account</h2>
      <p className="small">
        Hangar needs a namespace-scoped identity, not your own. Save this as <code>hangar-rbac.yaml</code>: a ServiceAccount, and a Role that can manage pods, disks, secrets, services and network policies, and exec into pods, only in <code>{namespace}</code>. If you are already admin of the namespace (on OpenShift, anyone who created the project is), you can grant exactly this.
      </p>
      <CodeBlock code={yaml} label="Copy YAML" />
      <p className="small">Then create the namespace, apply it, and mint a token to paste here:</p>
      <CodeBlock code={commands} label="Copy commands" />
      <p className="muted small">
        Nothing needs installing on the cluster and no cluster admin is involved.{" "}
        {kind === "openshift" ? "On OpenShift the default restricted-v2 SCC is enough; no extra SCC is needed." : ""} Token lifetimes may be capped by the cluster; renew it here when it expires.
      </p>
      <p className="muted small">{KIND_LABEL[kind]} · namespace {namespace}</p>
    </div>
  );
}
