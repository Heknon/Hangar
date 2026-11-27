import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { gunzipSync } from "node:zlib";
import { HangarError } from "@hangar/protocol";

const text = (block: Buffer, start: number, length: number) => {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};
const octal = (block: Buffer, start: number, length: number) => Number.parseInt(text(block, start, length).trim() || "0", 8);

function safePath(dest: string, name: string): string | undefined {
  const clean = normalize(name.replace(/^\.?\/+/, ""));
  if (!clean || clean === "." ) return undefined;
  if (clean.startsWith("..") || clean.startsWith("/")) throw new HangarError("invalid_spec", `archive entry ${name} escapes the destination`);
  return join(dest, clean);
}

/**
 * Extract a (possibly gzipped) tar: regular files and directories only. Links and devices are
 * skipped, since a skill never needs them and they are the usual path-escape vector.
 */
export function extractTar(archive: Buffer, dest: string): void {
  const data = archive[0] === 0x1f && archive[1] === 0x8b ? gunzipSync(archive) : archive;
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = text(header, 345, 155);
    const body = data.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = text(body, 0, body.length);
      continue;
    }
    if (type === "x") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
      if (path) longName = path;
      continue;
    }
    if (type === "g") continue;
    const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;
    const target = safePath(dest, name);
    if (!target) continue;
    const mode = octal(header, 100, 8) & 0o777;
    if (type === "5") {
      mkdirSync(target, { recursive: true });
    } else if (type === "0" || type === "\0" || type === "7") {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body, { mode: mode & 0o111 ? 0o755 : 0o644 });
    }
  }
}
