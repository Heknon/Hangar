import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_ROUTES } from "../broker/http.ts";
import { go, python, typescript, type Document } from "./codegen.ts";
import { openApiDocument } from "./spec.ts";

/**
 * `bun run generate`: writes the OpenAPI document and, from it, the SDKs' generated code. `--check` writes nothing
 * and fails, naming the stale files, when what is committed differs (the drift test runs the same check).
 */

const ROOT = join(import.meta.dir, "../../../..");

/** Every generated file, by its path from the repository root, and its content as of now. */
export function generated(): Record<string, string> {
  const version = (JSON.parse(readFileSync(join(ROOT, "apps/broker/package.json"), "utf8")) as { version: string }).version;
  const document = openApiDocument(API_ROUTES, { version });
  const doc = document as unknown as Document;
  return {
    "docs/api/openapi.json": `${JSON.stringify(document, null, 2)}\n`,
    "packages/sdk/src/generated.ts": typescript(doc),
    "sdks/python/hangar_sdk/_generated.py": python(doc),
    "sdks/terraform/internal/client/generated.go": go(doc),
  };
}

/** The generated files whose committed copy is missing or differs. */
export function stale(files = generated()): string[] {
  return Object.entries(files)
    .filter(([path, content]) => {
      try {
        return readFileSync(join(ROOT, path), "utf8") !== content;
      } catch {
        return true;
      }
    })
    .map(([path]) => path);
}

if (import.meta.main) {
  const files = generated();
  if (process.argv.includes("--check")) {
    const old = stale(files);
    if (old.length) {
      console.error(`Stale generated files (run \`bun run generate\`):\n${old.map((path) => `  ${path}`).join("\n")}`);
      process.exit(1);
    }
    console.log(`${Object.keys(files).length} generated files are up to date.`);
  } else {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(ROOT, path), content);
    console.log(`Wrote ${Object.keys(files).join(", ")}.`);
  }
}
