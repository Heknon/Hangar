import { DOCKER, diskHelper, engineSetup, heredoc } from "@hangar/vm";

/**
 * What runs on a server. User data installs the container engine (rootless Podman, @hangar/vm), locks SSH down to
 * Hangar's helpers, and proves the server's host key (keys.ts). It carries no inputs, secrets, owner or spec: one
 * enrollment nonce, worthless once the provider pinned the key. The bundle comes as the docker provider's bundle
 * image, pulled over the engine; everything an environment needs reaches it later over SSH, secrets on stdin.
 *
 * Assumptions (from Hetzner's and Ubuntu's docs, unverified without a project): the ubuntu-24.04 image runs user
 * data once at first boot through cloud-init, as root, after cloud-init made the SSH host keys and wrote the
 * project SSH keys given at create to /root/.ssh/authorized_keys; a Volume shows up as
 * /dev/disk/by-id/scsi-0HC_Volume_<id>; the metadata service (169.254.169.254, IPv4 only) serves user data to
 * anyone on the server; a server in a private Network reaches the Network's gateway at its range's first address,
 * and a Network route sends 0.0.0.0/0 to the NAT server.
 */

export const STATE_DIR = "/var/lib/hangar";
/** Where user data's helpers part starts: the fake cloud runs only what follows. */
export const HELPERS_MARK = "# --- hangar helpers ---";

/** Hetzner's metadata service: IPv4 only. */
export const METADATA = { ip: ["169.254.169.254"] };

/** hangar-disk for Hetzner Volumes. */
export const DISK = diskHelper({
  stateDir: STATE_DIR,
  volume: "^[0-9]{1,12}$",
  device: `    # A Hetzner Volume: its SCSI id carries the volume id.
    wanted = "/dev/disk/by-id/scsi-0HC_Volume_" + volume
    for _ in range(120):
        if os.path.exists(wanted):
            return os.path.realpath(wanted)
        time.sleep(1)
    raise SystemExit("the volume did not appear on the instance")
`,
});

/**
 * hangar-ssh-exec: the forced command of every Hangar key in root's authorized_keys. It runs only Hangar's helpers
 * (never a shell, never another program), with a fixed environment; @BIN@ and @STATE@ are filled in at install.
 */
export const SSH_EXEC = `#!/usr/bin/env python3
import os, shlex, sys
BIN = "@BIN@"
STATE = "@STATE@"
ALLOWED = ("hangar-docker", "hangar-disk", "hangar-enroll")
try:
    argv = shlex.split(os.environ.get("SSH_ORIGINAL_COMMAND", ""))
except ValueError:
    argv = []
if not argv or argv[0] not in ALLOWED:
    sys.stderr.write("hangar: refused\\n")
    sys.exit(126)
env = {"PATH": BIN + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HANGAR_STATE": STATE, "HOME": "/root", "LANG": "C.UTF-8"}
if os.environ.get("HANGAR_FAKE_VOLUMES"):
    env["HANGAR_FAKE_VOLUMES"] = os.environ["HANGAR_FAKE_VOLUMES"]
os.execve(os.path.join(BIN, argv[0]), argv, env)
`;

/** hangar-enroll: the host key's proof, once setup is done (exit 75 before). */
export const ENROLL = `#!/bin/sh
[ -f "@STATE@/ready" ] && [ -f "@STATE@/enroll.proof" ] || exit 75
printf 'HANGAR-ENROLL %s\\n' "$(cat "@STATE@/enroll.proof")"
`;

/** sshd: root logs in only with a key that has a forced command, and nothing but that command runs. */
export const SSHD_CONFIG = `PermitRootLogin forced-commands-only
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowTcpForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
`;

/** Puts @BIN@ and @STATE@ into an installed helper. */
const fill = (path: string) => `sed -i "s|@BIN@|$BIN|g; s|@STATE@|$STATE|g" "${path}"`;

/**
 * The helpers part, which the fake cloud runs too (with HANGAR_BIN, HANGAR_STATE, HANGAR_SSHD and HANGAR_AUTH set
 * to a server directory): the helpers, the forced command on every key, the host key's proof, then `ready`.
 */
export function helpersScript(nonce: string): string {
  return [
    `BIN="\${HANGAR_BIN:-/usr/local/bin}"`,
    `STATE="\${HANGAR_STATE:-${STATE_DIR}}"`,
    `SSHD="\${HANGAR_SSHD:-/etc/ssh}"`,
    `AUTH="\${HANGAR_AUTH:-/root/.ssh/authorized_keys}"`,
    `install -d -m 0700 "$STATE"`,
    `install -d -m 0755 "$STATE/envs"`,
    heredoc("$BIN/hangar-ssh-exec", SSH_EXEC, "0755"),
    fill("$BIN/hangar-ssh-exec"),
    heredoc("$BIN/hangar-enroll", ENROLL, "0755"),
    fill("$BIN/hangar-enroll"),
    heredoc("$BIN/hangar-disk", DISK, "0755"),
    `[ -f "$BIN/hangar-docker" ] || { ${heredoc("$BIN/hangar-docker", DOCKER, "0755").trimEnd()}\n}`,
    // Every key Hetzner put in (the environment's) runs only the forced command.
    `grep -E '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-[a-z0-9-]+) ' "$AUTH" | sed "s|^|restrict,command=\\"$BIN/hangar-ssh-exec\\" |" > "$AUTH.hangar" || true`,
    `chmod 0600 "$AUTH.hangar" && mv "$AUTH.hangar" "$AUTH"`,
    // The host key's proof, then the nonce is gone: from this script's copies, and from the environment.
    `HANGAR_NONCE='${nonce}' python3 -c 'import hashlib, hmac, os, sys; blob = open(sys.argv[1]).read().split()[1]; print(hmac.new(os.environ["HANGAR_NONCE"].encode(), blob.encode(), hashlib.sha256).hexdigest())' "$SSHD/ssh_host_ed25519_key.pub" > "$STATE/enroll.proof"`,
    `chmod 0600 "$STATE/enroll.proof"`,
    `for f in /var/lib/cloud/instance/user-data.txt /var/lib/cloud/instance/user-data.txt.i /var/lib/cloud/instance/scripts/*; do [ -f "$f" ] && sed -i 's/${nonce}/used/g' "$f" || true; done`,
    `touch "$STATE/ready"`,
    "",
  ].join("\n");
}

/** The route a server in the private Network takes to the internet's IPv4: the Network's gateway, then the NAT server. */
const routeUnit = (gateway: string) => `[Unit]
Description=Hangar: IPv4 to the internet through the provider's NAT server
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'for i in $(seq 1 120); do ip route replace default via ${gateway} && exit 0; sleep 1; done; exit 1'

[Install]
WantedBy=multi-user.target
`;

export interface NetworkGuard {
  /** The private Network's range. */
  range: string;
  /** Hangar's addresses (allowFrom): they reach SSH and the published ports from the Network too. */
  allowFrom: readonly string[];
  /** Environments dial each other's published ports directly over the Network (directNetwork). */
  direct: boolean;
}

/**
 * Hetzner Firewalls do not apply to a private Network's traffic, so a server there would take SSH and its published
 * ports from every other server of the Network. This input filter takes from the Network only the gateway and
 * Hangar's addresses and, with direct networking, other environments' connections to published ports (never SSH).
 * Traffic from outside the Network is the Hetzner Firewall's to filter.
 */
export function networkRules(guard: NetworkGuard & { gateway: string }): string {
  const ours = guard.allowFrom.filter((cidr) => !cidr.includes(":"));
  return [
    "table inet hangar_net",
    "delete table inet hangar_net",
    "table inet hangar_net {",
    "  chain input {",
    "    type filter hook input priority -5; policy accept;",
    `    ip saddr != ${guard.range} accept`,
    "    ct state established,related accept",
    `    ip saddr ${guard.gateway} accept`,
    ...(ours.length ? [`    ip saddr { ${ours.join(", ")} } accept`] : []),
    ...(guard.direct ? ["    tcp dport 32768-60999 accept"] : []),
    "    drop",
    "  }",
    "}",
    "",
  ].join("\n");
}

const netUnit = `[Unit]
Description=Hangar: only the gateway and Hangar reach this server over the private Network
DefaultDependencies=no
Before=network-pre.target ssh.service
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/hangar/net.nft

[Install]
WantedBy=multi-user.target
`;

export interface UserDataOptions {
  nonce: string;
  /** Address modes ipv6 and private: IPv4 egress through the private Network's gateway (its range's first address). */
  gateway?: string;
  /** Address modes ipv6 and private: who may reach the server over the Network (networkRules). */
  network?: NetworkGuard;
}

/**
 * A server's user data: IPv4 egress first where it goes through the NAT server (the packages need it), SSH locked
 * down, the container engine and its metadata block, then the helpers. Nothing about the environment is in it.
 */
export function userData(options: UserDataOptions): string {
  return [
    "#!/bin/sh",
    "set -eu",
    ...(options.network && options.gateway
      ? [
          "mkdir -p /etc/hangar",
          heredoc("/etc/hangar/net.nft", networkRules({ ...options.network, gateway: options.gateway }), "0644"),
          heredoc("/etc/systemd/system/hangar-net.service", netUnit, "0644"),
          "systemctl daemon-reload",
          "systemctl enable --now hangar-net.service",
        ]
      : []),
    ...(options.gateway
      ? [heredoc("/etc/systemd/system/hangar-route.service", routeUnit(options.gateway), "0644"), "systemctl daemon-reload", "systemctl enable --now hangar-route.service"]
      : []),
    "mkdir -p /etc/ssh/sshd_config.d",
    heredoc("/etc/ssh/sshd_config.d/00-hangar.conf", SSHD_CONFIG, "0644"),
    "systemctl reload ssh || systemctl reload sshd || true",
    ...engineSetup(METADATA),
    HELPERS_MARK,
    helpersScript(options.nonce),
  ].join("\n");
}

/**
 * The NAT server's user data: forwarding on, the private Network's packets to anywhere else masqueraded, and no
 * logins at all. It runs nothing of an environment's and holds no secret.
 */
export function natUserData(range: string): string {
  const rules = [
    "table ip hangar_nat",
    "delete table ip hangar_nat",
    "table ip hangar_nat {",
    "  chain postrouting {",
    "    type nat hook postrouting priority 100; policy accept;",
    `    ip saddr ${range} ip daddr != ${range} masquerade`,
    "  }",
    "}",
    "",
  ].join("\n");
  const unit = `[Unit]
Description=Hangar: NAT for the provider's private Network
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/hangar/nat.nft

[Install]
WantedBy=multi-user.target
`;
  return [
    "#!/bin/sh",
    "set -eu",
    "mkdir -p /etc/ssh/sshd_config.d /etc/hangar",
    heredoc("/etc/ssh/sshd_config.d/00-hangar.conf", "PermitRootLogin no\nPasswordAuthentication no\n", "0644"),
    "systemctl reload ssh || systemctl reload sshd || true",
    heredoc("/etc/sysctl.d/99-hangar-nat.conf", "net.ipv4.ip_forward=1\n", "0644"),
    "sysctl -p /etc/sysctl.d/99-hangar-nat.conf",
    heredoc("/etc/hangar/nat.nft", rules, "0644"),
    heredoc("/etc/systemd/system/hangar-nat.service", unit, "0644"),
    "systemctl daemon-reload",
    "systemctl enable --now hangar-nat.service",
    "",
  ].join("\n");
}
