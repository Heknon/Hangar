import { deflateSync } from "node:zlib";

/**
 * A small rasteriser for the mark's own paths (absolute M, L, H, V, C and Z, filled with the non-zero rule), and
 * PNG and ICO encoders: enough to make the favicons and app icons from mark.ts with no browser and no dependency,
 * byte for byte the same on every run, so a test can check the committed files are what the source makes.
 */

export interface Shape {
  d: string;
  /** `#rrggbb`. */
  fill: string;
}

type Pt = [number, number];

/** A path as closed polygons, its curves flattened into short lines. */
export function polygons(d: string): Pt[][] {
  const out: Pt[][] = [];
  let poly: Pt[] = [];
  let x = 0;
  let y = 0;
  for (const [, cmd, args] of d.matchAll(/([MLHVCZ])([^MLHVCZ]*)/g)) {
    const n = args!.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    switch (cmd) {
      case "M":
        if (poly.length) out.push(poly);
        [x, y] = [n[0]!, n[1]!];
        poly = [[x, y]];
        break;
      case "L":
        [x, y] = [n[0]!, n[1]!];
        poly.push([x, y]);
        break;
      case "H":
        x = n[0]!;
        poly.push([x, y]);
        break;
      case "V":
        y = n[0]!;
        poly.push([x, y]);
        break;
      case "C": {
        const [x1, y1, x2, y2, x3, y3] = n as [number, number, number, number, number, number];
        for (let i = 1; i <= 24; i++) {
          const t = i / 24;
          const u = 1 - t;
          poly.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        [x, y] = [x3, y3];
        break;
      }
      case "Z":
        if (poly.length) out.push(poly);
        poly = [];
        break;
    }
  }
  if (poly.length) out.push(poly);
  return out;
}

/** How much of each pixel a path covers (0 to 1), at `scale` pixels per unit, sampled 8 by 8 in each pixel. */
function coverage(d: string, size: number, scale: number): Float32Array {
  const SS = 8;
  const cover = new Float32Array(size * size);
  const edges = polygons(d).flatMap((p) => p.map((a, i) => [a, p[(i + 1) % p.length]!] as [Pt, Pt]));
  for (let sy = 0; sy < size * SS; sy++) {
    const y = (sy + 0.5) / SS / scale;
    const hits: { x: number; w: number }[] = [];
    for (const [[x0, y0], [x1, y1]] of edges) {
      if (y0 === y1 || y < Math.min(y0, y1) || y >= Math.max(y0, y1)) continue;
      hits.push({ x: (x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)) * scale, w: y1 > y0 ? 1 : -1 });
    }
    hits.sort((a, b) => a.x - b.x);
    let winding = 0;
    for (let i = 0; i < hits.length - 1; i++) {
      winding += hits[i]!.w;
      if (!winding) continue;
      const from = Math.max(0, hits[i]!.x);
      const to = Math.min(size, hits[i + 1]!.x);
      const row = Math.floor(sy / SS) * size;
      for (let sx = Math.ceil(from * SS - 0.5); (sx + 0.5) / SS < to; sx++) cover[row + Math.floor(sx / SS)]! += 1 / (SS * SS);
    }
  }
  return cover;
}

/** RGBA pixels of `shapes` drawn in order, on a transparent ground, the grid of `units` scaled to `size` pixels. */
export function rasterize(shapes: Shape[], size: number, units: number): Uint8Array {
  const px = new Float32Array(size * size * 4);
  for (const shape of shapes) {
    const c = coverage(shape.d, size, size / units);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(shape.fill.slice(i, i + 2), 16) / 255) as [number, number, number];
    for (let i = 0; i < size * size; i++) {
      const a = Math.min(1, c[i]!);
      if (!a) continue;
      const o = i * 4;
      const da = px[o + 3]!;
      const na = a + da * (1 - a);
      px[o] = (r * a + px[o]! * da * (1 - a)) / na;
      px[o + 1] = (g * a + px[o + 1]! * da * (1 - a)) / na;
      px[o + 2] = (b * a + px[o + 2]! * da * (1 - a)) / na;
      px[o + 3] = na;
    }
  }
  return Uint8Array.from(px, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An RGBA image as a PNG file. */
export function png(rgba: Uint8Array, size: number): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = new Uint8Array(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** PNG images of the sizes given, as one ICO file (PNG entries, as every browser since 2009 reads). */
export function ico(images: { size: number; png: Uint8Array }[]): Uint8Array {
  const head = 6 + 16 * images.length;
  const out = new Uint8Array(head + images.reduce((n, i) => n + i.png.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, images.length, true);
  let at = head;
  images.forEach((image, i) => {
    const e = 6 + 16 * i;
    out[e] = image.size >= 256 ? 0 : image.size;
    out[e + 1] = image.size >= 256 ? 0 : image.size;
    view.setUint16(e + 4, 1, true);
    view.setUint16(e + 6, 32, true);
    view.setUint32(e + 8, image.png.length, true);
    view.setUint32(e + 12, at, true);
    out.set(image.png, at);
    at += image.png.length;
  });
  return out;
}
