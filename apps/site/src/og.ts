import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { COLORS, lockupArt, lockupLayout } from "@islet/brand";
import { escape } from "./html.ts";
import { BRAND } from "./site-config.ts";

/**
 * The Open Graph and Twitter cards, 1200 by 630: one for the landing page and one per docs page with its title.
 * Each card is an HTML page made here; scripts/og.ts renders them to PNG with a headless browser (the build itself
 * must work offline and without one: the CLI embeds the site) and records each card's source hash in
 * assets/og/cards.json. The build copies the PNGs and fails when a page has no card or a card's source changed
 * since it was rendered, saying to run the script.
 */

export const OG_DIR = join(import.meta.dirname, "..", "assets", "og");
export const OG_MANIFEST = join(OG_DIR, "cards.json");

/** The card's file name for a page's URL: `/` → landing.png, `/docs/providers/aws` → docs-providers-aws.png. */
export function cardName(url: string): string {
  if (url === "/") return "landing.png";
  return `${url.replace(/^\/|\/$/g, "").replace(/\//g, "-")}.png`;
}

/** Where a card is served. */
export const cardPath = (url: string) => `/_site/og/${cardName(url)}`;

export interface Card {
  url: string;
  /** The big line. */
  title: string;
  /** The mono line over it: "docs / providers" or the landing page's eyebrow. */
  kicker: string;
  /** A line under the title (the landing page's). */
  sub?: string;
}

function monoFont(): string {
  const require = createRequire(join(import.meta.dirname, "..", "package.json"));
  return join(dirname(require.resolve("@fontsource/jetbrains-mono/package.json")), "files", "jetbrains-mono-latin-500-normal.woff2");
}

/** A card as a page of exactly 1200 by 630 CSS pixels, its colours the console's light tokens. */
export function cardHtml(card: Card, fontUrl = `file://${monoFont()}`): string {
  const { width, height } = lockupLayout();
  const lockup = `<svg width="${((44 * width) / height).toFixed(1)}" height="44" viewBox="0 0 ${width} ${height}">${lockupArt({ island: COLORS.ink, water: COLORS.accent, ink: COLORS.ink })}</svg>`;
  const long = card.title.length > 34;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:"JetBrains Mono";font-weight:500;src:url(${fontUrl}) format("woff2")}
html,body{margin:0;width:1200px;height:630px;overflow:hidden;background:${COLORS.paper};color:${COLORS.ink}}
body{position:relative;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue","Noto Sans",Arial,sans-serif}
.top{position:absolute;left:80px;top:64px}
.kicker{position:absolute;left:80px;top:196px;font:500 24px/1 "JetBrains Mono",monospace;color:#62646b;letter-spacing:0}
h1{position:absolute;left:80px;right:80px;top:244px;margin:0;font-size:${long ? 60 : 76}px;line-height:1.08;font-weight:650;letter-spacing:-0.025em}
.sub{position:absolute;left:80px;right:200px;top:${long ? 420 : 430}px;margin:0;font-size:28px;line-height:1.4;color:#3d3f45}
.sea{position:absolute;left:0;right:0;bottom:72px;height:6px;background:${COLORS.accent}}
.foot{position:absolute;left:80px;bottom:28px;font:500 20px/1 "JetBrains Mono",monospace;color:#62646b}
</style></head><body>
<div class="top">${lockup}</div>
<div class="kicker">${escape(card.kicker)}</div>
<h1>${escape(card.title)}</h1>
${card.sub ? `<p class="sub">${escape(card.sub)}</p>` : ""}
<div class="sea"></div>
<div class="foot">open source, MIT</div>
</body></html>`;
}

/** A card's source hash: what the PNG was rendered from (the font is the package's, not its path). */
export function cardHash(card: Card): string {
  return createHash("sha256").update(cardHtml(card, "font")).digest("hex").slice(0, 16);
}

/** The docs card for a page: its title under "docs / <section>". */
export function docsCard(url: string, title: string, section: string): Card {
  return { url, title, kicker: `${BRAND.toLowerCase()} docs${section ? ` / ${section.toLowerCase()}` : ""}` };
}

export interface CardCheck {
  missing: string[];
  stale: string[];
}

/** Which cards have no PNG, and which PNGs were rendered from a different source than the card's now. */
export function checkCards(cards: Card[], dir = OG_DIR): CardCheck {
  const recorded: Record<string, string> = existsSync(join(dir, "cards.json")) ? JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) : {};
  const missing: string[] = [];
  const stale: string[] = [];
  for (const card of cards) {
    const name = cardName(card.url);
    if (!existsSync(join(dir, name))) missing.push(name);
    else if (recorded[name] !== cardHash(card)) stale.push(name);
  }
  return { missing, stale };
}
