import { createReadStream, existsSync, statSync } from "node:fs";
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

/**
 * Serves a built single-page app: files by path, `index.html` for any other extension-less path.
 * Vite's content-hashed `/assets/*` are cached for a year; everything else revalidates.
 */
export function staticHandler(root: string): StaticHandler {
  const base = resolve(root);
  const send = (req: IncomingMessage, res: ServerResponse, file: string, size: number) => {
    const ext = extname(file).toLowerCase();
    const hashed = file.startsWith(`${join(base, "assets")}${sep}`);
    res.writeHead(200, {
      "content-type": TYPES[ext] ?? "application/octet-stream",
      "content-length": String(size),
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(ext === ".html" ? { "content-security-policy": CONSOLE_CSP, "x-frame-options": "DENY", "referrer-policy": "same-origin" } : {}),
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
  };
  const fileAt = (path: string) => {
    try {
      const stat = statSync(path);
      return stat.isFile() ? stat.size : undefined;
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
    const size = fileAt(file);
    if (size !== undefined) {
      send(req, res, file, size);
      return true;
    }
    if (extname(path)) return false;
    const index = join(base, "index.html");
    const indexSize = fileAt(index);
    if (indexSize === undefined) return false;
    send(req, res, index, indexSize);
    return true;
  };
}
