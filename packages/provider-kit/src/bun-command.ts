import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";

/** The file name of a path written for either system (a Windows path names `bun.exe` with backslashes). */
const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;

/**
 * `bun <script>` loads a `.env` from the directory it starts in and runs the preloads of a `bunfig.toml` there.
 * A provider starts wherever the broker or the CLI was started, which can be someone's repository. These are
 * Bun's options that keep it from doing either: no .env, and an empty config in place of the directory's
 * (`NUL` on Windows, which has no /dev/null).
 */
export function bunIsolation(platform: NodeJS.Platform = process.platform): string[] {
  return ["--no-env-file", `--config=${platform === "win32" ? "NUL" : "/dev/null"}`];
}

/** bun, bun.exe, bun-1.4.4, BUN.EXE: Bun by its file name, in any case. */
const BUN_NAME = /^bun(-v?\d[\w.+-]*)?(\.exe)?$/i;
/** bunx and `bun x` run a package, and take none of Bun's runtime options. */
const BUNX_NAME = /^bunx(\.exe)?$/i;
const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"]);

/** Where a command's executable is: a path as given (absolute or relative), else the first match on PATH. */
function locate(bin: string, env: NodeJS.ProcessEnv): string | undefined {
  const isFile = (path: string) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) return isFile(resolve(bin)) ? resolve(bin) : undefined;
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) if (isFile(join(dir, bin))) return join(dir, bin);
  return existsSync(bin) && isFile(bin) ? resolve(bin) : undefined;
}

/** Whether a file is a script Bun would run: by its extension, or a `#!` line that names bun. */
function bunScript(path: string): boolean {
  if (SCRIPT_EXTENSIONS.has(extname(path).toLowerCase())) return true;
  const head = Buffer.alloc(128);
  const fd = openSync(path, "r");
  try {
    const read = readSync(fd, head, 0, head.length, 0);
    const line = head.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
    return line.startsWith("#!") && /(^|[\s/])bun(\s|$)/.test(line.slice(2));
  } finally {
    closeSync(fd);
  }
}

/**
 * The command a provider is started with, so that Bun reads nothing from the working directory:
 *
 * - Bun itself (any name BUN_NAME matches) gets each isolation option it does not already have, ahead of its
 *   own arguments; `bun x` and bunx are left alone (they take no runtime options).
 * - A script Bun would run (a .ts or .js file, or one whose `#!` line names bun), given directly or found on
 *   PATH, is run by Bun with the options: `runtime` (this process's Bun, else `bun`), the options, the script.
 * - Anything else runs as given. A wrapper (`env bun …`, `sh -c "bun …"`) is not looked into: start a provider
 *   as `bun <script>`, the script itself, or a compiled executable.
 */
export function isolatedCommand(
  command: readonly string[],
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; runtime?: string } = {},
): string[] {
  const [bin, ...args] = command;
  if (!bin) return [...command];
  const isolation = bunIsolation(options.platform);
  const name = fileName(bin);
  if (BUNX_NAME.test(name)) return [...command];
  if (BUN_NAME.test(name)) {
    if (args[0] === "x") return [...command];
    const missing = isolation.filter((option) => {
      const flag = option.split("=")[0]!;
      return !args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
    });
    return [bin, ...missing, ...args];
  }
  const script = locate(bin, options.env ?? process.env);
  if (!script || !bunScript(script)) return [...command];
  const runtime = options.runtime ?? (BUN_NAME.test(fileName(process.execPath)) ? process.execPath : "bun");
  return [runtime, ...isolation, script, ...args];
}
