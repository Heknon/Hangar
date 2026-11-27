import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseOrThrow } from "@hangar/core";

export const Sha256Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, "expected a digest like sha256:<64 hex characters>");
const Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const ArtifactKind = z.enum(["image", "oci-artifact", "npm", "file"]);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

const REPOSITORY = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const SAFE_NAME = /^(?!.*\.\.)[A-Za-z0-9@][\w.@+/-]*$/;
const NPM_REF = /^((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const TAG = /^[\w][\w.-]{0,127}$/;

export interface ImageRef {
  /** `[registry/]repository`, without tag or digest. */
  repository: string;
  tag?: string;
  digest?: string;
}

/** `registry.example/a/b:1.2@sha256:…`; an optional `oci://` prefix is ignored. */
export function parseImageRef(ref: string): ImageRef {
  const bare = ref.replace(/^oci:\/\//, "");
  const at = bare.indexOf("@");
  const nameTag = at === -1 ? bare : bare.slice(0, at);
  const digest = at === -1 ? undefined : bare.slice(at + 1);
  const colon = nameTag.lastIndexOf(":");
  const hasTag = colon > nameTag.lastIndexOf("/");
  return {
    repository: hasTag ? nameTag.slice(0, colon) : nameTag,
    ...(hasTag ? { tag: nameTag.slice(colon + 1) } : {}),
    ...(digest ? { digest } : {}),
  };
}

export const ReleaseArtifact = z
  .strictObject({
    name: z.string().min(1),
    kind: ArtifactKind,
    ref: z.string().min(1),
    digest: Sha256Digest,
  })
  .superRefine((artifact, ctx) => {
    const issue = (path: "name" | "ref", message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (artifact.kind === "image" || artifact.kind === "oci-artifact") {
      if (!REPOSITORY.test(artifact.name)) issue("name", "must be a lower-case repository path such as hangar/bundle");
      const ref = parseImageRef(artifact.ref);
      if (!ref.repository) issue("ref", "is missing a repository");
      if (ref.tag === "latest") issue("ref", "must not use the latest tag; pin a version tag and the digest");
      if (ref.tag !== undefined && !TAG.test(ref.tag)) issue("ref", `has an invalid tag ${ref.tag}`);
      if (ref.digest !== undefined && ref.digest !== artifact.digest) issue("ref", `pins ${ref.digest}, which differs from digest`);
    } else {
      if (!SAFE_NAME.test(artifact.name)) issue("name", "must be a plain name without .. segments");
      if (artifact.kind === "npm") {
        const match = NPM_REF.exec(artifact.ref);
        if (!match) issue("ref", "must be <package>@<exact version>, e.g. left-pad@1.3.0 (no ranges or dist-tags)");
      } else {
        let url: URL | undefined;
        try {
          url = new URL(artifact.ref);
        } catch {
          url = undefined;
        }
        if (!url || !["https:", "http:", "file:"].includes(url.protocol)) issue("ref", "must be an https://, http:// or file:// URL");
      }
    }
  });
export type ReleaseArtifact = z.infer<typeof ReleaseArtifact>;

/** hangar-release.yaml: every artifact a release needs, each pinned by sha256. The unit carried across an air gap. */
export const ReleaseManifest = z
  .strictObject({
    apiVersion: z.literal("hangar/1"),
    kind: z.literal("Release"),
    version: z.string().regex(TAG, "must be a tag-like version such as 0.1.0").refine((v) => v !== "latest", "must not be latest"),
    artifacts: z.array(ReleaseArtifact).min(1),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    manifest.artifacts.forEach((artifact, i) => {
      if (seen.has(artifact.name)) ctx.addIssue({ code: "custom", path: ["artifacts", i, "name"], message: `duplicate artifact name ${artifact.name}` });
      seen.add(artifact.name);
    });
  });
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

export function parseManifest(text: string, source = "hangar-release.yaml"): ReleaseManifest {
  return parseOrThrow(ReleaseManifest, parseYaml(text), source);
}

export function npmRef(ref: string): { name: string; version: string } {
  const match = NPM_REF.exec(ref)!;
  return { name: match[1]!, version: match[2]! };
}

/** The tag an image or OCI artifact is pushed under: the ref's tag, else the release version. */
export const pushTag = (artifact: ReleaseArtifact, version: string): string => parseImageRef(artifact.ref).tag ?? version;

export const Descriptor = z.object({ digest: Sha256Digest, size: z.number().int().nonnegative(), mediaType: z.string() });
export type Descriptor = z.infer<typeof Descriptor>;

export const BundleEntry = z.strictObject({
  name: z.string(),
  kind: ArtifactKind,
  ref: z.string(),
  digest: Sha256Digest,
  /** Path of the artifact's main file inside the bundle: `blobs/sha256/<sha256>`. */
  blob: z.string(),
  sha256: Hex,
  size: z.number().int().nonnegative(),
  /** npm: the tarball's file name. */
  filename: z.string().optional(),
  /** oci-artifact: every other manifest and blob reachable from `digest`. */
  parts: z.array(Descriptor).optional(),
});
export type BundleEntry = z.infer<typeof BundleEntry>;

export const BundleIndex = z.strictObject({
  apiVersion: z.literal("hangar/1"),
  kind: z.literal("BundleIndex"),
  version: z.string(),
  manifestSha256: Hex,
  artifacts: z.array(BundleEntry),
});
export type BundleIndex = z.infer<typeof BundleIndex>;

export const MANIFEST_FILE = "hangar-release.yaml";
export const INDEX_FILE = "index.json";
export const blobPath = (hex: string) => `blobs/sha256/${hex}`;
