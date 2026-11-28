import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { extractTar } from "./tar.ts";

export interface OciRef {
  registry: string;
  repository: string;
  reference: string;
}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

interface Descriptor {
  mediaType?: string;
  digest: string;
  annotations?: Record<string, string>;
  platform?: { os?: string; architecture?: string };
}
interface Manifest {
  mediaType?: string;
  manifests?: Descriptor[];
  layers?: Descriptor[];
}

/** Plain HTTP only for loopback registries (local mirrors and tests). */
function baseUrl(registry: string): string {
  const host = registry.replace(/:\d+$/, "");
  const scheme = host === "localhost" || host === "127.0.0.1" || host === "[::1]" ? "http" : "https";
  return `${scheme}://${registry}/v2`;
}

/** Parse `Bearer realm="…",service="…",scope="…"`. */
export function parseChallenge(header: string): Record<string, string> | undefined {
  if (!/^bearer\s/i.test(header)) return undefined;
  const out: Record<string, string> = {};
  for (const match of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) out[match[1]!] = match[2]!;
  return out.realm ? out : undefined;
}

function createClient(ref: OciRef, fetchImpl: typeof fetch) {
  let token: string | undefined;
  const get = async (path: string, accept?: string): Promise<Response> => {
    const url = `${baseUrl(ref.registry)}/${ref.repository}/${path}`;
    const headers = (): Record<string, string> => ({
      ...(accept ? { Accept: accept } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    });
    let response = await fetchImpl(url, { headers: headers() });
    if (response.status === 401 && !token) {
      const challenge = parseChallenge(response.headers.get("www-authenticate") ?? "");
      if (!challenge) throw new HangarError("unauthorized", `registry ${ref.registry} needs credentials Hangar does not have`);
      const tokenUrl = new URL(challenge.realm!);
      if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
      tokenUrl.searchParams.set("scope", challenge.scope ?? `repository:${ref.repository}:pull`);
      const tokenResponse = await fetchImpl(tokenUrl);
      if (!tokenResponse.ok) throw new HangarError("unauthorized", `registry token endpoint returned ${tokenResponse.status}`);
      const body = (await tokenResponse.json()) as { token?: string; access_token?: string };
      token = body.token ?? body.access_token;
      if (!token) throw new HangarError("unauthorized", "registry token endpoint returned no token");
      response = await fetchImpl(url, { headers: headers() });
    }
    if (!response.ok) {
      throw new HangarError("backend_unavailable", `GET ${url} returned ${response.status}`);
    }
    return response;
  };
  return { get };
}

const sha256 = (data: Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

async function verified(response: Response, digest: string): Promise<Buffer> {
  const data = Buffer.from(await response.arrayBuffer());
  if (digest.startsWith("sha256:") && sha256(data) !== digest) {
    throw new HangarError("invalid_spec", `content digest mismatch: expected ${digest}, got ${sha256(data)}`);
  }
  return data;
}

/**
 * Minimal OCI distribution pull: manifest (or index → linux/amd64, else its first entry) → layers →
 * untar into `dest`. Non-tar layers with an image title (ORAS single files) are written by name.
 * Returns the manifest digest.
 */
export async function pullOci(ref: OciRef, dest: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const client = createClient(ref, fetchImpl);
  let response = await client.get(`manifests/${ref.reference}`, MANIFEST_TYPES);
  let raw = ref.reference.startsWith("sha256:") ? await verified(response, ref.reference) : Buffer.from(await response.arrayBuffer());
  let manifest = JSON.parse(raw.toString("utf8")) as Manifest;
  if (manifest.manifests) {
    const pick =
      manifest.manifests.find((entry) => entry.platform?.os === "linux" && entry.platform.architecture === "amd64") ??
      manifest.manifests[0];
    if (!pick) throw new HangarError("invalid_spec", `OCI index for ${ref.repository} is empty`);
    response = await client.get(`manifests/${pick.digest}`, MANIFEST_TYPES);
    raw = await verified(response, pick.digest);
    manifest = JSON.parse(raw.toString("utf8")) as Manifest;
  }
  if (!manifest.layers?.length) throw new HangarError("invalid_spec", `OCI manifest for ${ref.repository} has no layers`);
  for (const layer of manifest.layers) {
    const blob = await verified(await client.get(`blobs/${layer.digest}`), layer.digest);
    const title = layer.annotations?.["org.opencontainers.image.title"];
    if (layer.mediaType?.includes("tar") || !title) {
      extractTar(blob, dest);
    } else {
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, basename(title)), blob, { mode: 0o644 });
    }
  }
  return sha256(raw);
}
