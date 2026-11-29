import { chmodSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
// Embedded in the compiled binary (Bun's file imports): PGlite otherwise reads these from beside its own code.
import pgliteWasm from "@electric-sql/pglite/pglite.wasm" with { type: "file" };
import initdbWasm from "@electric-sql/pglite/initdb.wasm" with { type: "file" };
import pgliteData from "@electric-sql/pglite/pglite.data" with { type: "file" };

/**
 * The embedded Postgres of `hangar server start --local`: PGlite (Postgres compiled to WebAssembly) with its
 * data in `dir`, so environments and settings survive a restart. One process, one connection: enough for one
 * person on one machine, and nothing to install.
 */
export async function openLocalDb(dir: string): Promise<PGlite> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const db = await PGlite.create(dir, {
    pgliteWasmModule: await WebAssembly.compile(await Bun.file(pgliteWasm).arrayBuffer()),
    initdbWasmModule: await WebAssembly.compile(await Bun.file(initdbWasm).arrayBuffer()),
    fsBundle: Bun.file(pgliteData),
  });
  // PGlite's file system writes 0666 and 0777 whatever the umask: take group and others off what it made. Files it
  // makes later are inside directories only the owner can enter.
  ownerOnly(dir);
  return db;
}

function ownerOnly(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    chmodSync(path, statSync(path).mode & 0o700);
    if (entry.isDirectory()) ownerOnly(path);
  }
}
