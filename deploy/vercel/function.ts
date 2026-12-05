import { createHostedHandler } from "@islet/broker/hosted";

/**
 * The hosted control plane's one Vercel function (docs/operations/hosted.md). vercel.json sends the API's paths
 * to it (/v1, /internal, /.well-known, /healthz, /readyz, /api/auth); the console, the docs and the landing page
 * are Vercel's static output. A rewrite names the original path in `_islet_path` as well, in case the function is
 * handed the destination's: the handler takes whichever is the request's own.
 *
 * `bun run vercel:build` bundles this file into api/_islet/function.js, which api/islet.js serves: Vercel's
 * function builder then traces and compiles one JavaScript file instead of type-checking the whole monorepo
 * (which ran out of memory in `vercel build`), and an instance starts from one file.
 */
const handler = createHostedHandler(process.env);

const PATH_PARAM = "_islet_path";
/** Vercel adds a rewrite's named parameter to the destination's query too (`islet_rest=<the rest>`). */
const REST_PARAM = "islet_rest";

export function originalRequest(request: Request): Request {
  const url = new URL(request.url);
  const named = url.searchParams.get(PATH_PARAM);
  if (named === null) return request;
  url.searchParams.delete(PATH_PARAM);
  url.searchParams.delete(REST_PARAM);
  if (url.pathname === "/api/islet" || url.pathname === "/api/islet.js") url.pathname = named.startsWith("/") ? named : `/${named}`;
  return new Request(url.href, request);
}

const serve = (request: Request) => handler.fetch(originalRequest(request));

export default { fetch: serve };
export const GET = serve;
export const HEAD = serve;
export const POST = serve;
export const PUT = serve;
export const PATCH = serve;
export const DELETE = serve;
export const OPTIONS = serve;
