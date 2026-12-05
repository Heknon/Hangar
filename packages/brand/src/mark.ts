/**
 * Islet's mark and wordmark, as geometry: every logo file, favicon and in-page logo is made from what this file
 * says (build.ts writes the files, raster.ts draws the PNGs), so they cannot drift apart. docs/brand.md has the
 * rules for using them.
 *
 * The mark is an islet over a waterline: a solid island, steep on one side and long on the other as a real one is,
 * standing clear of a straight line of water. It is drawn on a 16 unit grid so that at 16 and 32 pixels every edge
 * that can fall on a pixel does: the waterline is two pixels tall at 16 and the gap above it one.
 */

/** The colours, from the console's tokens (apps/web/app/styles.css): its ink, its paper and its one accent. */
export const COLORS = {
  /** `--text` in light mode: the island on a light ground, and the favicon's tile. */
  ink: "#17181b",
  /** `--bg` in light mode. */
  paper: "#ffffff",
  /** `--accent` in light mode: the waterline on a light ground. */
  accent: "#b8400f",
  /** `--text` in dark mode: the island on a dark ground. */
  inkDark: "#e8e8e6",
  /** `--bg` in dark mode. */
  paperDark: "#131416",
  /** `--accent` in dark mode: the waterline on a dark ground, and on the favicon's ink tile. */
  accentDark: "#ee7a44",
} as const;

/** The mark's grid: 16 units square. */
export const GRID = 16;

/** The island: a closed path of absolute M, L, C and Z commands, on the 16 unit grid. */
export const ISLAND = "M2 10L3 7.8C4 5.5 5.1 3.6 6.8 3.5C8.4 3.4 9.3 4.8 10.5 6.2C11.7 7.5 12.9 8.6 14 10Z";

/** The waterline: a two unit band across the grid, one unit below the island. */
export const WATER = "M1 11H15V13H1Z";

/** The favicon's tile: the whole grid, its corners rounded by 3.5 units. */
export const TILE = roundedRect(0, 0, GRID, GRID, 3.5);

/** A rounded rectangle as M, L, C and Z commands (the rasteriser reads no arcs). */
export function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  const k = r * 0.5523;
  const n = (v: number) => +v.toFixed(3);
  return [
    `M${n(x + r)} ${n(y)}`,
    `L${n(x + w - r)} ${n(y)}`,
    `C${n(x + w - r + k)} ${n(y)} ${n(x + w)} ${n(y + r - k)} ${n(x + w)} ${n(y + r)}`,
    `L${n(x + w)} ${n(y + h - r)}`,
    `C${n(x + w)} ${n(y + h - r + k)} ${n(x + w - r + k)} ${n(y + h)} ${n(x + w - r)} ${n(y + h)}`,
    `L${n(x + r)} ${n(y + h)}`,
    `C${n(x + r - k)} ${n(y + h)} ${n(x)} ${n(y + h - r + k)} ${n(x)} ${n(y + h - r)}`,
    `L${n(x)} ${n(y + r)}`,
    `C${n(x)} ${n(y + r - k)} ${n(x + r - k)} ${n(y)} ${n(x + r)} ${n(y)}`,
    "Z",
  ].join("");
}

/**
 * The wordmark, "Islet", drawn as monoline strokes rather than set in a font, so the files need no font and look the
 * same everywhere. Cap height 16, x-height 11.4, strokes 2.3 units with flat ends; the l and the t end in the same
 * short tail, which tells the l from the I at any size. Each letter is its paths and its advance.
 */
export const WORDMARK_STROKE = 2.3;
const LETTERS: { paths: string[]; advance: number }[] = [
  // I
  { paths: ["M1.15 0V16"], advance: 5.4 },
  // s
  {
    paths: ["M8.2 6.9C7.6 5.5 6.3 4.75 4.6 4.75C2.6 4.75 1.25 5.8 1.25 7.35C1.25 9 2.7 9.6 4.7 10.1C6.8 10.6 8.4 11.3 8.4 13.15C8.4 14.85 6.9 15.85 4.75 15.85C2.75 15.85 1.3 15.1 0.7 13.6"],
    advance: 11.2,
  },
  // l
  { paths: ["M1.15 0V12.4C1.15 14.7 2.2 15.85 4.3 15.85H5"], advance: 7.6 },
  // e
  {
    paths: ["M1.15 10.35H9.35C9.35 7 7.6 4.75 5.25 4.75C2.75 4.75 1.15 7.1 1.15 10.3C1.15 13.6 2.9 15.85 5.4 15.85C7.1 15.85 8.35 15.1 9.05 13.75"],
    advance: 12.4,
  },
  // t
  { paths: ["M2.95 1.7V12.4C2.95 14.7 4 15.85 6.1 15.85H6.8", "M0 5.85H6.6"], advance: 7 },
];

/** The wordmark's paths, laid out from x = 0, and its width; the strokes keep within 0 to 16 vertically. */
export function wordmarkPaths(): { paths: string[]; width: number } {
  const paths: string[] = [];
  let x = 0;
  for (const letter of LETTERS) {
    for (const d of letter.paths) paths.push(translate(d, x, 0));
    x += letter.advance;
  }
  return { paths, width: +(x - 1.6).toFixed(2) };
}

/** A path of absolute commands moved by (dx, dy). */
export function translate(d: string, dx: number, dy: number): string {
  return d.replace(/([MLCHV])([^MLCHVZ]*)/g, (_, cmd: string, args: string) => {
    const nums = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    const moved = nums.map((v, i) => {
      if (cmd === "H") return v + dx;
      if (cmd === "V") return v + dy;
      return i % 2 === 0 ? v + dx : v + dy;
    });
    return `${cmd}${moved.map((v) => +v.toFixed(3)).join(" ")}`;
  });
}

/** A path of absolute commands scaled by `k` about the origin. */
export function scale(d: string, k: number): string {
  return d.replace(/([MLCHV])([^MLCHVZ]*)/g, (_, cmd: string, args: string) => {
    const nums = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    return `${cmd}${nums.map((v) => +(v * k).toFixed(3)).join(" ")}`;
  });
}
