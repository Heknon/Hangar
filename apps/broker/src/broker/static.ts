import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

export const CONSOLE_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'";

/** `apps/web/dist` in this repository, when it has been built. */
export function defaultUiDir(): string | undefined {
  const dir = fileURLToPath(new URL("../../../web/dist", import.meta.url));
  return existsSync(join(dir, "index.html")) ? dir : undefined;
}

export type StaticHandler = (req: IncomingMessage, res: ServerResponse) => boolean;

export interface StaticOptions {
  /**
   * Cloud mode: `/` is the public landing page (`site/index.html`, from apps/site) for a browser without a
   * session cookie, and the console for one with. Self-hosted, `/` is always the console (its sign-in).
   */
  landing?: { sessionCookies: readonly string[] };
}

const hasCookie = (req: IncomingMessage, names: readonly string[]) =>
  (req.headers.cookie ?? "").split(";").some((part) => names.includes(part.slice(0, part.indexOf("=")).trim()));

/**
 * Serves the built console (a single-page app) and, beside it, the docs and the public site that apps/site builds
 * into the same directory: files by path; for an extension-less path, `<path>.html` or `<path>/index.html` (the
 * docs' pages), a 404 page for anything else under `/docs`, and the console's `index.html` for the rest.
 * `/site/` is only ever served as the landing page, and the docs' 404 page always with status 404. A file is
 * served only where it really is under `root`: a symbolic link that leads out of it is not followed. Vite's
 * content-hashed `/assets/*` are cached for a year; everything else revalidates.
 */
export function staticHandler(root: string, options: StaticOptions = {}): StaticHandler {
  const base = resolve(root);
  const send = (req: IncomingMessage, res: ServerResponse, file: string, size: number, status = 200, vary?: string) => {
    const ext = extname(file).toLowerCase();
    const hashed = file.startsWith(`${join(base, "assets")}${sep}`);
    res.writeHead(status, {
      "content-type": TYPES[ext] ?? "application/octet-stream",
      "content-length": String(size),
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(vary ? { vary } : {}),
      ...(ext === ".html" ? { "content-security-policy": CONSOLE_CSP, "x-frame-options": "DENY", "referrer-policy": "same-origin" } : {}),
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
  };
  let realBase: string | undefined;
  /** The size of the file at `path`, if it is one and it is under the root once links are resolved. */
  const fileAt = (path: string) => {
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return undefined;
      realBase ??= realpathSync(base);
      return realpathSync(path).startsWith(`${realBase}${sep}`) ? stat.size : undefined;
    } catch {
      return undefined;
    }
  };

  return (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://ui").pathname);
    } catch {
      return false;
    }
    if (path.includes("\0")) return false;
    const file = normalize(join(base, path));
    if (file !== base && !file.startsWith(`${base}${sep}`)) return false;
    const notFoundPage = join(base, "docs", "404.html");
    const serve = (candidate: string, status = 200, vary?: string) => {
      const size = fileAt(candidate);
      if (size === undefined) return false;
      // However it is asked for (/docs/404, /docs/404.html), the 404 page says 404.
      send(req, res, candidate, size, candidate === notFoundPage ? 404 : status, vary);
      return true;
    };
    const site = join(base, "site");
    if (file === site || file.startsWith(`${site}${sep}`)) return false;
    if (path === "/" && options.landing) {
      if (!hasCookie(req, options.landing.sessionCookies) && serve(join(base, "site", "index.html"), 200, "Cookie")) return true;
      return serve(join(base, "index.html"), 200, "Cookie");
    }
    if (serve(file)) return true;
    if (extname(path)) return false;
    const docs = join(base, "docs");
    const inDocs = file === docs || file.startsWith(`${docs}${sep}`);
    if (inDocs) {
      if (serve(`${file.replace(/[\\/]+$/, "")}.html`) || serve(join(file, "index.html"))) return true;
      return serve(notFoundPage, 404);
    }
    return serve(join(base, "index.html"));
  };
}
