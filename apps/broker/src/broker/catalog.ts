import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ChosenName, HangarError, ImageInput, TemplateInput, type ImageView, type Spec, type TemplateView } from "@hangar/protocol";
import { parseOrThrow, parseSpecText, sha256 } from "@hangar/core";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Store, TemplateRow } from "./store.ts";
import type { SharedTemplate } from "./templates.ts";

export type TemplateItem = TemplateView;

export interface TemplateLayers {
  defaults: Spec;
  template: { name: string; spec: Spec } | undefined;
  /** The user template to count a use against when an environment is created from it. */
  counted?: { owner: string; name: string };
}

/**
 * An update names the template it replaces (`name` may repeat it, never change it): an existing name is not
 * checked again, so a template named like an id before that was refused can still be saved.
 */
const TemplateUpdate = TemplateInput.extend({ name: z.string().optional() });

/**
 * A copy's name when none is given: the original's, without any id prefixes (env-, snap-, z-, repeated) it
 * may have from before; "copy" when what is left is not a valid name.
 */
export function copyName(name: string): string {
  let bare = name;
  while (/^(env|snap|z)-/.test(bare)) bare = bare.replace(/^(env|snap|z)-/, "");
  return ChosenName.safeParse(bare).success ? bare : "copy";
}

export const CatalogQuery = z.object({
  q: z.string().max(100).optional(),
  tag: z.string().max(30).optional(),
  sort: z.enum(["uses", "newest"]).default("uses"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const splitRef = (ref: string): [string, string] | undefined => {
  const at = ref.lastIndexOf("/");
  return at > 0 ? [ref.slice(0, at), ref.slice(at + 1)] : undefined;
};

/** Shared templates from the config dir, users' own templates, and the public catalog of published ones. */
export class Templates {
  readonly shared: Map<string, SharedTemplate>;
  readonly #store: Store;
  readonly #audited: Audited;
  readonly #defaultName: string;

  constructor(options: { store: Store; shared: Map<string, SharedTemplate>; audited: Audited; defaultTemplate: string }) {
    this.shared = options.shared;
    this.#store = options.store;
    this.#audited = options.audited;
    this.#defaultName = options.defaultTemplate;
  }

  /** Shared templates and the caller's own; an own template hides the shared one of the same name. */
  async list(user: Principal): Promise<TemplateItem[]> {
    const own = (await this.#store.listTemplates(user.id)).map((row) => this.#view(row, user));
    const names = new Set(own.map((t) => t.name));
    const shared = [...this.shared.values()].filter((t) => !names.has(t.name)).map(sharedView);
    return [...shared, ...own].sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(user: Principal, name: string): Promise<TemplateItem> {
    const own = await this.#store.getTemplate(user.id, name);
    if (own) return this.#view(own, user);
    const shared = this.shared.get(name);
    if (shared) return sharedView(shared);
    throw new HangarError("not_found", `template ${name} not found`);
  }

  async create(user: Principal, body: unknown): Promise<TemplateItem> {
    const input = parseOrThrow(TemplateInput, body, "template");
    return this.#audited(user.id, `templates.create:${input.name}`, async () => {
      checkSource(input.source);
      return this.#view(await this.#store.insertTemplate({ ...input, owner: user.id, description: input.description }), user);
    });
  }

  /** Replaces the template (visibility and tags included); environments already created keep their resolved spec. */
  async update(user: Principal, name: string, body: unknown): Promise<TemplateItem> {
    return this.#audited(user.id, `templates.update:${name}`, async () => {
      const input = parseOrThrow(TemplateUpdate, body, "template");
      if (input.name !== undefined && input.name !== name) throw new HangarError("invalid_spec", "templates cannot be renamed; copy it instead", { path: "name" });
      checkSource(input.source);
      const row = await this.#store.updateTemplate({ ...input, owner: user.id, name, description: input.description });
      if (!row) throw new HangarError("not_found", `template ${name} not found`);
      return this.#view(row, user);
    });
  }

  async delete(user: Principal, name: string): Promise<void> {
    await this.#audited(user.id, `templates.delete:${name}`, async () => {
      if (!(await this.#store.deleteTemplate(user.id, name))) throw new HangarError("not_found", `template ${name} not found`);
    });
  }

  async catalog(user: Principal, query: Record<string, string>): Promise<{ items: TemplateItem[]; nextOffset?: number }> {
    const q = parseOrThrow(CatalogQuery, query, "query");
    const rows = await this.#store.catalog({ ...q, limit: q.limit + 1 });
    const items = rows.slice(0, q.limit).map((row) => this.#view(row, user));
    return { items, ...(rows.length > q.limit ? { nextOffset: q.offset + q.limit } : {}) };
  }

  async getPublic(user: Principal, author: string, name: string): Promise<TemplateItem> {
    return this.#view(await this.#visible(user, author, name), user);
  }

  async copy(user: Principal, author: string, name: string, body: unknown): Promise<TemplateItem> {
    const { name: target } = parseOrThrow(z.object({ name: TemplateInput.shape.name.optional() }), body, "copy");
    return this.#audited(user.id, `templates.copy:${author}/${name}`, async () => {
      const source = await this.#visible(user, author, name);
      const row = await this.#store.insertTemplate({
        owner: user.id,
        name: target ?? copyName(name),
        description: source.description,
        source: source.source,
        visibility: "private",
        tags: source.tags,
      });
      return this.#view(row, user);
    });
  }

  /** The shared default template: the bottom layer of every spec. */
  get operatorDefaults(): Spec {
    return this.shared.get(this.#defaultName)?.spec ?? {};
  }

  /**
   * The operator default and template layers for a create or preview. `ref` is a bare name (the
   * caller's own template, then a shared one) or `<author>/<name>` (the caller's own, or public).
   */
  async layers(user: Principal, ref: string | undefined): Promise<TemplateLayers> {
    const fallback = this.shared.get(this.#defaultName);
    const name = ref ?? this.#defaultName;
    const parts = splitRef(name);
    const row = parts ? await this.#find(user, parts[0], parts[1]) : await this.#store.getTemplate(user.id, name);
    if (row) {
      return {
        defaults: fallback?.spec ?? {},
        template: { name: `${row.owner}/${row.name}`, spec: parseSpecText(row.source, `template ${row.owner}/${row.name}`) },
        counted: { owner: row.owner, name: row.name },
      };
    }
    if (parts) throw new HangarError("invalid_spec", `template ${name} does not exist`, { path: "template" });
    if (name === this.#defaultName) return { defaults: {}, template: fallback && { name: fallback.name, spec: fallback.spec } };
    const shared = this.shared.get(name);
    if (!shared) throw new HangarError("invalid_spec", `template ${name} does not exist`, { path: "template" });
    return { defaults: fallback?.spec ?? {}, template: { name: shared.name, spec: shared.spec } };
  }

  countUse(layers: TemplateLayers): Promise<void> {
    return layers.counted ? this.#store.countTemplateUse(layers.counted.owner, layers.counted.name) : Promise.resolve();
  }

  async #find(user: Principal, author: string, name: string): Promise<TemplateRow | undefined> {
    const row = await this.#store.getTemplate(author, name);
    return row && (row.owner === user.id || row.visibility === "public") ? row : undefined;
  }

  async #visible(user: Principal, author: string, name: string): Promise<TemplateRow> {
    const row = await this.#find(user, author, name);
    if (!row) throw new HangarError("not_found", `template ${author}/${name} not found`);
    return row;
  }

  #view(row: TemplateRow, user: Principal): TemplateItem {
    return {
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      scope: row.owner === user.id ? "user" : "public",
      author: row.owner,
      ref: `${row.owner}/${row.name}`,
      visibility: row.visibility,
      tags: row.tags,
      source: row.source,
      uses: row.uses,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

function checkSource(source: string): void {
  try {
    parseSpecText(source, "source");
  } catch (error) {
    if (error instanceof HangarError) throw new HangarError(error.code, error.message, { path: error.path ? `source.${error.path}` : "source" });
    throw error;
  }
}

function sharedView(template: SharedTemplate): TemplateItem {
  return {
    name: template.name,
    ...(template.description ? { description: template.description } : {}),
    scope: "shared",
    ref: template.name,
    tags: [],
    source: template.source ?? `${JSON.stringify(template.spec, null, 2)}\n`,
    uses: 0,
  };
}

/** The builder's base images: shared ones from broker config plus each user's own. */
export class Images {
  readonly #store: Store;
  readonly #shared: ImageView[];
  readonly #audited: Audited;

  constructor(options: { store: Store; shared: BrokerConfig["images"]; audited: Audited }) {
    this.#store = options.store;
    this.#audited = options.audited;
    this.#shared = options.shared.map((image) => ({ ...image, id: `shared-${sha256(image.ref).slice(0, 12)}`, scope: "shared" }));
  }

  async list(user: Principal): Promise<ImageView[]> {
    const own = (await this.#store.listImages(user.id)).map(
      (row): ImageView => ({
        id: row.id,
        ref: row.ref,
        label: row.label,
        ...(row.description ? { description: row.description } : {}),
        ...(row.defaultUser ? { defaultUser: row.defaultUser } : {}),
        scope: "user",
        createdAt: row.createdAt,
      }),
    );
    return [...this.#shared, ...own];
  }

  async create(user: Principal, body: unknown): Promise<ImageView> {
    const input = parseOrThrow(ImageInput, body, "image");
    const id = `img_${randomBytes(6).toString("hex")}`;
    return this.#audited(user.id, `images.create:${id}`, async () => {
      const row = await this.#store.insertImage({ id, owner: user.id, ref: input.ref, label: input.label, description: input.description, defaultUser: input.defaultUser });
      return { ...input, id: row.id, scope: "user" as const, createdAt: row.createdAt };
    });
  }

  async delete(user: Principal, id: string): Promise<void> {
    await this.#audited(user.id, `images.delete:${id}`, async () => {
      if (this.#shared.some((image) => image.id === id)) throw new HangarError("forbidden", "shared images are managed in the broker's config");
      if (!(await this.#store.deleteImage(user.id, id))) throw new HangarError("not_found", `image ${id} not found`);
    });
  }
}
