import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brandFiles, ROOT } from "./build.ts";
import { COLORS } from "./mark.ts";
import { polygons, rasterize } from "./raster.ts";
import { inlineLockup, inlineMark, markSvg } from "./svg.ts";

describe("the brand files", () => {
  it("are what packages/brand/src/build.ts makes from the mark (run it and commit them)", () => {
    const stale: string[] = [];
    for (const [path, data] of Object.entries(brandFiles())) {
      const file = join(ROOT, path);
      const want = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
      if (!existsSync(file) || !readFileSync(file).equals(want)) stale.push(path);
    }
    expect(stale).toEqual([]);
  });

  it("are the whole favicon set the console's index.html and the site link to", () => {
    const html = readFileSync(join(ROOT, "apps/web/index.html"), "utf8");
    for (const name of ["favicon.svg", "favicon.ico", "apple-touch-icon.png"]) {
      expect(Object.keys(brandFiles())).toContain(`apps/web/public/${name}`);
      expect(html).toContain(`href="/${name}"`);
    }
    // The ICO holds 16, 32 and 48 pixel PNGs.
    const ico = Buffer.from(brandFiles()["apps/web/public/favicon.ico"] as Uint8Array);
    expect(ico.readUInt16LE(4)).toBe(3);
    expect([ico[6], ico[22], ico[38]]).toEqual([16, 32, 48]);
  });

  it("use only the console's colours", () => {
    const styles = readFileSync(join(ROOT, "apps/web/app/styles.css"), "utf8");
    const [light, dark] = [/^:root \{[\s\S]*?^\}/m.exec(styles)![0], /@media \(prefers-color-scheme: dark\) \{\n {2}:root \{[\s\S]*?^\}/m.exec(styles)![0]];
    const token = (block: string, name: string) => new RegExp(`--${name}: (#[0-9a-f]{6})`).exec(block)?.[1];
    expect(COLORS).toEqual({ ink: token(light, "text"), paper: token(light, "bg"), accent: token(light, "accent"), inkDark: token(dark, "text"), paperDark: token(dark, "bg"), accentDark: token(dark, "accent") } as never);
    const allowed = new Set<string>(Object.values(COLORS));
    for (const [path, data] of Object.entries(brandFiles())) {
      if (typeof data !== "string") continue;
      expect(`${path}: ${data.match(/#[0-9a-f]{6}/gi)?.filter((c) => !allowed.has(c.toLowerCase())) ?? []}`).toBe(`${path}: `);
      expect(data).toContain("<title>");
    }
  });

  it("draw the in-page logo in the page's colours, never its own", () => {
    for (const svg of [inlineMark(20), inlineLockup(22)]) {
      expect(svg).not.toMatch(/#[0-9a-f]{3,6}\b/i);
      expect(svg).toContain('class="logo-sea"');
    }
    expect(inlineLockup(22)).toContain("<title>Islet</title>");
    expect(markSvg("dark")).toContain(COLORS.accentDark);
  });
});

describe("the rasteriser", () => {
  it("flattens curves and fills by the non-zero rule, edges anti-aliased", () => {
    expect(polygons("M0 0H4V4H0Z")).toEqual([[[0, 0], [4, 0], [4, 4], [0, 4]]]);
    // A 4 by 4 square on a 4 unit grid at 8 pixels: every pixel covered.
    const full = rasterize([{ d: "M0 0H4V4H0Z", fill: "#ff0000" }], 8, 4);
    expect([...full.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    expect(full.filter((_, i) => i % 4 === 3).every((a) => a === 255)).toBe(true);
    // Half a pixel covered: half alpha.
    const half = rasterize([{ d: "M0 0H0.5V1H0Z", fill: "#000000" }], 1, 1);
    expect(half[3]).toBe(128);
  });
});
