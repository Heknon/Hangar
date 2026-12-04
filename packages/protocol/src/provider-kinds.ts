import { z } from "zod";

/**
 * Provider kinds as data (next.md section 9): each kind of user provider says what its settings are, how to
 * set its backend up and what access it needs, and clients render that. The console's wizard and
 * `hangar provider add` know no kind: a new kind is a new entry the broker serves, with no client change.
 *
 * GET /v1/provider-kinds → { items: ProviderKindView[] }
 */

/**
 * One setting of a kind. `key` is where its value goes in the provider's input (POST /v1/providers): a top-level
 * field (`namespace`), or a credential under `auth` (`auth.token`). Credentials are write-only: the broker
 * stores them encrypted and never returns them, so an edit that leaves them empty keeps the stored ones.
 */
export const ProviderFormField = z.object({
  key: z.string().regex(/^(auth\.)?[a-zA-Z][a-zA-Z0-9]*$/, "a field name, or auth.<name> for a credential"),
  label: z.string(),
  /**
   * `text` and `url` are one line; `multiline` is a text area (a certificate, a kubeconfig); `secret` is a
   * masked line; `boolean` a checkbox; `list` a comma-separated list (sent as an array); `choice` one of
   * `options`, shown as a segmented control.
   */
  type: z.enum(["text", "url", "secret", "multiline", "boolean", "list", "choice"]),
  required: z.boolean().optional(),
  hint: z.string().optional(),
  placeholder: z.string().optional(),
  /** Checked as the person types, with this message when it does not match (the broker checks again). */
  pattern: z.object({ regex: z.string(), message: z.string() }).optional(),
  options: z.array(z.object({ value: z.string(), label: z.string(), hint: z.string().optional() })).optional(),
  default: z.union([z.string(), z.boolean()]).optional(),
  /** Code, an id, a URL or a key: shown in monospace. */
  code: z.boolean().optional(),
  /** Can be loaded from a file (a PEM, a kubeconfig). */
  file: z.boolean().optional(),
  /** Masked once typed (a private key, a kubeconfig): its text is a secret though the field is a text area. */
  masked: z.boolean().optional(),
  /** Under "Advanced", closed until opened (or until it has a value). */
  advanced: z.boolean().optional(),
  /** Shown only while another field has one of these values. */
  when: z.object({ key: z.string(), in: z.array(z.string()) }).optional(),
  /** A warning shown while a boolean is on (skipping TLS verification). */
  caution: z.object({ title: z.string(), text: z.string() }).optional(),
  /**
   * A text field whose likely values another field holds: clients offer them as a picker, and still take any text.
   * `kubeconfigContexts`: the context names in the kubeconfig typed into `key` (read where it is typed; never sent).
   */
  choicesFrom: z.object({ key: z.string(), read: z.enum(["kubeconfigContexts"]) }).optional(),
});
export type ProviderFormField = z.infer<typeof ProviderFormField>;

/**
 * One permission a kind needs from its backend (next.md section 18): what its probe checks, what the setup
 * artifacts grant, and what its docs list. `need`: `required` ones fail the connection test when missing;
 * the others only turn something off, and the test says what.
 */
export const ProviderPermission = z.object({
  /** How the probe and the docs name it, e.g. `pods/exec`. */
  name: z.string(),
  need: z.enum(["required", "diagnostics", "disks", "reads"]),
  /** What it is for, and what stops working without it. */
  why: z.string(),
  /**
   * `namespace`: granted by a Role in the provider's namespace; `cluster`: by a ClusterRole (reads only).
   * Clouds: `tagged`, granted only on resources tagged `hangar-managed=true` (an IAM condition); `account`, on the
   * whole account, for actions IAM cannot scope by tag (Describe, Pricing, Cost Explorer).
   */
  scope: z.enum(["namespace", "cluster", "tagged", "account"]),
  /** Kubernetes: the API group (`""` for the core group), the resource and subresource, and the verbs. */
  group: z.string().optional(),
  resource: z.string().optional(),
  subresource: z.string().optional(),
  verbs: z.array(z.string()).optional(),
  /** Clouds: the IAM actions (phase 6b). */
  actions: z.array(z.string()).optional(),
});
export type ProviderPermission = z.infer<typeof ProviderPermission>;

/** One step of setting the backend up: a sentence, and the text to copy for it. `{{key}}` is a field's value. */
export const ProviderSetupStep = z.object({
  text: z.string(),
  code: z.string().optional(),
  /** The copy button's label. */
  copy: z.string().optional(),
});

export const ProviderKindView = z.object({
  kind: z.string(),
  label: z.string(),
  /** One or two sentences about what this kind runs environments on, and anything that behaves differently there. */
  description: z.string(),
  fields: z.array(ProviderFormField),
  /** How to prepare the backend, shown next to the form. `defaults` fill `{{key}}` while a field is empty. */
  setup: z
    .object({
      title: z.string(),
      steps: z.array(ProviderSetupStep),
      note: z.string().optional(),
      defaults: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /** What its probe checks and its setup grants. */
  permissions: z.array(ProviderPermission).default([]),
});
export type ProviderKindView = z.infer<typeof ProviderKindView>;
export const ProviderKindList = z.object({ items: z.array(ProviderKindView) });

/** Fills `{{key}}` in a setup step's text with the form's values, or the setup's defaults while one is empty. */
export function fillSetup(text: string, values: Record<string, unknown>, defaults: Record<string, string> = {}): string {
  return text.replace(/\{\{([a-zA-Z0-9.]+)\}\}/g, (_, key: string) => {
    const value = values[key];
    return typeof value === "string" && value.trim() ? value.trim() : (defaults[key] ?? "");
  });
}

/** Whether a field applies, given the other fields' values (its `when`). */
export function fieldShown(field: Pick<ProviderFormField, "when">, values: Record<string, unknown>): boolean {
  if (!field.when) return true;
  const value = values[field.when.key];
  return typeof value === "string" && field.when.in.includes(value);
}

/** A switch typed as text (`--set verify=false`, a prompt's answer): true, yes, y, on and 1 are on; anything else off. */
export function switchValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string" || !value.trim()) return fallback;
  return /^(true|yes|y|on|1)$/i.test(value.trim());
}

/**
 * The provider input (POST /v1/providers) for a form's values: top-level fields as they are, `auth.<name>` under
 * `auth`, lists split on commas, switches read from text too (true/false, yes/no), a field's `default` when it is
 * unset, empty optional ones left out, and fields that do not apply (`when`) dropped. `withAuth: false` leaves
 * credentials out (an edit that keeps the stored ones).
 */
export function providerInputFrom(fields: readonly ProviderFormField[], values: Record<string, unknown>, options: { withAuth?: boolean } = {}): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  const auth: Record<string, unknown> = {};
  for (const field of fields) {
    if (!fieldShown(field, values)) continue;
    const credential = field.key.startsWith("auth.");
    if (credential && options.withAuth === false) continue;
    let value = values[field.key];
    if (field.type === "boolean") value = switchValue(value, field.default === true || field.default === "true");
    else if (field.type === "list") value = typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : Array.isArray(value) ? value : [];
    else if (typeof value === "string") value = field.type === "multiline" ? (value.trim() ? value : undefined) : value.trim() || undefined;
    else if (value === undefined && field.default !== undefined) value = field.default;
    // An empty list is left out like empty text: on an edit, what is stored stays (review 6a N5).
    if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    if (credential) auth[field.key.slice(5)] = value;
    else input[field.key] = value;
  }
  if (Object.keys(auth).length) input.auth = auth;
  return input;
}
