# The AWS provider

Environments on EC2 in your own AWS account. Each environment is one instance with an encrypted gp3 data
volume of its own. The volume outlives pauses, spot interruptions and instance replacement, and is
deleted with the environment. Hangar works in the account through a role it assumes, and that role may
only change resources tagged `hangar-managed=true`.

The code is in [`providers/aws`](../../providers/aws). The design is next.md section 9, "AWS (EC2 + EBS)".

## Setting it up

There are two ways in:

- **A provider you add yourself** (console: Providers, Add, AWS; or `hangar provider add --kind aws`). It
  needs `userProviders.enabled` in broker.yaml.
- **A shared provider in broker.yaml**, run with `hangar provider serve aws` as a CLI or HTTP provider (see
  below).

### 1. The role

When you add a provider, the broker gives you an External ID of your own. The form and the setup steps show
it. It is an HMAC of your user id under a broker key kept for this alone (`provider_kinds_key`, made once,
encrypted in the broker's database and read by every replica), so it is the same every time you look, on
every replica and across restarts, it differs from everyone else's, and nobody chooses it. Rotating the
broker's other secrets does not change it; losing the database does, and then each role's trust must be
updated with the new value. A provider whose External ID is not its owner's is refused. The role
is bound to it in one of two ways, depending on how the broker signs in (next section):

- **Keyless (recommended).** The role trusts the broker's workload identity issuer as an IAM OIDC provider and
  allows `sts:AssumeRoleWithWebIdentity` only for tokens whose `aud` is `sts.amazonaws.com` and whose `sub` is
  `provider:<your External ID>`. Another user's provider gets tokens with their own subject, so it cannot assume
  your role, and an environment's tokens (`env:<owner>/<id>`) never match either.
- **With a key.** The role trusts one principal (the identity the broker signs in with) and requires your
  External ID as the `sts:ExternalId`. That keeps someone else's Hangar provider from using a role made for you
  (the confused deputy problem).

Make the role with either generated artifact. Both come from the same permission list:

- **CloudFormation**: [`deploy/cloudformation/hangar-aws/template.json`](../../deploy/cloudformation/hangar-aws/template.json).
  Set `OidcIssuer` for keyless, or `TrustedPrincipalArn` otherwise. When the operator publishes the template
  to S3 and sets `userProviders.aws.templateUrl`, the setup steps give a Quick-Create link with the issuer and
  your External ID already filled in.
- **Terraform**: the module [`deploy/terraform/hangar-aws`](../../deploy/terraform/hangar-aws):

  ```hcl
  module "hangar_aws" {
    source      = "github.com/heknon/hangar//deploy/terraform/hangar-aws"
    oidc_issuer = "https://hangar.example.com"   # keyless: the issuer the setup steps show
    external_id = "hangar-..."                    # the one the form shows
    # trusted_principal_arn = "arn:aws:iam::111122223333:user/hangar-broker"   # instead of oidc_issuer, with a key
    # create_oidc_provider  = false   # the account already has an OIDC provider for this issuer
    # snapshot_bucket       = "my-hangar-snapshots"
    # create_bucket         = true
    # create_network        = true
  }
  ```

An account holds one IAM OIDC provider per URL. If two Hangar roles in one account trust the same broker, make
the provider once and set `create_oidc_provider = false` (`CreateOidcProvider=false`) for the others; it must
list the audience `sts.amazonaws.com`.

Both make:

- the role;
- keyless, the IAM OIDC provider for the issuer;
- the `hangar-instance` instance profile. Its only policy lets the instance's SSM agent register and take
  commands (`ssm:UpdateInstanceInformation`, `ec2messages:*` and `ssmmessages:*`, listed in
  `permissions.ts`, `INSTANCE_POLICY`). It is not AWS's AmazonSSMManagedInstanceCore, which can also read any
  Parameter Store parameter;
- optionally, the snapshot bucket;
- optionally, EC2 Spot's service-linked role (`create_spot_role`, `CreateSpotRole`), which spot launches need
  once per account (step 7 of the connection test below);
- optionally, a VPC with one public subnet per zone and a security group that lets the broker reach the
  published ports (32768 to 60999).

The role launches only from public images Amazon or Canonical own (`ec2:Owner`), or your own images tagged
`hangar-managed=true`, and only into subnets and security groups tagged `hangar-managed=true` (the ones the
setup's network has) or listed in the setup: `subnet_ids` and `security_group_ids` in Terraform, `SubnetIds`
and `SecurityGroupIds` in CloudFormation. To use your own subnets, list them there or tag them; this includes
the default VPC's subnet and security group when the provider's Subnets and Security groups are empty.

The role's outputs are what the form asks for: `role_arn` and `instance_profile`.

### 2. How the broker signs in

- **Hangar's identity (keyless, recommended).** The broker asks its own workload identity issuer (the one
  environments get tokens from, [architecture](../architecture.md#workload-identity)) for a token for AWS, and
  trades it for the role's credentials with AssumeRoleWithWebIdentity. Why it is the default:
  - no AWS secret exists anywhere, so there is nothing to paste, store, leak or rotate;
  - each token lasts 15 minutes and works only for your role;
  - revoking is deleting the role or the OIDC provider in your account, with nothing to clean up in Hangar.

  It needs the issuer to be reachable from the internet over https: AWS fetches
  `<issuer>/.well-known/openid-configuration` and the keys it names itself, and cannot reach a broker on a
  private network or plain http. The issuer is broker.yaml's `identityIssuer`, or `publicUrl` when that is unset.
  The setup steps and the connection test both say so when the issuer is not a public https URL. Where the
  broker cannot be public, publish only those two documents (they are static between key rotations) at a public
  https URL and set `identityIssuer` to it, or sign in with a key.
- **An access key.** Make an IAM user whose only permission is `sts:AssumeRole` on the role, and paste its
  key. It is stored encrypted, like every provider credential, and is only ever used to assume the role.
- **The broker's own AWS identity.** This is offered where the operator gave the broker one: the variables
  `userProviders.aws.accessKeyIdEnv`, `secretAccessKeyEnv` and `sessionTokenEnv` name, which default to
  `HANGAR_AWS_ACCESS_KEY_ID`, `HANGAR_AWS_SECRET_ACCESS_KEY` and `HANGAR_AWS_SESSION_TOKEN`. Set
  `userProviders.aws.principalArn` too, so the setup steps name the principal to trust.

IAM Identity Center (a device sign-in) is not offered. Its credentials last hours, and a person would have to
sign in again for the broker to keep working. If it is ever built, it would mean a refresh token the broker
keeps and a console prompt when that token lapses.

#### The issuer's key in KMS

By default the issuer signs with RS256 keys the broker keeps (encrypted) in its database and rotates every 30
days. An operator can keep the key in AWS KMS instead, so it never leaves KMS:

```yaml
# broker.yaml
identitySigning:
  kms:
    keyArn: arn:aws:kms:eu-central-1:111122223333:key/0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7
    # previousKeyArns: [arn:aws:kms:eu-central-1:111122223333:key/9a8b7c6d-5e4f-3a2b-1c0d-e9f8a7b6c5d4]   # after a rotation
    # accessKeyIdEnv: HANGAR_KMS_ACCESS_KEY_ID          # the broker's credentials for KMS (defaults shown)
    # secretAccessKeyEnv: HANGAR_KMS_SECRET_ACCESS_KEY
    # sessionTokenEnv: HANGAR_KMS_SESSION_TOKEN
    # endpoint: https://vpce-...kms.eu-central-1.vpce.amazonaws.com   # a VPC endpoint
    # allowPrivate: [10.0.0.0/8]                                       # its private address, for the outbound guard
```

The key must be asymmetric, `ECC_NIST_P256`, usage `SIGN_VERIFY`; the broker needs `kms:Sign` and
`kms:GetPublicKey` on it. Tokens are then ES256, signed by KMS Sign (a message over KMS's 4096-byte limit is
hashed first and signed as a digest). The JWKS is the key's public half from GetPublicKey, and the `kid` is the
SHA-256 of the key ARN, so every replica publishes the same one. KMS does not rotate asymmetric keys, and the
broker does not either: to rotate, make a new key, point `keyArn` at it and move the old ARN to
`previousKeyArns`. The broker then signs only with the new key and publishes both public halves, so tokens the
old key signed keep verifying until they expire. Remove the old ARN (and schedule the key's deletion) after the
longest token lifetime has passed; a previous key KMS no longer answers for drops out of the JWKS, while
the signing key must answer.

The broker's credentials for KMS come from the three variables above when they are set. Otherwise it uses AWS's
default chain, each refreshed before it expires: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`AWS_SESSION_TOKEN`; then a web identity (`AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN`, as EKS IRSA sets
them; the token file is read again on each refresh); then the instance role over IMDSv2. KMS and STS calls go
through the outbound guard like every AWS call, and the metadata service's one address is the only private one
the instance-role lookup may reach.

### 3. The connection test

The test runs these steps in order and stops at the first one that fails:

1. **identity issuer** (keyless): a warning when the issuer is not a public https URL, since AWS could not
   fetch its keys.
2. **signs in**: keyless, the issuer gives a token; with a key, STS GetCallerIdentity with the base
   credentials.
3. **assumes the role**: keyless, AssumeRoleWithWebIdentity with the token; with a key, AssumeRole with your
   External ID. A refusal says what to fix: the OIDC provider and its audience, the subject the trust policy
   must pin, the issuer AWS could not reach, or the broker's clock.
4. **permissions**: iam:SimulatePrincipalPolicy for every action in the list, each against a resource shaped
   like the provider's (a tagged instance, the `/hangar/` parameters, the instance role). A missing required
   action fails the test. A missing optional one (disk snapshots, hibernation, spot prices, billed cost) is a
   warning, and the test says which feature goes without it.
5. **what cannot be scoped**: a note that Describe, Pricing and Cost Explorer calls cannot be limited by tag,
   so the role can read every instance's and volume's description in the region.
6. **network**: the subnets and security groups a launch uses, or with none set the region's default
   subnets and their VPC's default group, are described. Each one not tagged `hangar-managed=true` is asked of
   the policy simulator on its own ARN; when the role may not launch into it (not listed in the setup), the
   test fails, since every launch would. A region without a default VPC fails the same way until Subnets
   and Security groups are set.
7. **spot role**, when the provider's capacity is `spot` or `spot-with-fallback`: iam:GetRole for EC2 Spot's
   service-linked role, `AWSServiceRoleForEC2Spot`. Without it, every spot launch fails, because AWS makes it
   on the first spot request only for a caller that may create service-linked roles, and Hangar's role may
   not. A missing role is a warning with the fix: set `create_spot_role = true` (`CreateSpotRole=true`) in
   the setup, or run once
   `aws iam create-service-linked-role --aws-service-name spot.amazonaws.com`. An account has one; making
   it a second time fails, so leave the setting off when it exists. A spec can ask for spot on an on-demand
   provider; the test does not check then.
8. **snapshot bucket**, when the provider names one: put, get and delete a test object through the role. With
   "Make the bucket" checked, the test creates the bucket first and tags it `hangar-managed=true`. When the
   account already owns a bucket by that name, the test configures it only if it carries that tag (the
   setup's bucket does). Otherwise it changes nothing and fails: configuring replaces the bucket's policy,
   encryption and lifecycle. For an empty bucket you want Hangar to take over, tagging it is the
   confirmation; to use your own bucket as it is, uncheck "Make the bucket".

### The form

| Field | Notes |
| --- | --- |
| Sign in with | Hangar's identity (keyless, the default), an access key, or the broker's own AWS identity |
| Role ARN | The setup's `role_arn` output |
| External ID | Filled in. Leave it as it is |
| Region | Where environments run. One provider is one region, in AWS's commercial partition: China, GovCloud and the isolated regions are refused with the reason. The setup's Quick-Create link opens CloudFormation in this region |
| Capacity | `on-demand`, `spot`, or `spot-with-fallback` (spot, then on demand when there is no spot capacity). This is the default; a spec can ask for its own |
| Snapshot bucket, Make the bucket | Optional. Snapshots of this provider's environments stay in your account |
| Instance profile (advanced) | Default `hangar-instance` |
| Subnets, Security groups (advanced) | Empty means the region's default VPC and its default security group. Ones the setup did not make must be listed in it or tagged `hangar-managed=true` |
| Address (advanced) | `public`, or `private` when the broker reaches the VPC (a VPN or peering) |
| AMI (advanced) | Empty means the current Ubuntu 24.04, read from AWS's public SSM parameter. Your own AMI must be tagged `hangar-managed=true` |

## Permissions

The full list, with each grant's IAM actions and scope, is generated: [aws-permissions.md](aws-permissions.md).
The Terraform module, the CloudFormation template and the connection test's simulation all read the same list in
[`providers/aws/src/permissions.ts`](../../providers/aws/src/permissions.ts). `bun run generate` writes them, and
`bun run check` fails when a generated file differs from the list (`providers/aws/src/setup.test.ts`). The
artifacts are checked structurally there: `terraform validate` and cfn-lint were not available offline.

Every change is scoped to resources tagged `hangar-managed=true`. Creates require the tag in the request
(`aws:RequestTag`), and other changes require it on the resource (`aws:ResourceTag`). The exceptions are the
actions AWS has no resource-level permissions for. Each one is listed with its reason.

## How it works

- **Instance type.** The spec's cpus, memory and arch pick the cheapest of Hangar's sizes that fits, as the
  cost estimate prices it. The sizes are t3, t4g, c6i, c7i, c7g, m7i, m7g and r7i. The probe reports which
  types are offered in each zone, the vCPU quotas (on demand and spot), and which types can hibernate.
- **Boot.** User data installs Podman and Hangar's two helpers, and nothing else. The bundle comes from
  `bundleImage`. Inputs and secrets never go in user data or instance metadata (IMDSv2 is required in any
  case). They go over SSM Run Command, sealed to a key the instance generates at boot (X25519, then
  AES-256-CTR with HMAC-SHA256), so SSM's command history holds neither the arguments nor the answers. The
  instance runs each sealed request once, and only within 15 minutes of sealing, so a replayed command is
  refused. The docker provider then runs on the instance through that channel.
- **The instance role stays out of reach.** The environment runs as the user `hangar` in rootless Podman, whose
  networking (pasta or slirp4netns) makes the container's connections as that user's sockets on the host, so
  the metadata service's hop limit of 1 does not stop them. User data loads an nftables table (`hangar_imds`,
  from a systemd unit at every boot) that rejects that user's packets to 169.254.169.254 and fd00:ec2::254. It
  matches hangar's uid and its whole subordinate uid range from /etc/subuid, since a container that runs as
  another user on the host's network (`--network host --user 1000`) connects as one of those. hangar's user
  manager requires the unit (a `user@.service` drop-in), and `hangar-docker` refuses to run anything while the
  table is not loaded. The SSM agent runs as root and keeps the role. `instance.test.ts` checks this in a real Ubuntu 24.04 container:
  the user and a rootless container started through `hangar-docker` reach the address without the table and
  not with it, root and other addresses still do. Containers on slirp4netns, pasta and the host's
  network, as root or as another user, are blocked too. That container has no IPv6, so the IPv6 rule is loaded
  there but not exercised.
- **Tags.** The instance, its volumes, its network interface and its snapshots are tagged when they are made:
  `hangar-managed`, `hangar-env` (the envId), `hangar-owner` (an HMAC of the owner's id, never a name or an
  email), `hangar-template` (likewise opaque for a user's template) and `hangar-provider` (the provider's
  prefix). The broker's Cost Explorer import splits the bill by these tags.
- **State.** Each environment's definition (owner id, labels, its volume and zone) is a SecureString
  parameter under `/hangar/<prefix>/env/<envId>`, so status survives a broker restart. The instance's
  `env.json` lives on the data volume.
- **Pause levels.**
  - `stop` (the default) stops the instance, and only the volume is billed. A spot instance is terminated
    instead, because a one-time spot instance cannot be stopped; resume launches a new one on the same volume.
  - `suspend` hibernates the instance, so memory comes back on resume. It is for on-demand environments on
    types that support hibernation, and AWS allows at most 60 days.
- **Spot interruption.** When AWS reclaims a spot instance (state reason `Server.SpotInstanceTermination`),
  the environment reports `evicted`. A resume launches a new instance in the volume's zone and attaches the
  same volume.
- **Snapshots and fork.**
  - A disk snapshot is an EBS snapshot of the data volume.
  - A fork makes a new volume from a snapshot, then deletes the temporary snapshot.
  - Light snapshots go to the snapshot bucket when the provider names one, otherwise to the broker's store.
  - The bucket the setup or the test makes has Block Public Access, SSE-S3, a TLS-only bucket policy and a
    lifecycle rule. The rule only aborts stale multipart uploads (1 day) and expires noncurrent versions
    (7 days). It never expires current objects, because named and automatic snapshots share a key space;
    the broker's `snapshots.retention` deletes automatic ones and spares named ones.
- **Deletion never leaks.** Delete terminates the instance and deletes the volume and the parameter. Anything
  a failed or interrupted delete leaves behind is found by a reaper pass. The pass lists the provider's
  resources by `hangar-managed` and `hangar-provider` and removes those whose environment no longer exists.
  Each provider has its own prefix, so two providers in one account never reap each other's resources.
- **A delete is final.** A delete first writes a tombstone, `/hangar/<prefix>/deleted/<envId>/<hash>`, then
  marks the definition deleted. Every write of a create, resume, pause or restore re-reads the definition
  and the tombstone, writes, and reads the tombstone again; when a delete landed in between, it writes the
  definition back as deleted and stops, terminating the instances and deleting the volumes it made. This
  holds across processes (a delete from another broker replica or CLI call). The reaper treats a
  tombstoned definition as deleted and drops tombstones after six hours. Instances and volumes carry
  `hangar-made-for`, a hash of the create request they were made for: one made for an earlier create of
  the same envId (a process that died after launching it) is never taken for the environment's own, and
  the reaper removes it. A fork's temporary snapshot is left alone while the fork works, in any process
  (its heartbeat), and one nothing works on is removed after an hour.
- **Long work in another process.** A definition carries a heartbeat while a verb is working (`busy`: the
  verb and its phase, renewed every minute). Status in another process reads it as provisioning or pausing
  rather than interrupted, the reaper leaves that environment's volumes alone, and pause, resume and
  restore refuse while it is fresh (three minutes). A fork's EBS snapshot is taken inside the create, so
  create answers at once.
- **Retries.** Every ClientToken is a SHA-256 of the envId, the request id and the action, so a retried
  request is idempotent and a new create of a deleted envId never gets the old volume back. SendCommand
  and CreateSnapshot are sent once: a command is not run twice, and a snapshot is tagged with its request
  so a later try finds it and the reaper removes duplicates (keeping the oldest). With no capacity in a
  zone, a create tries the next zone; a create that fails terminates its instance and deletes the volume
  it made.
- **Live pricing.**
  - On-demand EC2 and gp3 prices come from the Price List API (GetProducts, at us-east-1, then ap-south-1).
  - Spot prices come from DescribeSpotPriceHistory.
  - Both are cached for a day, and the bundled sheet is used when a call fails.
  - The questions go out six at a time, and a whole sheet gets 4 seconds; past that, the estimate uses the
    bundled sheet. A failure is remembered for a minute, so estimates in that minute do not wait again.
- **Outbound calls.** In the broker, every AWS call goes through the outbound guard, which pins the dialled
  address and refuses private addresses. VPC endpoints are allowed with `userProviders.aws.allowPrivate` and
  `endpoints`.

## Running it as a shared provider

```yaml
# broker.yaml
providers:
  aws-eu:
    cli: ["hangar", "provider", "serve", "aws", "--region", "eu-central-1",
          "--role-arn", "arn:aws:iam::111122223333:role/hangar", "--external-id", "...",
          "--bundle-image", "ghcr.io/heknon/hangar-bundle:..."]
```

Each flag has a `HANGAR_AWS_*` variable as well: `HANGAR_AWS_REGION`, `HANGAR_AWS_ROLE_ARN`,
`HANGAR_AWS_EXTERNAL_ID`, `HANGAR_AWS_SUBNETS`, `HANGAR_AWS_SECURITY_GROUPS`, `HANGAR_AWS_CAPACITY`,
`HANGAR_AWS_ADDRESS`, `HANGAR_AWS_IMAGE_ID`, `HANGAR_AWS_NAME_PREFIX`, `HANGAR_AWS_BUNDLE_IMAGE`,
`HANGAR_AWS_DISK_GB` and `HANGAR_AWS_TAG_KEY`.

`HANGAR_AWS_TAG_KEY` is required (16 characters or more): it keys the HMAC in the `hangar-owner` and
`hangar-template` tags, and without it they would be an unkeyed hash anyone could match to a user id. Keep
it stable; a new key changes the tags of environments made after it. The name prefix defaults to one
derived from the region, the role and the External ID, so two providers in one account never share it.

Over the CLI transport, create, resume, pause and delete run in a detached worker (the same command with
`HANGAR_AWS_WORKER=1`): the command relays the worker's first answer and exits, and the worker finishes the
work, so the client's ten-minute limit never kills a verb half way. The workers log to
`$XDG_STATE_HOME/hangar/provider-aws.log` (else `~/.local/state/hangar/provider-aws.log`): the directory is
the user's own (0700), and the file is opened without following a link and only if the user owns it.

The base credentials come only from the standard `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`AWS_SESSION_TOKEN` variables, never from a flag, since a flag shows in `ps`. `--serve <port>` serves the
provider over HTTP instead.

## Tests

- `providers/aws/src/fake-aws.ts` is a fake of EC2, STS, IAM's simulator, SSM, S3, Pricing and Service Quotas
  on loopback. It checks SigV4 signatures, the ExternalId, encryption, IMDSv2 and the tag on every create, and
  AssumeRoleWithWebIdentity as AWS does (the fake STS in `@hangar/aws/testing`: the OIDC provider, the audience,
  the issuer's keys fetched from its discovery, expiry, and the trust policy's conditions). Its
  instances run the helpers for real, with a fake container engine or, with `docker: "real"`, this machine's
  Docker.
- `aws.test.ts` runs on the fake:
  - provider-kit conformance;
  - the cross-provider part paired with memory;
  - spot interruption, the fallback to on demand, forks, hibernation and the reaper;
  - "a delete is final": a delete during a create, from another process, and during a pause; a re-create of
    a deleted envId; a restore with a reaper pass in the middle; a fork's snapshot inside the tracked
    create; the missing tag key; capacity in another zone; tombstone expiry and duplicate snapshots.

  With Docker, it also runs conformance and the environment contract from inside real containers, and the
  cross-provider part paired with the docker provider. Those tests skip when no Docker daemon answers.
- `instance.test.ts` runs the instance's user data in a real Ubuntu 24.04 container and checks that the
  `hangar` user and its rootless Podman containers cannot reach the metadata service (with Docker only).
- `apps/broker/src/broker/aws-kind.test.ts` runs the kind through the broker's API, keyless included (with the
  issuer's key in a fake KMS); `identity-kms.test.ts` checks the KMS signer.
- `real-aws.e2e.test.ts` runs against a real account. It is opt-in and never part of `bun run check`. It
  needs `HANGAR_AWS_E2E=1` plus `HANGAR_AWS_E2E_REGION`, `HANGAR_AWS_E2E_ROLE_ARN`,
  `HANGAR_AWS_E2E_EXTERNAL_ID`, `HANGAR_AWS_E2E_BUNDLE_IMAGE` and the standard AWS credential variables.
  `HANGAR_AWS_E2E_INSTANCE_PROFILE`, `HANGAR_AWS_E2E_SUBNETS` and `HANGAR_AWS_E2E_SECURITY_GROUPS` are
  optional. Without the required ones it is skipped and says why. It launches and deletes real instances, which costs money.
