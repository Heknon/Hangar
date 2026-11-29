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
  return PGlite.create(dir, {
    pgliteWasmModule: await WebAssembly.compile(await Bun.file(pgliteWasm).arrayBuffer()),
    initdbWasmModule: await WebAssembly.compile(await Bun.file(initdbWasm).arrayBuffer()),
    fsBundle: Bun.file(pgliteData),
  });
}
