import { existsSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path/posix";
import { escape } from "./html.ts";
import { highlight } from "./highlight.ts";
import { REPO_URL as SITE_REPO_URL } from "./site-config.ts";

/** The checkout the docs are built from: a link to a file of the repository must name one that is in it. */
export const REPO_ROOT = join(import.meta.dirname.replaceAll("\\", "/"), "..", "..", "..");

/** A file or directory of the repository on the web (`blob` for a file, `tree` for a directory); throws when it is not in the checkout. */
export function repoUrl(path: string, from: string): string {
  if (path.startsWith("../") || path === "..") throw new Error(`docs/${from} links to ${path}, outside the repository`);
  const local = join(REPO_ROOT, path);
  if (!existsSync(local)) throw new Error(`docs/${from} links to ${path}, which is not in the repository`);
  return `${SITE_REPO_URL}/${statSync(local).isDirectory() ? "tree" : "blob"}/master/${path.replace(/\/$/, "")}`;
}

export interface TocEntry {
  level: 2 | 3;
  id: string;
  text: string;
}

export interface RenderedPage {
  /** The page's one `# heading`, as text. */
  title: string;
  /** The first paragraph, as text: the page's description. */
  lead: string;
  /** The body, without its `# heading`. */
  body: string;
  toc: TocEntry[];
}

/** `providers/aws.md` → `/docs/providers/aws`; `index.md` → `/docs/`. */
export function docsUrl(source: string): string {
  const path = source.replace(/\.md$/, "");
  if (path === "index") return "/docs/";
  return `/docs/${path.replace(/\/index$/, "/")}`;
}

/** Text of a fragment of markup, for titles, the table of contents and the search index. */
export function textOf(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Where a link in docs/<source> goes on the site: another page (`aws.md#keys` → `/docs/providers/aws#keys`), a
 * file outside docs/ (to the repository on the web), or anywhere else unchanged. `pages` is the set of sources
 * the site publishes; a `.md` link to one it does not (docs/design) goes to the repository too. A relative link
 * to a file that is not in the repository throws, so the build fails rather than publish a broken link.
 */
export function rewriteHref(href: string, source: string, pages: ReadonlySet<string>): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#") || href.startsWith("/")) return href;
  const [path = "", hash] = href.split("#", 2);
  const target = normalize(join(dirname(source), path));
  const anchor = hash ? `#${hash}` : "";
  if (pages.has(target)) return `${docsUrl(target)}${anchor}`;
  return `${repoUrl(target.startsWith("../") ? target.slice(3) : `docs/${target}`, source)}${anchor}`;
}

/** GitHub's alert blockquotes (`> [!NOTE]`), as callouts. */
function callouts(body: string): string {
  return body.replace(/<blockquote>\n<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\n?/g, (_, kind: string) => {
    const label = kind[0] + kind.slice(1).toLowerCase();
    const tone = kind === "WARNING" || kind === "CAUTION" ? "warn" : "note";
    return `<aside class="callout callout-${tone}"><p class="callout-label">${label}</p>\n<p>`;
  });
}

/**
 * Renders one docs page: Bun's own CommonMark renderer (GFM tables, autolinks, heading ids), then what the site
 * adds to its markup: anchors on headings, links rewritten to the site's paths, highlighted code blocks and
 * tables that scroll on their own at phone width.
 */
export function renderMarkdown(markdown: string, source: string, pages: ReadonlySet<string>): RenderedPage {
  let body = Bun.markdown.html(markdown, { headings: { ids: true }, autolinks: true });
  let title = "";
  body = body.replace(/<h1[^>]*>([\s\S]*?)<\/h1>\n?/, (_, inner: string) => {
    title = textOf(inner);
    return "";
  });
  if (!title) throw new Error(`docs/${source} has no "# title" line`);
  const toc: TocEntry[] = [];
  body = body.replace(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g, (_, level: string, id: string, inner: string) => {
    toc.push({ level: Number(level) as 2 | 3, id, text: textOf(inner) });
    return `<h${level} id="${id}">${inner}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${level}>`;
  });
  body = body.replace(/<a href="([^"]*)"/g, (_, href: string) => {
    const decoded = href.replace(/&amp;/g, "&");
    return `<a href="${escape(rewriteHref(decoded, source, pages))}"`;
  });
  body = body.replace(/<pre><code(?: class="language-([\w+-]+)")?>([\s\S]*?)<\/code><\/pre>/g, (_, lang: string | undefined, code: string) => {
    return codeBlock(textOf2(code), lang);
  });
  body = body.replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, "</table></div>");
  body = callouts(body);
  const lead = textOf(/<p>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "");
  return { title, lead, body, toc };
}

/** The code's own text: entities decoded, nothing else touched (no whitespace folding). */
function textOf2(markup: string): string {
  return markup.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

/** A code block: highlighted, with its language for the copy button (which the page's script adds). */
export function codeBlock(code: string, lang?: string): string {
  const language = lang ?? "text";
  return `<div class="code" data-lang="${escape(language)}"><pre><code>${highlight(code.replace(/\n$/, ""), language)}</code></pre></div>`;
}
