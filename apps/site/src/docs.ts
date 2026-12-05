import { cardPath } from "./og.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { html, raw } from "./html.ts";
import { docsPage, type NavGroup } from "./layout.ts";
import { docsUrl, renderMarkdown, textOf, type TocEntry } from "./markdown.ts";
import { NAV, NAV_LABELS } from "./nav.ts";
import type { ApiPage } from "./api.ts";
import { BRAND } from "./site-config.ts";

export const DOCS_DIR = join(import.meta.dirname, "..", "..", "..", "docs");

/** One built page: where it is served, its file, and what search indexes of it. */
export interface BuiltPage {
  url: string;
  /** Path of the file under the output directory. */
  file: string;
  html: string;
  title: string;
  /** For the search index: each section's heading, anchor and text. */
  sections: { heading: string; id: string; text: string }[];
}

interface Source {
  source: string;
  url: string;
  title: string;
  lead: string;
  body: string;
  toc: TocEntry[];
}

/** `/docs/` → `docs/index.html`; `/docs/providers/aws` → `docs/providers/aws.html`. */
export function fileFor(url: string): string {
  const path = url.replace(/^\//, "");
  return path.endsWith("/") ? `${path}index.html` : `${path}.html`;
}

/** Splits a rendered body at its h2 and h3 headings, for search. */
export function sectionsOf(title: string, body: string): BuiltPage["sections"] {
  const sections: BuiltPage["sections"] = [];
  const parts = body.split(/(?=<h[23] id=")/);
  for (const part of parts) {
    const head = /^<h[23] id="([^"]+)">([\s\S]*?)<a class="anchor"/.exec(part);
    const text = textOf(part.replace(/^<h[23][\s\S]*?<\/h[23]>/, "").replace(/<div class="code"[\s\S]*?<\/div>/g, (code) => ` ${textOf(code)} `));
    sections.push({ heading: head ? textOf(head[2]!) : title, id: head?.[1] ?? "", text: text.slice(0, 1200) });
  }
  return sections.filter((s) => s.text || s.id);
}

/**
 * A page's `{{name}}` lines replaced by the Markdown the build generated for `name` (the providers table, read
 * from the providers' code). A name the build has nothing for fails the build.
 */
export function fillGenerated(markdown: string, source: string, generated: Readonly<Record<string, string>>): string {
  return markdown.replace(/^\{\{([a-z-]+)\}\}$/gm, (_, name: string) => {
    const text = generated[name];
    if (text === undefined) throw new Error(`docs/${source} asks for {{${name}}}, which the build does not generate`);
    return text;
  });
}

/** Every docs page: the Markdown in docs/ the nav lists, and the API reference's pages. */
export function buildDocs(api: { index: ApiPage; tags: ApiPage[] }, generated: Readonly<Record<string, string>> = {}): BuiltPage[] {
  const published = new Set(NAV.flatMap((s) => s.pages).filter((p) => p.endsWith(".md")));
  const sources = new Map<string, Source>();
  for (const source of published) {
    const path = join(DOCS_DIR, source);
    if (!existsSync(path)) throw new Error(`nav.ts lists docs/${source}, which does not exist`);
    const page = renderMarkdown(fillGenerated(readFileSync(path, "utf8"), source, generated), source, published);
    sources.set(source, { source, url: docsUrl(source), ...page });
  }
  const apiPages = [api.index, ...api.tags];

  // Reading order, for previous and next: the nav's, with the API's tag pages after its index.
  const order: { key: string; url: string; label: string }[] = [];
  for (const section of NAV) {
    for (const key of section.pages) {
      if (key === "api/index") {
        for (const p of apiPages) order.push({ key: p.url, url: p.url, label: p === api.index ? "API" : p.title });
      } else {
        const page = sources.get(key)!;
        order.push({ key, url: page.url, label: NAV_LABELS[key] ?? page.title });
      }
    }
  }

  const navFor = (current: string): NavGroup[] =>
    NAV.map((section) => ({
      title: section.title,
      links: section.pages.map((key) => {
        if (key === "api/index") {
          const inApi = apiPages.some((p) => p.url === current);
          return {
            href: api.index.url,
            label: NAV_LABELS[key]!,
            current: current === api.index.url,
            ...(inApi ? { children: api.tags.map((t) => ({ href: t.url, label: t.title, current: t.url === current })) } : {}),
          };
        }
        const page = sources.get(key)!;
        return { href: page.url, label: NAV_LABELS[key] ?? page.title, current: page.url === current };
      }),
    }));

  const built: BuiltPage[] = [];
  const emit = (url: string, title: string, description: string, body: string, lead: string, toc: TocEntry[]) => {
    const at = order.findIndex((o) => o.url === url);
    const prev = at > 0 ? order[at - 1] : undefined;
    const next = at >= 0 && at < order.length - 1 ? order[at + 1] : undefined;
    built.push({
      url,
      file: fileFor(url),
      title,
      sections: sectionsOf(title, body),
      html: docsPage({
        title,
        description,
        body: raw(body),
        lead: lead ? html`<p class="lead">${raw(lead)}</p>` : undefined,
        toc,
        nav: navFor(url),
        prev: prev && { href: prev.url, label: prev.label },
        next: next && { href: next.url, label: next.label },
        card: cardPath(url),
      }),
    });
  };
  for (const page of sources.values()) emit(page.url, page.title, page.lead.slice(0, 300), page.body, "", page.toc);
  for (const page of apiPages) emit(page.url, page.title, page.description, page.body, page.lead, page.toc);
  // A path under /docs with no page: the broker serves this with 404.
  built.push({
    url: "/docs/404",
    file: "docs/404.html",
    title: "No such page",
    sections: [],
    html: docsPage({
      title: "No such page",
      description: `This page does not exist in the ${BRAND} docs.`,
      body: html`<p>There is no docs page at this address. Search the docs with <kbd>Ctrl K</kbd>, or start from the <a href="/docs/">overview</a>.</p>`,
      toc: [],
      nav: navFor(""),
    }),
  });
  return built;
}
