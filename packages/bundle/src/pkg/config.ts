import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ArtifactoryEcosystems, EnvironmentArtifactory, type Ecosystem } from "@hangar/protocol";
import type { Owner } from "../materialize/fsutil.ts";

/**
 * Everything hangar package writes lives on tmpfs, never on the persistent disk. The directory and what root
 * acts on (config, CA, the root copy of the credential) are root's, so remoteUser cannot steer
 * `sudo hangar package setup apt`; the tool configs in `user/` are remoteUser's, so `npm config set` works.
 */
export function pkgPaths(dir = process.env.HANGAR_PKG_DIR ?? "/run/hangar/pkg") {
  const user = join(dir, "user");
  return {
    dir,
    config: join(dir, "config.json"),
    systemCredentials: join(dir, "credentials.json"),
    distro: join(dir, "distro.json"),
    ca: join(dir, "ca.pem"),
    caBundle: join(dir, "ca-bundle.pem"),
    user,
    credentials: join(user, "credentials.json"),
    npmrc: join(user, "npmrc"),
    pipConf: join(user, "pip.conf"),
    uvToml: join(user, "uv.toml"),
    netrc: join(user, "netrc"),
    docker: join(user, "docker"),
    dockerConfig: join(user, "docker", "config.json"),
    goEnv: join(user, "go.env"),
    maven: join(user, "maven", "settings.xml"),
  };
}
export type PkgPaths = ReturnType<typeof pkgPaths>;

export const OsPackages = z.object({
  state: z.enum(["allowed", "denied", "unavailable"]),
  /** How the agent should install OS packages here, or why it can't. */
  reason: z.string(),
  /** The command prefix that works: `sudo ` or `` (remoteUser is root). */
  sudo: z.string().default("sudo "),
});
export type OsPackages = z.infer<typeof OsPackages>;

/** /run/hangar/pkg/config.json: written by bootstrap from the resolved spec, read by every hangar package command. */
export const PkgConfig = z.object({
  url: z.string(),
  ecosystems: ArtifactoryEcosystems,
  /** The CA bundle tools should use, when the operator gave one. */
  ca: z.boolean().default(false),
  osPackages: OsPackages,
  /** remoteUser: owns the files in the pkg dir; its home holds the configs to merge with. */
  user: z.object({ name: z.string(), uid: z.number(), gid: z.number(), home: z.string() }),
});
export type PkgConfig = z.infer<typeof PkgConfig>;
export type PkgCredentials = z.infer<typeof EnvironmentArtifactory>;

export const configured = (config: PkgConfig, ecosystem: Ecosystem): boolean => config.ecosystems[ecosystem] !== undefined;

export function readJson<T>(path: string, schema: z.ZodType<T>): T | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  return parsed.success ? parsed.data : undefined;
}

export function loadConfig(paths: PkgPaths): PkgConfig | undefined {
  return readJson(paths.config, PkgConfig);
}

/** As root, only root's own copy counts: remoteUser can rewrite theirs. */
export function loadCredentials(paths: PkgPaths, isRoot = process.getuid?.() === 0): PkgCredentials | undefined {
  const credentials = isRoot && existsSync(paths.systemCredentials) ? readJson(paths.systemCredentials, EnvironmentArtifactory) : readJson(paths.credentials, EnvironmentArtifactory);
  return credentials && usable(credentials) ? credentials : undefined;
}

/** Tokens and usernames go into netrc, apt and yum files line by line: whitespace would let them add lines. */
export const usable = (credentials: PkgCredentials) => !/\s/.test(credentials.token) && !/\s/.test(credentials.username ?? "");

/** Atomic write; chowned to `owner` (and a new directory made private to it) when running as root. */
export function writePrivate(path: string, content: string, owner: Owner | undefined, mode = 0o600): void {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: owner ? 0o700 : 0o755 });
    if (owner && process.getuid?.() === 0) chownSync(dir, owner.uid, owner.gid);
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  if (owner && process.getuid?.() === 0) chownSync(tmp, owner.uid, owner.gid);
  renameSync(tmp, path);
}

export const readText = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/** Env every runtime, hook and login shell gets, so tools find the configs hangar package writes. */
export function pkgEnv(paths: PkgPaths, config: { artifactory: boolean; ca: boolean; ecosystems?: Partial<Record<Ecosystem, unknown>> }): Record<string, string> {
  const env: Record<string, string> = {};
  if (config.artifactory) {
    Object.assign(env, {
      HANGAR_PKG_DIR: paths.dir,
      NPM_CONFIG_USERCONFIG: paths.npmrc,
      PIP_CONFIG_FILE: paths.pipConf,
      UV_CONFIG_FILE: paths.uvToml,
      NETRC: paths.netrc,
      DOCKER_CONFIG: paths.docker,
      REGISTRY_AUTH_FILE: paths.dockerConfig,
    });
    if (config.ecosystems?.go) env.GOENV = paths.goEnv;
    if (config.ecosystems?.maven) env.MAVEN_ARGS = `--global-settings ${paths.maven}`;
  }
  if (config.ca) {
    Object.assign(env, {
      NODE_EXTRA_CA_CERTS: paths.ca,
      SSL_CERT_FILE: paths.caBundle,
      REQUESTS_CA_BUNDLE: paths.caBundle,
      CURL_CA_BUNDLE: paths.caBundle,
      GIT_SSL_CAINFO: paths.caBundle,
      PIP_CERT: paths.caBundle,
      UV_NATIVE_TLS: "1",
    });
  }
  return env;
}
