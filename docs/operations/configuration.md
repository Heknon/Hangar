# Configuration

A team instance reads its settings from one YAML file, `broker.yaml`, and its rules from `policy.yaml`. This page walks through the sections of `broker.yaml` you set first. The repository's `examples/local` has a complete broker config, policy and templates to start from.

```sh
hangar server start --config /etc/hangar/broker.yaml
```

Paths in the file are relative to the file. The broker refuses a file with an unknown key, so a typo fails at startup instead of being ignored.

## Addresses

```yaml
# broker.yaml
instanceName: acme
publicUrl: https://hangar.acme.internal
gatewayUrl: wss://gw.acme.internal
gatewayHostSuffix: gw.acme.internal
listen: { host: 0.0.0.0, port: 8080 }
```

- `publicUrl` is where people and the CLI reach the broker, the console and these docs.
- `gatewayUrl` is where they reach environments. Put it on another host name than `publicUrl`: cookies ignore ports, so an app on the same host name could be sent the console's session cookie.
- `gatewayHostSuffix` routes `<envId>--<runtime>.<suffix>` to environments. T3 Code needs it, because it serves from the root of its origin. Point a wildcard DNS record and certificate at the gateway for it.
- `environmentBrokerUrl` is where environments reach the broker, when that differs from `publicUrl`.
- `trustedProxyHops` says how many reverse proxies in front of the broker to trust for the client's address.

## State and secrets

```yaml
# broker.yaml
dataDir: /var/lib/hangar
database:
  url: postgres://hangar@db.acme.internal:5432/hangar
```

Postgres holds all of the broker's state. Secrets at rest (credentials, cluster logins, provider tokens and the gateway's signing key) are encrypted with AES-256-GCM under the encryption key. Generate one and set it in the broker's environment, never in a file next to the config:

```sh
openssl rand -base64 32
```

| Variable | Overrides |
| --- | --- |
| `HANGAR_ENCRYPTION_KEY` | `encryptionKey` |
| `HANGAR_DATABASE_URL` | `database.url` |
| `HANGAR_AUTH_PROVIDERS` | `auth.providers`, as a JSON list |
| `HANGAR_MODE` | `mode`: `self-hosted` (the default) or `cloud` |
| `HANGAR_LOG_LEVEL` | The log level, `info` by default |

Without an encryption key the broker generates one into `dataDir`, which works for a single broker only. Every replica must share the same key; one with a different key fails at startup. [Backups](backups.md) explains why you keep a copy.

## Sign-in

```yaml
# broker.yaml
auth:
  admins: [ada]
  providers:
    - kind: oidc
      id: company
      label: Company SSO
      issuer: https://login.acme.example
      clientId: hangar
      clientSecretEnv: HANGAR_OIDC_SECRET
      cliClientId: hangar-cli
    - kind: ldap
      id: directory
      url: ldaps://ldap.acme.internal
      bindDN: cn=hangar,ou=services,dc=acme,dc=internal
      bindPasswordEnv: HANGAR_LDAP_PASSWORD
      userSearchBase: ou=people,dc=acme,dc=internal
      adminGroup: cn=hangar-admins,ou=groups,dc=acme,dc=internal
    - kind: password
```

You can combine OIDC, LDAP and Hangar's own password accounts; the sign-in page offers them in this order. `cliClientId` names a public client for `hangar login`'s device flow. `auth.tokens` adds static bearer tokens, for a bootstrap admin or CI, at least 16 characters each. `auth.admins` names operator admins; a person from an identity provider is named `provider:subject`.

## Providers

```yaml
# broker.yaml
providers:
  cluster:
    cli: ["hangar", "provider", "serve", "kubernetes", "--config", "kubernetes.yaml"]
defaultProvider: cluster
userProviders:
  enabled: true
```

Each entry under `providers` is a provider the broker runs as a CLI (`cli`) or reaches over HTTP. The [provider guides](../providers/index.md) give each one's settings. `userProviders.enabled` lets people add their own clusters, AWS accounts and Hetzner projects.

## Templates, policy and images

```yaml
# broker.yaml
templates: ./templates
defaultTemplate: default
policy: ./policy.yaml
images:
  - { ref: registry.acme.internal/dev/python:3.12, label: Python 3.12, defaultUser: dev }
bundleManifest: /opt/hangar-bundle/manifest.json
```

`templates` is a directory of `<name>.json` devcontainer files. `policy` is the file that grants what specs ask for: images, egress, MCP servers, skills, secrets, sizes, snapshots and zones, all denied by default. `images` lists what the console offers when someone creates an environment. `bundleManifest` tells the broker which runtimes the bundle carries.

## The gateway

```yaml
# broker.yaml
gatewaySecret: "a-long-random-string-shared-with-the-gateway"
gateway:
  listen: { host: 0.0.0.0, port: 8081 }
```

With a `gateway` section, `hangar server start` runs the gateway in the same process. To run it apart, leave the section out, start the broker with `--no-gateway`, and run `hangar gateway start --config gateway.yaml` elsewhere with the same `gatewaySecret`.

## Snapshots

```yaml
# broker.yaml
snapshots:
  store: { kind: s3, endpoint: https://minio.acme.internal:9000, bucket: hangar }
```

Without `snapshots`, they go to `<dataDir>/snapshots`. Policy turns snapshots on and sets their interval and retention.

## Forges

```yaml
# broker.yaml
forges:
  - host: gitlab.acme.internal
    kind: gitlab
    oauth: { clientId: "…", clientSecretEnv: HANGAR_GITLAB_OAUTH_SECRET }
  - { host: github.com, kind: github }
```

People connect their GitLab and GitHub accounts once, and environments clone as them with fresh tokens on tmpfs. OAuth apps redirect to `<publicUrl>/v1/oauth/callback`; without `oauth`, people paste a personal access token.

## Cost, audit and telemetry

- `cost.exchangeRates` picks where currency rates come from: [Pricing and currencies](../pricing.md).
- `audit.sinks` says where the audit trail goes; by default `<dataDir>/audit.jsonl`.
- `telemetry` sets the metrics listener and the pseudonym key: [Telemetry and privacy](telemetry.md).
