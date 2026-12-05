import { escape } from "./html.ts";

/**
 * Drawing helpers for the site's diagrams: inline SVG whose colours all come from the page's tokens through
 * classes (diagrams.css), so a diagram follows light and dark with the page and holds no colour of its own. Labels
 * are in the mono face; widths are measured as JetBrains Mono's advance (0.6 em).
 */

export const FONT = 12;
/** A label's width in user units at `size`. */
export const textWidth = (text: string, size = FONT) => text.length * size * 0.6;

type Attrs = Record<string, string | number | undefined>;
const attrs = (a: Attrs) =>
  Object.entries(a)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ` ${k}="${escape(String(v))}"`)
    .join("");

export function text(x: number, y: number, value: string, a: Attrs = {}): string {
  return `<text${attrs({ x, y, ...a })}>${escape(value)}</text>`;
}

/** Lines of text from (x, y), `gap` apart. */
export function lines(x: number, y: number, values: string[], a: Attrs = {}, gap = 18): string {
  return values.map((v, i) => text(x, y + i * gap, v, a)).join("");
}

export function rect(x: number, y: number, w: number, h: number, cls: string, r = 6): string {
  return `<rect${attrs({ x, y, width: w, height: h, rx: r, class: cls })}/>`;
}

export function path(d: string, cls: string, extra: Attrs = {}): string {
  return `<path${attrs({ d, class: cls, ...extra })}/>`;
}

export function line(x1: number, y1: number, x2: number, y2: number, cls = "dg-line"): string {
  return `<line${attrs({ x1, y1, x2, y2, class: cls })}/>`;
}

/** An arrowhead marker, `id`-scoped so two diagrams on a page do not share one. */
export function arrowMarker(id: string): string {
  return `<defs><marker id="${id}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0.5L7.5 4L0 7.5" class="dg-head"/></marker></defs>`;
}

/** A small numbered disc, for steps. */
export function step(x: number, y: number, n: number): string {
  return `<circle${attrs({ cx: x, cy: y, r: 8, class: "dg-step" })}/>${text(x, y + 4, String(n), { class: "dg-step-n", "text-anchor": "middle" })}`;
}

export interface Figure {
  /** The id prefix; also the title's and description's ids. */
  id: string;
  title: string;
  /** What the picture shows, in sentences, for screen readers and as a check that it can be said in words. */
  desc: string;
  width: number;
  height: number;
  body: string;
  /** Extra classes on the <svg>. */
  className?: string;
}

/** An inline SVG with its title and description, sized by its viewBox to the width of its container. */
export function figure(f: Figure): string {
  return `<svg class="dg${f.className ? ` ${f.className}` : ""}" viewBox="0 0 ${f.width} ${f.height}" role="img" aria-labelledby="${f.id}-title ${f.id}-desc" focusable="false"><title id="${f.id}-title">${escape(f.title)}</title><desc id="${f.id}-desc">${escape(f.desc)}</desc>${f.body}</svg>`;
}

/**
 * A diagram drawn twice, wide for desktops and narrow for phones; CSS shows one (the other is display: none, so
 * screen readers meet it once). `caption` is the one sentence that says what it shows.
 */
export function responsive(id: string, wide: Omit<Figure, "id">, narrow: Omit<Figure, "id">, caption: string, className = ""): string {
  return `<figure class="diagram${className ? ` ${className}` : ""}" id="${id}">${figure({ ...wide, id: `${id}-w`, className: `dg-wide ${wide.className ?? ""}`.trim() })}${figure({ ...narrow, id: `${id}-n`, className: `dg-narrow ${narrow.className ?? ""}`.trim() })}<figcaption>${escape(caption)}</figcaption></figure>`;
}
