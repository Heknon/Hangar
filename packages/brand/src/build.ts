import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { COLORS, GRID, ISLAND, scale, TILE, translate, WATER } from "./mark.ts";
import { ico, png, rasterize, type Shape } from "./raster.ts";
import { lockupSvg, markSvg, tileSvg, wordmarkSvg, type Theme } from "./svg.ts";

/**
 * Every brand file, made from mark.ts: the logo SVGs (packages/brand/assets) and the console's icons
 * (apps/web/public, which the console's build copies beside index.html and the broker serves at `/`).
 *
 *   bun packages/brand/src/build.ts
 *
 * The output is committed; packages/brand/src/brand.test.ts fails when a file differs from what this makes.
 */

export const ROOT = join(import.meta.dirname, "..", "..", "..");

/** The tile's shapes, the mark inset by `inset` units (an icon a platform crops or rounds keeps it clear). */
function tileShapes(inset: number, square: boolean): Shape[] {
  const k = (GRID - 2 * inset) / GRID;
  const art = (d: string) => translate(scale(d, k), inset, inset);
  return [
    { d: square ? `M0 0H${GRID}V${GRID}H0Z` : TILE, fill: COLORS.ink },
    { d: art(ISLAND), fill: COLORS.inkDark },
    { d: art(WATER), fill: COLORS.accentDark },
  ];
}

const tilePng = (size: number, inset = 0, square = false) => png(rasterize(tileShapes(inset, square), size, GRID), size);

/** The files, by path from the repository's root. */
export function brandFiles(): Record<string, string | Uint8Array> {
  const files: Record<string, string | Uint8Array> = {};
  for (const theme of ["light", "dark"] as Theme[]) {
    files[`packages/brand/assets/mark-${theme}.svg`] = markSvg(theme);
    files[`packages/brand/assets/wordmark-${theme}.svg`] = wordmarkSvg(theme);
    files[`packages/brand/assets/lockup-${theme}.svg`] = lockupSvg(theme);
  }
  files["packages/brand/assets/icon.svg"] = tileSvg(512);
  files["packages/brand/assets/icon-512.png"] = tilePng(512);

  files["apps/web/public/favicon.svg"] = tileSvg(32);
  files["apps/web/public/favicon.ico"] = ico([16, 32, 48].map((size) => ({ size, png: tilePng(size) })));
  // iOS rounds the corners itself and wants no transparency: a square tile, the mark in from the edge.
  files["apps/web/public/apple-touch-icon.png"] = tilePng(180, 1.5, true);
  return files;
}

if (import.meta.main) {
  for (const [path, data] of Object.entries(brandFiles())) {
    mkdirSync(dirname(join(ROOT, path)), { recursive: true });
    writeFileSync(join(ROOT, path), data);
    console.log(path);
  }
}
