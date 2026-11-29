export const mirrorUsage = `usage: hangar airgap mirror <hangar-release.yaml> --out <bundle.tar> [options]

On the connected side of an air gap: fetch every artifact the release
manifest lists, by digest, check each one, and write one tar with the
manifest, an index of sha256 digests, and the artifacts.

  image          docker pull <ref>@<digest> and docker save (needs the
                 containerd image store)
  oci-artifact   fetched from the registry API, every manifest and blob
                 checked
  npm            npm pack <name>@<version>; its sha256 must be the digest
  file           downloaded (https, http or file URL); its sha256 must be
                 the digest

  --out <file>   the bundle to write
  --plain-http   reach registries over plain HTTP (test registries)
  --json         print the bundle's index as JSON
`;

export const importUsage = `usage: hangar airgap import <bundle.tar> [options]

Inside the air gap: check every artifact in a bundle from hangar airgap mirror
against the digests in its manifest and, only when all of them match,
publish them. Any mismatch exits 1 with nothing imported.

  image          docker load, tag and push to <registry>/<name>:<tag>
  oci-artifact   pushed to <registry>/<name>:<tag> over the registry API
  npm            npm publish to --npm-registry, or copied to --out
  file           copied to --out (default ./hangar-import)

<tag> is the tag in the artifact's ref, else the release version.

  --registry <host[/prefix]>  where images and OCI artifacts go
  --npm-registry <url>        where npm packages go
  --out <dir>                 where files go (default ./hangar-import)
  --manifest <trusted.yaml>   compare with a copy of the manifest carried
                              separately (recommended)
  --verify-only               check, and publish nothing
  --plain-http                reach registries over plain HTTP
  --json                      print what was imported as JSON
`;
