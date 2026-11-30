# @hangar/provider-docker

Runs Hangar environments as local Docker or rootless Podman containers, for laptop testing and CI.
All state lives in Docker (container labels, named volumes and `/run/hangar/bootstrap.json`), so the
provider process is stateless. Every docker invocation goes through an injectable `Runner`. The ssh
provider reuses this backend with a runner that runs `ssh host docker ...`.

```sh
HANGAR_DOCKER_BUNDLE_DIR=/opt/hangar-bundle hangar provider serve docker status < request.json
hangar provider serve docker --bundle-image ghcr.io/acme/hangar-bundle:1 --serve 7400 --token "$TOKEN"
```

| Flag | Env | Default | |
| --- | --- | --- | --- |
| `--bin` | `HANGAR_DOCKER_BIN` | `docker` | or `podman` |
| `--bundle-dir` | `HANGAR_DOCKER_BUNDLE_DIR` | | directory on the docker host, bind-mounted read-only at `/opt/hangar` |
| `--bundle-image` | `HANGAR_DOCKER_BUNDLE_IMAGE` | | image with the bundle at `/opt/hangar` (needs `sh` and `cp`), copied once into a shared volume |
| `--publish-host` | `HANGAR_DOCKER_PUBLISH_HOST` | `127.0.0.1` | interface runtime ports are published on; also the host in `connect` URLs |
| `--networks` | `HANGAR_DOCKER_NETWORKS` | `{}` | JSON map: network profile → docker network (`none`, or a name created on demand). `host` is refused: it publishes no ports, and every environment runs the control runtime, which needs one |
| `--pull-policy` | `HANGAR_DOCKER_PULL_POLICY` | `missing` | `missing`, `always` or `never` |
| `--build-root` | `HANGAR_DOCKER_BUILD_ROOT` | | directory on the docker host that `build.dockerfile`/`build.context` resolve against |
| `--allow-run-args` | `HANGAR_DOCKER_ALLOW_RUN_ARGS` | | comma list or JSON array of `runArgs` flags a spec may use (`--flag=value` form only) |
| `--name-prefix` | `HANGAR_DOCKER_NAME_PREFIX` | `hangar` | prefix for containers, volumes and built images |
| `--token` | `HANGAR_DOCKER_TOKEN` | | bearer token for `--serve` |

Limits:

- **Network profiles are not egress allowlists.** A profile only selects a docker network. Real
  egress filtering needs a firewall or proxy on that network, and this provider does not set one up.
- `hostRequirements.storage` is ignored, because named volumes have no size limit. `gpu: true` is refused.
- `features`, `mounts`, `dockerComposeFile` and unknown devcontainer fields are refused. So is
  `build` unless a build root is configured, because the provider has no checkout of the repo.
- Only `ws` runtimes get `connect` endpoints. `sshd`'s port is published, but no ssh endpoint is returned.
