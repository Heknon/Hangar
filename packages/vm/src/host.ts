/**
 * What a cloud provider's server runs before any environment: rootless Podman as the unprivileged user `hangar`
 * (lingering, so its user services run without a login), and an nftables table that keeps that user, and every
 * container it runs, away from the cloud's metadata service. Shared by the providers that run environments on
 * servers they make (AWS, Hetzner); each adds its own helpers after this part.
 */

/** A shell heredoc that writes `body` to `path` with `mode`. `body` must end in a newline. */
export const heredoc = (path: string, body: string, mode: string) => `cat > "${path}" <<'HANGAR_EOF'\n${body}HANGAR_EOF\nchmod ${mode} "${path}"\n`;

/** hangar-docker: rootless Podman as the unprivileged `hangar` user, with the docker CLI's words. */
export const DOCKER = `#!/bin/sh
# Nothing of an environment's runs while the metadata service is open to it (hangar-imds.service).
nft list table inet hangar_imds >/dev/null 2>&1 || { echo "hangar-docker: the metadata-service block (hangar-imds) is not loaded; refusing" >&2; exit 1; }
uid=$(id -u hangar)
cd /home/hangar
exec runuser -u hangar -- env XDG_RUNTIME_DIR=/run/user/$uid HOME=/home/hangar podman "$@"
`;

/** The metadata service's addresses on one cloud: AWS's has an IPv6 one too, Hetzner's only 169.254.169.254. */
export interface MetadataAddresses {
  ip: readonly string[];
  ip6?: readonly string[];
}

/**
 * A cloud's metadata service hands out what the server knows to whoever asks from it (AWS: the instance role's
 * credentials; Hetzner: the server's user data). Rootless Podman's networking (pasta, or slirp4netns) makes an
 * environment's connections as host sockets of the user `hangar`, so a hop limit does not stop them: this
 * nftables table rejects that user's packets to the metadata addresses, and root keeps them. A container user
 * other than root (`--user 1000`), on the host's network (`--network host`), makes them as one of hangar's
 * subordinate uids (/etc/subuid), so `uids` is hangar's uid and its whole subuid range (`1001, 100000-165535`).
 */
export function metadataRules(uids: string, addresses: MetadataAddresses): string {
  return [
    "table inet hangar_imds",
    "delete table inet hangar_imds",
    "table inet hangar_imds {",
    "  chain output {",
    "    type filter hook output priority 0; policy accept;",
    ...addresses.ip.map((address) => `    meta skuid { ${uids} } ip daddr ${address} reject`),
    ...(addresses.ip6 ?? []).map((address) => `    meta skuid { ${uids} } ip6 daddr ${address} reject`),
    "  }",
    "}",
    "",
  ].join("\n");
}

/**
 * Loads the rules at every boot, before the network and the user's services, and now. hangar's user manager
 * (user@.service, which lingering starts) requires it (METADATA_REQUIRED), so it does not start without the
 * block, and hangar-docker refuses to run while the table is missing.
 */
export const METADATA_UNIT = `[Unit]
Description=Hangar: environments may not reach the instance metadata service
DefaultDependencies=no
Before=network-pre.target user@.service
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/hangar/imds.nft

[Install]
WantedBy=sysinit.target
`;

/** user@.service's drop-in: every user manager (hangar's runs the environments) needs the block, and starts after it. */
export const METADATA_REQUIRED = `[Unit]
Requires=hangar-imds.service
After=hangar-imds.service
`;

/**
 * The lines of a server's first-boot script (run as root, `set -eu`) that install the engine, make the user, load
 * the metadata block and wait for the user's runtime directory. `packages` are installed too.
 */
export function engineSetup(addresses: MetadataAddresses, packages: readonly string[] = []): string[] {
  return [
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -q",
    `apt-get install -y -q podman uidmap passt slirp4netns fuse-overlayfs ${["openssl", "python3", "nftables", ...packages].join(" ")}`,
    "id hangar >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin hangar",
    // Before anything runs as hangar: its packets to the metadata service are rejected, now and at every boot.
    "mkdir -p /etc/hangar",
    heredoc("/etc/hangar/imds.nft.in", metadataRules("HANGAR_UIDS", addresses), "0644"),
    // hangar's uid and every subordinate range of its in /etc/subuid (useradd gives it one).
    `uids="$(id -u hangar)$(awk -F: '$1 == "hangar" { printf ", %d-%d", $2, $2 + $3 - 1 }' /etc/subuid)"`,
    `sed "s/HANGAR_UIDS/$uids/" /etc/hangar/imds.nft.in > /etc/hangar/imds.nft`,
    heredoc("/etc/systemd/system/hangar-imds.service", METADATA_UNIT, "0644"),
    "mkdir -p /etc/systemd/system/user@.service.d",
    heredoc("/etc/systemd/system/user@.service.d/hangar-imds.conf", METADATA_REQUIRED, "0644"),
    "systemctl daemon-reload",
    "systemctl enable --now hangar-imds.service",
    "loginctl enable-linger hangar",
    // Wait for the user's runtime directory, which lingering makes.
    'for i in $(seq 1 60); do [ -d "/run/user/$(id -u hangar)" ] && break; sleep 1; done',
  ];
}
