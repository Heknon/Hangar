import { closeSync, openSync, readSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * `bun <script>` loads a `.env` from the directory it starts in and runs the preloads of a `bunfig.toml` there.
 * A provider starts wherever the broker or the CLI was started, which can be someone's repository. These are
 * Bun's options that keep it from doing either: no .env, and an empty config in place of the directory's
 * (`NUL` on Windows, which has no /dev/null).
 */
export function bunIsolation(platform: NodeJS.Platform = process.platform): string[] {
  return ["--no-env-file", `--config=${platform === "win32" ? "NUL" : "/dev/null"}`];
}

/** Bun by its file name: bun, bun.exe, or bun-<version> (bun-1.4.4, bun-1.5.0-canary.1, bun-2.0.0-beta), in any case. */
const BUN_NAME = /^bun(-\d+(\.\d+)*(-(alpha|beta|rc|canary|preview)[0-9a-z.]*)?)?(\.exe)?$/i;
const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
export const isBun = (path: string) => BUN_NAME.test(fileName(path));

/** An executable on PATH, as a shell finds it; undefined when there is none. Never the working directory. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try {
      if (statSync(join(dir, name)).isFile()) return join(dir, name);
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

/** A file's `#!` line split into words, or undefined when it has none or cannot be read (execute-only, say). */
function shebang(path: string): string[] | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(256);
      const line = head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString("utf8").split("\n")[0] ?? "";
      return line.startsWith("#!") ? line.slice(2).trim().split(/\s+/).filter(Boolean) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** `options` with whichever isolation option it lacks put first. Only Bun's own leading options count. */
function isolate(options: string[], platform: NodeJS.Platform | undefined): string[] {
  const missing = bunIsolation(platform).filter((option) => {
    const flag = option.split("=")[0]!;
    return !options.some((given) => given === flag || given.startsWith(`${flag}=`));
  });
  return [...missing, ...options];
}

/**
 * The command a provider is started with, so that Bun reads nothing from the working directory:
 *
 * - If the command is bun (by name), whichever of the isolation options is missing among bun's own leading
 *   options (those before the script or subcommand) is added; `bun x` is left as it is (it takes none).
 * - If the command is a script whose `#!` line runs bun, it is run as `<that bun> <isolation options and the
 *   line's own options> <script>`, with bun found as the `#!` line would find it (on PATH for `env`).
 * - Anything else (env or sh wrappers, other interpreters, compiled programs) runs unchanged and is not covered.
 */
export function isolatedCommand(command: readonly string[], options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): string[] {
  const [bin, ...args] = command;
  if (!bin) return [...command];
  if (isBun(bin)) {
    const first = args.findIndex((arg) => !arg.startsWith("-"));
    const leading = first === -1 ? args : args.slice(0, first);
    if (args[first] === "x") return [...command];
    return [bin, ...isolate(leading, options.platform), ...args.slice(leading.length)];
  }
  const env = options.env ?? process.env;
  const script = isAbsolute(bin) || bin.includes("/") || bin.includes("\\") ? bin : onPath(bin, env);
  const words = script ? shebang(script) : undefined;
  if (!script || !words?.length) return [...command];
  // `#!/usr/bin/env [-S] bun …` finds bun on PATH; `#!/path/to/bun …` names it.
  const viaEnv = fileName(words[0]!) === "env";
  const rest = viaEnv ? words.slice(1).filter((word) => word !== "-S") : words;
  const [interpreter, ...own] = rest;
  if (!interpreter || !isBun(interpreter)) return [...command];
  const runtime = viaEnv ? (onPath(interpreter, env) ?? interpreter) : interpreter;
  return [runtime, ...isolate(own, options.platform), script, ...args];
}
