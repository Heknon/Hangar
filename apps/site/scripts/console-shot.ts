/**
 * The landing page's console screenshot (apps/site/assets/console-{light,dark}.png), taken from the real console
 * against apps/web's mock broker and its demo data, so the page shows the console as it is:
 *
 *   bun run --filter @hangar/web dev:mock              in one terminal (the console on :5173)
 *   bun apps/site/scripts/console-shot.ts [url]        in another
 *
 * It needs Playwright with Chromium, which the workspace does not install: put it where Node resolution finds it,
 * or name its directory in PLAYWRIGHT (e.g. PLAYWRIGHT=/opt/node-tools/node_modules/playwright).
 */
import { createRequire } from "node:module";
import { join } from "node:path";

interface Page {
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  fill(selector: string, value: string): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  close(): Promise<void>;
}
interface Browser {
  newPage(options: Record<string, unknown>): Promise<Page>;
  close(): Promise<void>;
}

const url = (process.argv[2] ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright") as { chromium: { launch(): Promise<Browser> } };
const ASSETS = join(import.meta.dirname, "..", "assets");

const browser = await chromium.launch();
try {
  for (const scheme of ["light", "dark"] as const) {
    // 1280 by 800 CSS pixels, as the page's <img> says, at 1x: the image stays small.
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: scheme, reducedMotion: "reduce" });
    await page.goto(`${url}/`, { waitUntil: "load" });
    await page.fill('input[autocomplete="username"]', "alice");
    await page.fill('input[autocomplete="current-password"]', "hangar");
    await page.press('input[autocomplete="current-password"]', "Enter");
    await page.waitForTimeout(1500);
    await page.goto(`${url}/environments`, { waitUntil: "load" });
    await page.waitForTimeout(2500);
    await page.screenshot({ path: join(ASSETS, `console-${scheme}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`console screenshots in ${ASSETS}`);
