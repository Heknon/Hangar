import { html, raw, type Raw } from "./html.ts";
import type { TocEntry } from "./markdown.ts";
import { inlineLockup, inlineMark } from "@islet/brand";
import { BRAND } from "./site-config.ts";

/** Where the site's own files are served: not under /assets/, which the console's build owns. */
export const ASSETS = "/_site";

/** The mark alone (decorative: the name is written beside it). */
export const LOGO = raw(inlineMark(20).replace('focusable="false">', 'focusable="false"><title>Islet</title>'));
/** The mark and the wordmark, as the header and footer show them; named for screen readers. */
export const LOCKUP = raw(inlineLockup(22));

export interface Shell {
  title: string;
  description: string;
  body: Raw;
  /** `landing` or `docs`: the page's class, for the few rules that differ. */
  kind: "landing" | "docs";
  /** The page's Open Graph card, a path under the site (og.ts). */
  card?: string | undefined;
}

/** Every page: no inline script (the broker's CSP forbids it) and nothing from another origin. */
export function shell({ title, description, body, kind, card }: Shell): string {
  return `<!doctype html>\n${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${BRAND}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
${card ? html`<meta property="og:image" content="${card}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${card}">` : ""}
<link rel="stylesheet" href="${ASSETS}/site.css">
<script src="${ASSETS}/site.js" defer></script>
</head>
<body class="${kind}">
<a class="skip" href="#main">Skip to content</a>
${body}
</body>
</html>
`.value}`;
}

const searchButton = html`<button class="search-open" type="button" hidden aria-haspopup="dialog" data-search-open><span>Search docs</span><kbd data-search-key>Ctrl K</kbd></button>`;

export function topbar(kind: "landing" | "docs"): Raw {
  return html`<header class="topbar">
<div class="topbar-inner">
<a class="brand" href="/">${LOCKUP}</a>
${kind === "docs" ? html`<a class="brand-sub" href="/docs/">Docs</a>` : ""}
<nav class="topnav" aria-label="Site">
${kind === "landing" ? html`<a href="/docs/">Docs</a><a href="/docs/pricing#plans">Pricing</a>` : searchButton}
<a href="/environments">Sign in</a>
</nav>
</div>
</header>`;
}

export interface NavLink {
  href: string;
  label: string;
  current: boolean;
  children?: NavLink[];
}
export interface NavGroup {
  title: string;
  links: NavLink[];
}

function navList(groups: NavGroup[]): Raw {
  const link = (l: NavLink): Raw =>
    html`<li><a href="${l.href}"${l.current ? raw(' aria-current="page"') : ""}>${l.label}</a>${l.children?.length ? html`<ul>${l.children.map(link)}</ul>` : ""}</li>`;
  return html`${groups.map((g) => html`<p class="nav-title">${g.title}</p><ul>${g.links.map(link)}</ul>`)}`;
}

export interface DocsPageInput {
  title: string;
  description: string;
  /** The page's content, after its h1. */
  body: Raw;
  /** A line under the title. */
  lead?: Raw | undefined;
  toc: TocEntry[];
  nav: NavGroup[];
  prev?: { href: string; label: string } | undefined;
  next?: { href: string; label: string } | undefined;
  /** The page's Open Graph card. */
  card?: string | undefined;
}

export function docsPage(page: DocsPageInput): string {
  const toc = page.toc.filter((t) => t.level === 2 || page.toc.length < 24);
  return shell({
    kind: "docs",
    card: page.card,
    title: page.title === `${BRAND} docs` ? page.title : `${page.title} · ${BRAND} docs`,
    description: page.description,
    body: html`${topbar("docs")}
<div class="docs-grid">
<nav class="sidebar" aria-label="Docs">${navList(page.nav)}</nav>
<main id="main" class="doc">
<details class="nav-phone"><summary>All docs pages</summary><nav aria-label="Docs (phone)">${navList(page.nav)}</nav></details>
<article>
<h1>${page.title}</h1>
${page.lead ?? ""}
${page.body}
</article>
<nav class="pager" aria-label="Previous and next page">
${page.prev ? html`<a class="pager-prev" href="${page.prev.href}" rel="prev"><span>Previous</span>${page.prev.label}</a>` : html`<span></span>`}
${page.next ? html`<a class="pager-next" href="${page.next.href}" rel="next"><span>Next</span>${page.next.label}</a>` : ""}
</nav>
</main>
${toc.length > 1 ? html`<aside class="toc" aria-label="On this page"><p class="nav-title">On this page</p><ul>${toc.map((t) => html`<li class="toc-${t.level}"><a href="#${t.id}">${t.text}</a></li>`)}</ul></aside>` : html`<aside class="toc"></aside>`}
</div>
<div class="search" role="dialog" aria-modal="true" aria-label="Search the docs" hidden data-search>
<div class="search-box">
<label class="sr-only" for="search-input">Search the docs</label>
<input id="search-input" type="search" placeholder="Search the docs" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="search-results">
<ul class="search-results" id="search-results" role="listbox" aria-label="Results"></ul>
<p class="search-empty" role="status" data-search-status hidden></p>
<p class="search-hint"><kbd>↑</kbd> <kbd>↓</kbd> to move, <kbd>Enter</kbd> to open, <kbd>Esc</kbd> to close</p>
</div>
</div>`,
  });
}
