import { z } from "zod";

/** Package ecosystems Hangar configures tools for. apt is Debian/Ubuntu, rpm is yum/dnf (RHEL, Rocky, Fedora). */
export const ECOSYSTEMS = ["pypi", "npm", "docker", "apt", "rpm", "maven", "go"] as const;
export const Ecosystem = z.enum(ECOSYSTEMS);
export type Ecosystem = z.infer<typeof Ecosystem>;
/** Ecosystems whose default is chosen per distribution release (`debian-12`, `rhel-9`). */
export const OS_ECOSYSTEMS: readonly Ecosystem[] = ["apt", "rpm"];

/** Artifactory's `packageType` for each ecosystem. */
export const PACKAGE_TYPE: Record<Ecosystem, string> = { pypi: "pypi", npm: "npm", docker: "docker", apt: "debian", rpm: "rpm", maven: "maven", go: "go" };

export const RepoKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "an Artifactory repository key");
/** `debian-12`, `ubuntu-24.04`, `rhel-9`, `rocky-9`: `<os-release ID>-<VERSION_ID or its major>`. */
const Release = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "a release like debian-12 or rhel-9");
const ByRelease = z.record(Release, RepoKey);
const Single = z.strictObject({ default: RepoKey });

/** The operator's repositories per ecosystem. Tool configs point only at each default. */
export const ArtifactoryEcosystems = z.strictObject({
  pypi: Single.optional(),
  npm: Single.optional(),
  docker: z.strictObject({ default: RepoKey, /** Registry host for `docker pull`; defaults to the Artifactory host. */ registry: z.string().optional() }).optional(),
  apt: z
    .strictObject({ default: ByRelease.default({}), components: z.array(z.string().min(1)).optional(), /** ASCII-armored key (or a path in policy.yaml). */ signingKey: z.string().optional() })
    .optional(),
  rpm: z.strictObject({ default: ByRelease.default({}), gpgKey: z.string().optional() }).optional(),
  maven: Single.optional(),
  go: Single.optional(),
});
export type ArtifactoryEcosystems = z.infer<typeof ArtifactoryEcosystems>;

/** policy.yaml `artifactory`. */
export const ArtifactoryPolicy = z.strictObject({
  /** The Artifactory base URL, usually ending in `/artifactory`. */
  url: z.url(),
  /** PEM (or a path in policy.yaml) for Artifactory's TLS; added to the environment's trust like policy `ca`. */
  ca: z.string().optional(),
  /** Repositories templates may choose as an ecosystem's default. */
  allowRepos: z.array(z.string()).default(["**"]),
  ecosystems: ArtifactoryEcosystems.default({}),
});
export type ArtifactoryPolicy = z.infer<typeof ArtifactoryPolicy>;

/** `customizations.hangar.packages`: a template's own default repository per ecosystem, within policy's allowRepos. */
export const PackageOverrides = z.strictObject({
  pypi: Single.optional(),
  npm: Single.optional(),
  docker: Single.optional(),
  apt: z.strictObject({ default: ByRelease }).optional(),
  rpm: z.strictObject({ default: ByRelease }).optional(),
  maven: Single.optional(),
  go: Single.optional(),
});
export type PackageOverrides = z.infer<typeof PackageOverrides>;

/**
 * `customizations.hangar.operator`: what policy gives the environment, stamped in at resolution.
 * Whatever a layer sets here is replaced; bootstrap reads it.
 */
export const OperatorEnvironment = z.strictObject({
  artifactory: z.strictObject({ url: z.string(), ecosystems: ArtifactoryEcosystems }).optional(),
  osPackages: z.enum(["allow", "deny"]).optional(),
  /** PEM certificates the environment trusts in addition to the image's. */
  ca: z.string().optional(),
});
export type OperatorEnvironment = z.infer<typeof OperatorEnvironment>;
