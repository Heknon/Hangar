import { COLORS, GRID, ISLAND, scale, TILE, translate, WATER, WORDMARK_STROKE, wordmarkPaths } from "./mark.ts";

/**
 * The logo files and the in-page logos, as SVG markup, from mark.ts's geometry. A file names its colours (it has
 * no page around it); the in-page mark takes the text colour for the island and the page's `--accent` for the water,
 * so it follows light and dark with the page.
 */

export type Theme = "light" | "dark";

const fg = (theme: Theme) => (theme === "light" ? COLORS.ink : COLORS.inkDark);
const sea = (theme: Theme) => (theme === "light" ? COLORS.accent : COLORS.accentDark);

const SVG = 'xmlns="http://www.w3.org/2000/svg"';

function titled(title: string | undefined): string {
  return title ? `<title>${title}</title>` : "";
}

/** The mark on its own: the island and the waterline, no tile. */
export function markSvg(theme: Theme, size = 64): string {
  return `<svg ${SVG} width="${size}" height="${size}" viewBox="0 0 ${GRID} ${GRID}" role="img"><title>Islet</title><path fill="${fg(theme)}" d="${ISLAND}"/><path fill="${sea(theme)}" d="${WATER}"/></svg>\n`;
}

/**
 * The favicon and app icons: the mark, light on the ink tile, which reads on a light tab bar and a dark one alike.
 * `inset` shrinks the mark into the tile's middle (a maskable icon keeps its content in the middle 80%).
 */
export function tileSvg(size = 32, inset = 0, title = "Islet"): string {
  const k = (GRID - 2 * inset) / GRID;
  const art = (d: string) => (inset ? translate(scale(d, k), inset, inset) : d);
  const tile = inset ? `M0 0H${GRID}V${GRID}H0Z` : TILE;
  return `<svg ${SVG} width="${size}" height="${size}" viewBox="0 0 ${GRID} ${GRID}">${titled(title)}<path fill="${COLORS.ink}" d="${tile}"/><path fill="${COLORS.inkDark}" d="${art(ISLAND)}"/><path fill="${COLORS.accentDark}" d="${art(WATER)}"/></svg>\n`;
}

/** The wordmark alone. */
export function wordmarkSvg(theme: Theme, height = 32): string {
  const { paths, width } = wordmarkPaths();
  const pad = WORDMARK_STROKE / 2;
  const vbW = +(width + 2 * pad).toFixed(2);
  const vbH = 16 + 2 * pad;
  return `<svg ${SVG} width="${+((height * vbW) / vbH).toFixed(1)}" height="${height}" viewBox="${-pad} ${-pad} ${vbW} ${vbH}" role="img"><title>Islet</title><g fill="none" stroke="${fg(theme)}" stroke-width="${WORDMARK_STROKE}" stroke-linejoin="round">${paths.map((d) => `<path d="${d}"/>`).join("")}</g></svg>\n`;
}

/** Where the lockup puts the wordmark: its baseline on the waterline's foot, a mark's width and a third away. */
export function lockupLayout(): { markScale: number; wordX: number; wordY: number; width: number; height: number } {
  const markScale = 1.5;
  const { width } = wordmarkPaths();
  const wordY = 13 * markScale - 15.85;
  const wordX = GRID * markScale + 5;
  return { markScale, wordX, wordY, width: +(wordX + width + WORDMARK_STROKE).toFixed(2), height: GRID * markScale };
}

/**
 * The lockup's inner markup (no <svg>): island and letters in `island` and `ink`, water in `water`, or, with no
 * `water`, by the `logo-sea` class (a page's stylesheet fills it with `--accent`).
 */
export function lockupArt(colors: { island: string; water?: string; ink: string }): string {
  const { markScale, wordX, wordY } = lockupLayout();
  const { paths } = wordmarkPaths();
  return [
    `<path fill="${colors.island}" d="${scale(ISLAND, markScale)}"/>`,
    colors.water ? `<path fill="${colors.water}" d="${scale(WATER, markScale)}"/>` : `<path class="logo-sea" d="${scale(WATER, markScale)}"/>`,
    `<g fill="none" stroke="${colors.ink}" stroke-width="${WORDMARK_STROKE}" stroke-linejoin="round">${paths.map((d) => `<path d="${translate(d, wordX, wordY)}"/>`).join("")}</g>`,
  ].join("");
}

/** The mark beside the wordmark. */
export function lockupSvg(theme: Theme, height = 48): string {
  const { width, height: h } = lockupLayout();
  return `<svg ${SVG} width="${+((height * width) / h).toFixed(1)}" height="${height}" viewBox="0 0 ${width} ${h}" role="img"><title>Islet</title>${lockupArt({ island: fg(theme), water: sea(theme), ink: fg(theme) })}</svg>\n`;
}

/**
 * The mark for a page: the island in the text colour, the water in the page's accent (`--accent`, light and dark).
 * Decorative where the brand name is written beside it.
 */
export function inlineMark(size: number, className = "logo"): string {
  return `<svg class="${className}" width="${size}" height="${size}" viewBox="0 0 ${GRID} ${GRID}" aria-hidden="true" focusable="false"><path fill="currentColor" d="${ISLAND}"/><path class="logo-sea" d="${WATER}"/></svg>`;
}

/** The lockup for a page, with its name for screen readers, in the text colour and the page's accent. */
export function inlineLockup(height: number, className = "lockup"): string {
  const { width, height: h } = lockupLayout();
  return `<svg class="${className}" width="${+((height * width) / h).toFixed(1)}" height="${height}" viewBox="0 0 ${width} ${h}" role="img" aria-label="Islet"><title>Islet</title>${lockupArt({ island: "currentColor", ink: "currentColor" })}</svg>`;
}
