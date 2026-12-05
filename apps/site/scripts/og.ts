/**
 * Renders the Open Graph cards (src/og.ts) to apps/site/assets/og/<page>.png, 1200 by 630, and records each card's
 * source hash in assets/og/cards.json, so the site test knows when one must be rendered again:
 *
 *   bun apps/site/scripts/og.ts
 *
 * It needs Playwright with Chromium, which the workspace does not install: put it where Node resolution finds it,
 * or name its directory in PLAYWRIGHT (e.g. PLAYWRIGHT=/opt/node-tools/node_modules/playwright). Cards whose source
 * has not changed are kept as they are; `--all` renders every one.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildApi } from "../src/api.ts";
import { cards, generatedDocs } from "../src/build.ts";
import { buildDocs } from "../src/docs.ts";
import { cardHash, cardHtml, cardName, checkCards, OG_DIR, OG_MANIFEST } from "../src/og.ts";

interface Page {
  setContent(html: string, options?: { waitUntil?: string }): Promise<void>;
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
}
interface Browser {
  newPage(options: Record<string, unknown>): Promise<Page>;
  close(): Promise<void>;
}

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright") as { chromium: { launch(): Promise<Browser> } };

const all = cards(buildDocs(buildApi(), await generatedDocs()));
const { missing, stale } = checkCards(all);
const redo = process.argv.includes("--all") ? all : all.filter((c) => missing.includes(cardName(c.url)) || stale.includes(cardName(c.url)));
mkdirSync(OG_DIR, { recursive: true });

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, colorScheme: "light" });
  for (const card of redo) {
    // A file page, so the card can load the self-hosted font from node_modules.
    const file = join(OG_DIR, ".card.html");
    writeFileSync(file, cardHtml(card));
    await page.goto(`file://${file}`, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.screenshot({ path: join(OG_DIR, cardName(card.url)) });
    rmSync(file);
    console.log(cardName(card.url));
  }
} finally {
  await browser.close();
}

// Cards of pages that are gone go too; the manifest lists exactly the cards there are.
const names = new Set(all.map((c) => cardName(c.url)));
for (const file of readdirSync(OG_DIR)) if (file.endsWith(".png") && !names.has(file)) rmSync(join(OG_DIR, file));
writeFileSync(OG_MANIFEST, `${JSON.stringify(Object.fromEntries(all.map((c) => [cardName(c.url), cardHash(c)]).sort()), null, 2)}\n`);
console.log(`${redo.length} of ${all.length} cards rendered in ${OG_DIR}`);
