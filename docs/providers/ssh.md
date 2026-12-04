# SSH hosts

The SSH provider runs environments on a pool of your own Linux machines. Each host runs Docker or rootless Podman; the provider connects over SSH, picks a host with room, and runs each environment as a container there. It is the smallest setup that spans several machines.

## Prepare the hosts

On each host:

1. Install Podman (the default) or Docker, for a user the provider logs in as.
2. Install the bundle at the same path on every host, or push a bundle image to a registry they can pull from.
3. Allow the broker to reach the ports the containers publish, on the host's `publishHost` address.

Then collect each host's SSH host key in one `known_hosts` file. The provider connects with `StrictHostKeyChecking=yes` against that file alone, so it never trusts a key on first use.

```sh
ssh-keyscan -t ed25519 build-1.internal build-2.internal > /etc/hangar/ssh_known_hosts
```

## Configure it

Write the provider's settings to a YAML file:

```yaml
# /etc/hangar/ssh-provider.yaml
hosts:
  - { name: b1, address: build-1.internal, user: hangar, publishHost: 10.0.4.11, maxEnvs: 8 }
  - { name: b2, address: build-2.internal, user: hangar, publishHost: 10.0.4.12, bin: docker }
knownHostsFile: /etc/hangar/ssh_known_hosts
bundleImage: registry.internal/hangar-bundle:0.1.0
region: eu-de
```

| Field | What it is |
| --- | --- |
| `hosts[].name` | A short name, 1 to 20 lower case letters or digits. It is part of each environment's `envId`, so keep it while environments exist. |
| `hosts[].address`, `port`, `user` | Where and as whom to connect. `port` defaults to 22. |
| `hosts[].identityFile` | The private key to log in with, if not the default. |
| `hosts[].bin` | `podman` (the default) or `docker`. |
| `hosts[].publishHost` | The address the broker reaches the host's published ports on. |
| `hosts[].maxEnvs` | How many environments the host takes at most. |
| `knownHostsFile` | The host keys of every host. |
| `bundleDir` or `bundleImage` | The bundle: a directory at the same path on every host, or an image. Set exactly one. |
| `caKey` | An SSH user CA private key. With it, the `sshd` runtime gets SSH endpoints signed with short-lived certificates. |
| `region` | Where the hosts are, such as `eu-de`. Environments asking for another region are refused. |
| `networks` | A map from network profile to container network. |

Then add it to `broker.yaml`:

```yaml
# broker.yaml
providers:
  build-hosts:
    cli: ["hangar", "provider", "serve", "ssh", "--config", "/etc/hangar/ssh-provider.yaml"]
```

Flags and environment variables override the file: `--hosts` (`HANGAR_SSH_HOSTS`, as JSON), `--bundle-dir`, `--bundle-image`, `--known-hosts`, `--ca-key`, `--control-dir` and `--name-prefix`.

## Run it over HTTP

```sh
hangar provider serve ssh --config /etc/hangar/ssh-provider.yaml --serve 7401 --token "$PROVIDER_TOKEN"
```

## Limits

- Pausing stops the container and keeps its volume on the host. Disk snapshots and disk forks are not available; light snapshots and forks work, and so does `hangar move` to another provider.
- An environment stays on the host it started on.
