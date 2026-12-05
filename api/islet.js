// The hosted control plane's Vercel function: the bundle `bun run vercel:build` writes from deploy/vercel/function.ts.
export { default, GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } from "./_islet/function.js";
