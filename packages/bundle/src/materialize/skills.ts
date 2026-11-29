import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { HangarError } from "@hangar/protocol";
import { pullOci, type OciRef } from "./oci.ts";

export type SkillSource =
  | ({ kind: "oci" } & OciRef)
  | { kind: "git"; url: string; ref: string; path: string }
  | { kind: "file"; path: string };

const invalid = (source: string, why: string) => new HangarError("invalid_spec", `skill source ${source}: ${why}`, { path: "customizations.hangar.skills" });

/** `oci://registry/repo:tag|@sha256:…`, `git+https://host/repo.git#<ref>/<path>`, `file://<path>` (relative to the bundle root). */
export function parseSkillSource(source: string, bundleHome = "/opt/hangar"): SkillSource {
  if (source.startsWith("oci://")) {
    const rest = source.slice("oci://".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) throw invalid(source, "expected oci://registry/repository:tag");
    const registry = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    const at = path.indexOf("@");
    if (at !== -1) {
      const reference = path.slice(at + 1);
      if (!/^sha256:[0-9a-f]{64}$/.test(reference)) throw invalid(source, "digest must be sha256:<64 hex>");
      return { kind: "oci", registry, repository: path.slice(0, at), reference };
    }
    const colon = path.lastIndexOf(":");
    if (colon <= 0 || path.slice(colon).includes("/")) throw invalid(source, "must name a tag or digest");
    return { kind: "oci", registry, repository: path.slice(0, colon), reference: path.slice(colon + 1) };
  }
  if (source.startsWith("git+")) {
    const [url, fragment] = source.slice("git+".length).split("#", 2);
    if (!url?.startsWith("https://")) throw invalid(source, "git sources must use https");
    const [ref, ...path] = (fragment ?? "").split("/");
    if (!ref) throw invalid(source, "expected #<ref>/<path>");
    const subpath = path.join("/");
    if (subpath.split("/").includes("..")) throw invalid(source, "path may not contain ..");
    return { kind: "git", url, ref, path: subpath };
  }
  if (source.startsWith("file://")) {
    const path = source.slice("file://".length);
    if (!path) throw invalid(source, "empty path");
    return { kind: "file", path: isAbsolute(path) ? path : resolve(bundleHome, path) };
  }
  throw invalid(source, "must be oci://, git+https:// or file://");
}

export function defaultSkillName(source: SkillSource): string {
  if (source.kind === "oci") return basename(source.repository);
  if (source.kind === "git") return basename(source.path || source.url.replace(/\.git$/, ""));
  return basename(source.path);
}

export interface FetchContext {
  tmp: string;
  runGit: (argv: string[], cwd: string) => Promise<number>;
  fetch?: typeof fetch;
}

/** Fetch a source into a local directory and return it. File sources are read in place. */
export async function fetchSkillSource(source: SkillSource, dest: string, context: FetchContext): Promise<string> {
  if (source.kind === "file") {
    if (!existsSync(source.path)) throw new HangarError("not_found", `skill path ${source.path} does not exist`);
    return source.path;
  }
  mkdirSync(dest, { recursive: true });
  if (source.kind === "oci") {
    await pullOci(source, dest, context.fetch);
    return dest;
  }
  const steps = [
    ["git", "init", "-q", dest],
    ["git", "-C", dest, "-c", "credential.helper=", "fetch", "-q", "--depth", "1", source.url, source.ref],
    ["git", "-C", dest, "checkout", "-q", "--detach", "FETCH_HEAD"],
  ];
  for (const argv of steps) {
    const code = await context.runGit(argv, context.tmp);
    const verb = argv.find((arg) => arg === "init" || arg === "fetch" || arg === "checkout");
    if (code === 127) throw new HangarError("invalid_spec", `git is not installed in the image; it is needed for skill ${source.url}`);
    if (code !== 0) throw new HangarError("backend_unavailable", `git ${verb} of ${source.url}#${source.ref} exited with ${code}`);
  }
  const root = join(dest, source.path);
  if (!existsSync(root)) throw new HangarError("not_found", `${source.path} does not exist in ${source.url}@${source.ref}`);
  return root;
}

export interface FoundSkill {
  name: string;
  dir: string;
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A skill root has SKILL.md; otherwise every child directory must be a skill (one directory per skill). */
export function discoverSkills(root: string, defaultName: string, source: string): FoundSkill[] {
  if (!statSync(root).isDirectory()) throw invalid(source, `${root} is not a directory`);
  const found = existsSync(join(root, "SKILL.md"))
    ? [{ name: defaultName, dir: root }]
    : readdirSync(root, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .filter((entry) => entry.isDirectory() && entry.name !== ".git")
        .map((entry) => ({ name: entry.name, dir: join(root, entry.name) }));
  if (!found.length) throw invalid(source, "has no SKILL.md");
  for (const skill of found) {
    if (!existsSync(join(skill.dir, "SKILL.md"))) throw invalid(source, `${skill.name} has no SKILL.md at its root`);
    if (!SKILL_NAME.test(skill.name)) throw invalid(source, `skill name ${skill.name} is not a valid directory name`);
  }
  return found;
}

/** Files under `dir`, sorted, skipping .git and anything that is not a regular file or directory. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  walk(dir);
  return out;
}

/** sha256 over each file's relative path, executable bit and content hash: stable across hosts and copies. */
export function treeDigest(dir: string): string {
  const hash = createHash("sha256");
  for (const file of listFiles(dir)) {
    const executable = lstatSync(file).mode & 0o111 ? "x" : "-";
    const content = createHash("sha256").update(readFileSync(file)).digest("hex");
    hash.update(`${relative(dir, file)}\0${executable}\0${content}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}
