import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { ComponentName, type ComponentStatus, type HangarCustomizations } from "@hangar/protocol";
import { COMPONENT_COMMANDS } from "@hangar/core";
import type { Identity } from "./proc.ts";
import { satisfies } from "./runtimes/semver.ts";

/** One entry of the bundle's components.json: a directory under components/ an image may already provide. */
export const BundleComponent = z.object({
  name: ComponentName,
  version: z.string(),
  digest: z.string(),
  size: z.number(),
  /** The main executable, relative to the component's directory. */
  entry: z.string(),
  /** The directory that goes on PATH when the bundle's copy is used; none for t3 (a runtime, not a tool). */
  bin: z.string().optional(),
  provides: z.array(z.string()),
  /** The image's copy counts when `command` is on PATH at a version in `range` (`*`, `>=X` or `=X`). */
  detect: z.object({ command: z.string(), range: z.string() }),
});
export type BundleComponent = z.infer<typeof BundleComponent>;

/** components.txt, which components.sh reads where there is no JSON parser: `<name> <range>` per line. */
export const componentsText = (components: readonly BundleComponent[]) => components.map((c) => `${c.name} ${c.detect.range}\n`).join("");

export function loadComponents(home: string): BundleComponent[] {
  const path = join(home, "components.json");
  if (!existsSync(path)) return [];
  return z.object({ components: z.array(BundleComponent) }).parse(JSON.parse(readFileSync(path, "utf8"))).components;
}

export interface Found {
  version?: string;
  path: string;
}

/** components.sh's `detect` output: `<name> <version|-> <path|->` per line. */
export function parseDetected(text: string): Map<string, Found> {
  const found = new Map<string, Found>();
  for (const line of text.split("\n")) {
    const match = /^(\S+) (\S+) (.+)$/.exec(line.trim());
    if (!match || match[3] === "-") continue;
    found.set(match[1]!, { ...(match[2] === "-" ? {} : { version: match[2]! }), path: match[3]! });
  }
  return found;
}

/** What the image provides, as `user` would see it in a login shell. */
export async function detectImage(home: string, names: readonly ComponentName[], options: Identity & { env: Record<string, string> }): Promise<Map<string, Found>> {
  const specs = names.map((name) => `${name}=${COMPONENT_COMMANDS[name]}`);
  const { stdout } = await promisify(execFile)("/bin/sh", [join(home, "lib", "components.sh"), "detect", "-", ...specs], {
    env: options.env,
    timeout: 120_000,
    ...(options.uid === undefined ? {} : { uid: options.uid }),
    ...(options.gid === undefined ? {} : { gid: options.gid }),
  });
  return parseDetected(stdout);
}

export interface Choice extends ComponentStatus {
  /** The bundle directory to put on PATH, ahead of the image's dirs when forced. */
  bin?: { dir: string; first: boolean };
}

/**
 * The image's copy when it is compatible (or forced with `tools: { x: "image" }`), else the bundle's
 * when it carries one. `ranges` overrides a component's range, e.g. t3 at the runtime request's version.
 */
export function selectComponents(options: {
  home: string;
  needed: readonly ComponentName[];
  bundle: readonly BundleComponent[];
  image: Map<string, Found>;
  tools?: HangarCustomizations["tools"];
  ranges?: Partial<Record<ComponentName, string>>;
}): Choice[] {
  return options.needed.map((name): Choice => {
    const carried = options.bundle.find((c) => c.name === name);
    const dir = carried && join(options.home, "components", name);
    const bundled = carried && dir && existsSync(join(dir, carried.entry)) ? { carried, dir } : undefined;
    const found = options.image.get(name);
    const force = options.tools?.[name];
    const range = options.ranges?.[name] ?? carried?.detect.range ?? "*";
    const fromImage = (note?: string): Choice => ({ name, source: "image", ...(found!.version ? { version: found!.version } : {}), path: found!.path, ...(note ? { note } : {}) });
    const fromBundle = (note?: string): Choice => ({
      name,
      source: "bundle",
      version: bundled!.carried.version,
      path: join(bundled!.dir, bundled!.carried.entry),
      ...(bundled!.carried.bin ? { bin: { dir: join(bundled!.dir, bundled!.carried.bin), first: force === "bundle" } } : {}),
      ...(note ? { note } : {}),
    });
    const compatible = !!found && (range === "*" || (!!found.version && satisfies(found.version, range)));
    if (force === "bundle" && bundled) return fromBundle("forced by customizations.hangar.tools");
    if (found && (compatible || force === "image")) return fromImage(compatible ? undefined : `forced by customizations.hangar.tools; ${range} is expected`);
    if (bundled) {
      const shadow = found && bundled.carried.bin ? `the image's ${found.version ?? "unknown version"} at ${found.path} is earlier on PATH (${range} is expected)` : undefined;
      return fromBundle(shadow);
    }
    if (found) return fromImage(`${range} is expected and the bundle carries none`);
    return { name, source: "missing", note: force === "image" ? "forced to the image, which has none" : `neither the image nor the bundle has ${COMPONENT_COMMANDS[name]}` };
  });
}

/** Bundle bins the environment uses: forced ones go before the image's PATH, the rest after it. */
export function componentDirs(choices: readonly Choice[], extra: readonly string[] = []) {
  const bins = choices.flatMap((choice) => (choice.bin ? [choice.bin] : []));
  return { head: bins.filter((bin) => bin.first).map((bin) => bin.dir), tail: [...bins.filter((bin) => !bin.first).map((bin) => bin.dir), ...extra] };
}

/** The image's PATH (without any bundle dirs an earlier start put there) between the bundle's head and tail. */
export function componentPath(path: string | undefined, home: string, dirs: { head: readonly string[]; tail: readonly string[] }): string {
  const parts = (path ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin").split(":").filter((part) => part && part !== home && !part.startsWith(`${home}/`));
  return [...dirs.head, ...parts, ...dirs.tail].join(":");
}

/** What bootstrap.json records: the choice without its PATH bookkeeping. */
export const componentStatus = ({ bin: _, ...status }: Choice): ComponentStatus => status;
