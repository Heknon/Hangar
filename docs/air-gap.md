# Air-gapped installs

Hangar runs inside networks with no route to the internet. At runtime it pulls no `latest` tag and checks for no updates. The one request it makes on its own by default, for the European Central Bank's exchange rates, is turned off with one setting, shown below. These docs are served by the broker itself, so they are there too.

Getting Hangar in is a two-step transfer: on a connected machine you fetch and verify every artifact of a release into one file, carry that file across, and inside you verify every artifact again before anything is published.

## The release manifest

A release manifest lists every artifact a release needs, each pinned by SHA-256 digest: images, OCI artifacts, npm packages and plain files. The repository's `examples/release/hangar-release.yaml` is one:

```yaml
apiVersion: hangar/1
kind: Release
version: 0.1.0
artifacts:
  - name: gh_2.105.0_linux_amd64.tar.gz
    kind: file
    ref: https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_amd64.tar.gz
    digest: sha256:79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f
```

Carry a copy of the manifest across separately, by a channel you trust, so the inside can check the bundle against it and not only against the manifest inside the bundle.

## On the connected side

```sh
hangar airgap mirror hangar-release.yaml --out hangar-0.1.0.tar
```

`hangar airgap mirror` fetches each artifact by its digest and checks it: images with `docker pull` and `docker save` (which needs Docker's containerd image store), OCI artifacts from the registry API with every manifest and blob checked, npm packages with `npm pack`, and files by download. It writes one tar with the manifest, an index of digests and the artifacts. Any mismatch stops it.

## Inside the air gap

Check the bundle first without publishing anything:

```sh
hangar airgap import hangar-0.1.0.tar --manifest trusted/hangar-release.yaml --verify-only
```

Then publish to your internal registries:

```sh
hangar airgap import hangar-0.1.0.tar --manifest trusted/hangar-release.yaml --registry registry.internal/hangar --npm-registry https://npm.internal/ --out /srv/hangar-files
```

Images and OCI artifacts go to `--registry`, npm packages to `--npm-registry`, and files to `--out`. Every digest is checked before anything is pushed; one mismatch exits 1 with nothing imported.

## Run Hangar inside

Point the broker and its providers at the internal copies:

- the bundle image or directory, from your registry or `--out`;
- base images on an internal registry, allowed in `policy.yaml` under `images`;
- an Artifactory instance for packages, set once under `artifactory` in `policy.yaml`, so `pip`, `npm`, `apt` and the other package managers in environments use only its approved repositories;
- your corporate CA under `ca` in `policy.yaml`, which environments add to their trust stores.

One setting in `broker.yaml` needs a value of its own without the internet: the exchange rates. By default the broker fetches the European Central Bank's daily reference rates (`source: ecb`) from `www.ecb.europa.eu`, at most once a day. Set fixed rates instead:

```yaml
# broker.yaml
cost:
  exchangeRates:
    source: fixed
    asOf: "2026-11-28"
    perUsd: { EUR: 0.94 }
```

Or set `source: none`, and amounts in other currencies, such as Hetzner's euros, stay unpriced. Left at `ecb` inside an air gap, the broker keeps trying, logs one warning and leaves those amounts unpriced. Cost estimates fall back to the bundled sample prices, which need no network.

## The Kubernetes provider in restricted clusters

The Kubernetes provider needs no CRDs, no operator and no cluster-scoped rights, and runs under OpenShift's restricted SCC and Pod Security `restricted`. See [Kubernetes and OpenShift](providers/kubernetes.md).
