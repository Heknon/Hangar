# Docker

The Docker provider runs each environment as a container on one Docker or rootless Podman host. It keeps no state of its own: everything lives in Docker, as container labels and named volumes. Use it on a laptop, a CI runner or a single server.

`hangar server start --local` sets it up for you. This page is for an operator who adds it to `broker.yaml`.

## Add it to broker.yaml

The provider is part of the `hangar` binary, so the broker runs it as a CLI provider with nothing else installed:

```yaml
# broker.yaml
providers:
  docker:
    cli: ["hangar", "provider", "serve", "docker"]
    env:
      HANGAR_DOCKER_BUNDLE_DIR: /opt/hangar-bundle
      HANGAR_DOCKER_NETWORKS: '{"open": "bridge"}'
```

The bundle is what Hangar mounts read-only at `/opt/hangar` in every environment. Give it as a directory on the Docker host (`HANGAR_DOCKER_BUNDLE_DIR`) or as an image (`HANGAR_DOCKER_BUNDLE_IMAGE`), which the provider copies once into a shared volume. Build both with `bun packages/bundle/src/build.ts`, adding `--image` for the image.

## Options

Each option is a flag of `hangar provider serve docker`, or the environment variable beside it:

| Flag | Environment variable | Default | What it does |
| --- | --- | --- | --- |
| `--bin` | `HANGAR_DOCKER_BIN` | `docker` | The CLI to run: `docker` or `podman`. |
| `--bundle-dir` | `HANGAR_DOCKER_BUNDLE_DIR` | | The bundle directory on the Docker host. |
| `--bundle-image` | `HANGAR_DOCKER_BUNDLE_IMAGE` | | An image with the bundle at `/opt/hangar`. |
| `--publish-host` | `HANGAR_DOCKER_PUBLISH_HOST` | `127.0.0.1` | The interface runtime ports are published on. |
| `--networks` | `HANGAR_DOCKER_NETWORKS` | `{}` | A JSON map from network profile to Docker network. |
| `--pull-policy` | `HANGAR_DOCKER_PULL_POLICY` | `missing` | `missing`, `always` or `never`. |
| `--build-root` | `HANGAR_DOCKER_BUILD_ROOT` | | Where a spec's `build.dockerfile` and `build.context` resolve. |
| `--allow-run-args` | `HANGAR_DOCKER_ALLOW_RUN_ARGS` | | The `runArgs` flags a spec may use. |
| `--name-prefix` | `HANGAR_DOCKER_NAME_PREFIX` | `hangar` | The prefix of containers, volumes and built images. |

## Run it over HTTP

To run the provider on another machine than the broker, serve it over HTTP with a bearer token, and point the broker at it:

```sh
hangar provider serve docker --bundle-image registry.internal/hangar-bundle:0.1.0 --serve 7400 --token "$PROVIDER_TOKEN"
```

## Limits

- A network profile only picks a Docker network. It does not filter egress; put a firewall or proxy on that network for that.
- `hostRequirements.storage` is ignored, because named volumes have no size limit. GPUs are refused.
- `features`, `mounts` and `dockerComposeFile` are refused, and so is `build` unless you set a build root.
- Pausing stops the container and keeps its volume. Disk snapshots and disk forks are not available; light snapshots and forks work.

## Check it

```sh
hangar provider test --image mirror.gcr.io/library/debian:bookworm-slim --runtime echo -- hangar provider serve docker
```
