import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { buildApi } from "./api.ts";
import { buildDocs, type BuiltPage } from "./docs.ts";
import { buildLanding, HEADLINE } from "./landing.ts";
import { NAV } from "./nav.ts";
import { docsUrl } from "./markdown.ts";
import { cardName, docsCard, OG_DIR, type Card } from "./og.ts";
import { architectureDiagram, moveDiagram, pauseDiagram } from "./diagrams.ts";
import { providerRows, providersMarkdown } from "./providers.ts";

/**
 * The public site and the docs, as static files (next.md section 15): `/` for cloud mode's landing page
 * (`site/index.html`, which the broker serves at `/` in cloud mode only), `/docs/**`, and their own assets under
 * `/_site/`. Everything is bundled: no font, script or stylesheet from another origin, so the broker serves the
 * same build air-gapped.
 *
 *   bun apps/site/src/build.ts --out apps/web/dist
 *
 * The console's build (apps/web `bun run build`, and the CLI's embedded console) runs this into the same
 * directory, so one directory holds the console, the landing page and the docs.
 */

const HERE = import.meta.dirname;
const WEB_STYLES = join(HERE, "..", "..", "web", "app", "styles.css");

/** The console's design tokens (its first `:root` block and its dark twin), so the site is the same family. */
export function consoleTokens(css = readFileSync(WEB_STYLES, "utf8")): string {
  const light = /^:root \{[\s\S]*?^\}/m.exec(css)?.[0];
  const dark = /^@media \(prefers-color-scheme: dark\) \{\n  :root \{[\s\S]*?^\}/m.exec(css)?.[0];
  if (!light || !dark) throw new Error("apps/web/app/styles.css has no :root tokens to share (its first :root block and its dark one)");
  return `/* The console's tokens, copied from apps/web/app/styles.css at build time. */\n${light}\n\n${dark}\n`;
}

function fontFile(name: string): string {
  const require = createRequire(join(HERE, "..", "package.json"));
  return join(dirname(require.resolve("@fontsource/jetbrains-mono/package.json")), "files", name);
}

/** The client script, bundled for browsers. */
async function clientScript(): Promise<string> {
  const result = await Bun.build({ entrypoints: [join(HERE, "..", "client", "site.ts")], target: "browser", minify: true, format: "iife" });
  if (!result.success) throw new Error(`the site's script did not build:\n${result.logs.join("\n")}`);
  return await result.outputs[0]!.text();
}

export interface SearchEntry {
  /** Page title. */
  t: string;
  /** Section heading (empty for the page's top). */
  h: string;
  /** URL with the section's anchor. */
  u: string;
  /** Text. */
  x: string;
}

export function searchIndex(pages: BuiltPage[]): SearchEntry[] {
  return pages
    .filter((p) => !p.file.endsWith("404.html"))
    .flatMap((p) => p.sections.map((s) => ({ t: p.title, h: s.heading === p.title ? "" : s.heading, u: s.id ? `${p.url}#${s.id}` : p.url, x: s.text })));
}

/** What docs pages ask for with `{{name}}`, generated from the code. */
export async function generatedDocs(): Promise<Record<string, string>> {
  const rows = await providerRows();
  return {
    providers: providersMarkdown(rows),
    "diagram-architecture": architectureDiagram(),
    "diagram-pause": pauseDiagram(rows),
    "diagram-move": moveDiagram(),
  };
}

/** Every page's card: the landing page's, and each docs page's with its title and the nav section it is in. */
export function cards(pages: BuiltPage[]): Card[] {
  const sectionOf = new Map<string, string>();
  for (const section of NAV) for (const page of section.pages) if (page.endsWith(".md")) sectionOf.set(docsUrl(page), section.title);
  const docs = pages
    .filter((p) => !p.file.endsWith("404.html"))
    .map((p) => docsCard(p.url, p.title, sectionOf.get(p.url) ?? (p.url.startsWith("/docs/api") ? "Reference" : "")));
  return [{ url: "/", title: HEADLINE, kicker: "docker · kubernetes · aws · hetzner", sub: "Your cloud bills you directly; Islet adds nothing to it." }, ...docs];
}

export interface BuildResult {
  out: string;
  pages: BuiltPage[];
  /** Every file written, relative to `out`. */
  files: string[];
}

export async function buildSite(out: string): Promise<BuildResult> {
  const files: string[] = [];
  const write = (path: string, data: string | Uint8Array) => {
    const target = join(out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    files.push(path);
  };
  rmSync(join(out, "docs"), { recursive: true, force: true });
  rmSync(join(out, "site"), { recursive: true, force: true });
  rmSync(join(out, "_site"), { recursive: true, force: true });

  write("_site/site.css", [consoleTokens(), readFileSync(join(HERE, "site.css"), "utf8"), readFileSync(join(HERE, "landing.css"), "utf8"), readFileSync(join(HERE, "diagrams.css"), "utf8")].join("\n"));
  write("_site/site.js", await clientScript());
  for (const weight of [400, 500]) {
    const name = `jetbrains-mono-latin-${weight}-normal.woff2`;
    mkdirSync(join(out, "_site", "fonts"), { recursive: true });
    copyFileSync(fontFile(name), join(out, "_site", "fonts", name));
    files.push(`_site/fonts/${name}`);
  }

  const pages = buildDocs(buildApi(), await generatedDocs());
  for (const page of pages) write(page.file, page.html);
  write("docs/search.json", JSON.stringify(searchIndex(pages)));

  // The cards scripts/og.ts rendered; site.test.ts checks every page has a fresh one.
  for (const card of cards(pages)) {
    const name = cardName(card.url);
    if (existsSync(join(OG_DIR, name))) write(`_site/og/${name}`, readFileSync(join(OG_DIR, name)));
  }

  const landing = await buildLanding();
  write("site/index.html", landing.html);
  for (const [path, data] of Object.entries(landing.files)) write(path, data);
  return { out, pages, files };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const out = values.out ?? join(HERE, "..", "..", "web", "dist");
  const result = await buildSite(out);
  console.log(`site: ${result.pages.length} docs pages and the landing page in ${out}`);
}
