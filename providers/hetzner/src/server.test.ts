import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sshArgv } from "@hangar/provider-ssh";
import { enrollNonce, envSshKey } from "./keys.ts";
import { HELPERS_MARK, networkRules, userData } from "./scripts.ts";
import { sshRunners } from "./ssh-runner.ts";

/**
 * A server's user data in a real Ubuntu 24.04 container (Hetzner's ubuntu-24.04 image), with a real sshd: the SSH
 * lock-down, the metadata-service block and the helpers part run as on a server, then the provider enrolls the
 * host key with the real `ssh` client and its proof, runs a helper through the forced command, and is refused
 * anything else. Needs Docker, a privileged container (nftables) and the Ubuntu archive (apt); the container is
 * named w7-hz-server-<pid> and removed after.
 */
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 && spawnSync("ssh", ["-V"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping the hetzner server test: no docker daemon or no ssh client");

const UBUNTU = "mirror.gcr.io/library/ubuntu:24.04";
const KEY = "server-test-key-0123456789";
const PREFIX = "w7hz";
const SERVER = `${PREFIX}-0123456789abcdef-1`;
const ENV = "env-hzserver1";

const between = (text: string, start: string, end: string) => {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`user data no longer has ${start} … ${end} where this test looks`);
  return text.slice(a, b);
};

const RUN = `#!/bin/sh
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -q >/dev/null
apt-get install -y -q openssh-server python3 nftables iproute2 >/dev/null 2>&1
id hangar >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin hangar
ssh-keygen -A >/dev/null
mkdir -p /run/sshd /root/.ssh /var/lib/cloud/instance
# What cloud-init does before user data: the project keys given at create, and its own copy of the user data.
cp /work/env.pub /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
cp /work/user-data /var/lib/cloud/instance/user-data.txt
sh -eu /work/sshd.sh
sh -eu /work/block.sh
nft -f /etc/hangar/imds.nft
sh -eu /work/helpers.sh
ip addr add 169.254.169.254/32 dev lo
python3 -m http.server --bind 169.254.169.254 80 >/dev/null 2>&1 &
sleep 1
probe() { cd / && "$@" python3 -c "import urllib.request
try:
    urllib.request.urlopen('http://169.254.169.254/', timeout=3); print('reached')
except Exception as e:
    print('blocked')"; }
echo "root metadata: $(probe env)"
echo "hangar metadata: $(probe runuser -u hangar --)"
echo "nonce left: $(grep -c "$(cat /work/nonce)" /var/lib/cloud/instance/user-data.txt || true)"
/usr/sbin/sshd -T | grep -E '^(permitrootlogin|passwordauthentication|allowtcpforwarding|x11forwarding) ' | sed 's/^/sshd /'
/usr/sbin/sshd -e -p 2222
# The private Network filter (networkRules), with 10.88.0.6 as Hangar and 10.88.0.5 as another environment.
ip addr add 10.88.0.5/32 dev lo && ip addr add 10.88.0.6/32 dev lo
nft -f /work/net.nft
(cd / && python3 -m http.server --bind 0.0.0.0 40000 >/dev/null 2>&1 &)
sleep 1
reach() { python3 -c "import socket, sys
s = socket.socket(); s.settimeout(3); s.bind((sys.argv[1], 0))
try:
    s.connect((sys.argv[2], int(sys.argv[3]))); print('reached')
except Exception:
    print('blocked')" "$@"; }
echo "env to ssh: $(reach 10.88.0.5 10.88.0.6 2222)"
echo "hangar to ssh: $(reach 10.88.0.6 10.88.0.5 2222)"
echo "env to published: $(reach 10.88.0.5 10.88.0.6 40000)"
echo READY
sleep infinity
`;

describe.skipIf(!dockerOk)("a server's user data with a real sshd (a real Ubuntu 24.04 container)", () => {
  const name = `w7-hz-server-${process.pid}`;
  let dir = "";
  let port = 0;
  let out = "";
  const key = envSshKey(KEY, PREFIX, ENV, "req-1");
  const nonce = enrollNonce(KEY, PREFIX, SERVER);
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "w7-hz-server-"));
    chmodSync(dir, 0o755);
    if (spawnSync("docker", ["image", "inspect", UBUNTU], { stdio: "ignore" }).status !== 0) spawnSync("docker", ["pull", "-q", UBUNTU], { stdio: "ignore" });
    const text = userData({ nonce });
    writeFileSync(join(dir, "user-data"), text, { mode: 0o644 });
    writeFileSync(join(dir, "sshd.sh"), between(text, "mkdir -p /etc/ssh/sshd_config.d", "systemctl reload ssh"), { mode: 0o644 });
    writeFileSync(join(dir, "block.sh"), between(text, "mkdir -p /etc/hangar", "systemctl daemon-reload"), { mode: 0o644 });
    writeFileSync(join(dir, "helpers.sh"), text.slice(text.indexOf(HELPERS_MARK)), { mode: 0o644 });
    writeFileSync(join(dir, "env.pub"), `${key.publicKey}\n`, { mode: 0o644 });
    writeFileSync(join(dir, "nonce"), nonce, { mode: 0o644 });
    writeFileSync(join(dir, "net.nft"), networkRules({ range: "10.88.0.0/16", gateway: "10.88.0.1", allowFrom: ["10.88.0.6/32", "2001:db8::/64"], direct: true }), { mode: 0o644 });
    writeFileSync(join(dir, "run.sh"), RUN, { mode: 0o644 });
    writeFileSync(join(dir, "id"), key.privateKey, { mode: 0o600 });
    const started = spawnSync("docker", ["run", "-d", "--name", name, "--privileged", "-p", "127.0.0.1::2222", "-v", `${dir}:/work:ro`, UBUNTU, "sh", "/work/run.sh"], { encoding: "utf8" });
    expect(started.status).toBe(0);
    const deadline = Date.now() + 540_000;
    while (Date.now() < deadline) {
      out = spawnSync("docker", ["logs", name], { encoding: "utf8" }).stdout;
      if (out.includes("READY")) break;
      if (spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], { encoding: "utf8" }).stdout.trim() !== "true") break;
      await Bun.sleep(1000);
    }
    port = Number(/:(\d+)\s*$/.exec(spawnSync("docker", ["port", name, "2222"], { encoding: "utf8" }).stdout.split("\n")[0] ?? "")?.[1]);
  }, 600_000);
  afterAll(() => {
    spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const line = (label: string) => out.split("\n").find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2);

  it("locks sshd down, blocks the metadata service for the environment's user, and scrubs the nonce", () => {
    expect(out).toContain("READY");
    expect(line("root metadata")).toBe("reached");
    expect(line("hangar metadata")).toBe("blocked");
    expect(line("nonce left")).toBe("0");
    expect(out).toContain("sshd permitrootlogin forced-commands-only");
    expect(out).toContain("sshd passwordauthentication no");
    expect(out).toContain("sshd allowtcpforwarding no");
  });

  it("takes only Hangar's addresses and the gateway from the private Network, and other environments only on published ports", () => {
    expect(line("env to ssh")).toBe("blocked");
    expect(line("hangar to ssh")).toBe("reached");
    expect(line("env to published")).toBe("reached");
  });

  it("enrolls the host key only with the server's proof, then pins it and runs only Hangar's helpers", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "w7-hz-ssh-"));
    try {
      const runners = sshRunners({ stateDir, sshBin: "ssh", timeoutMs: 30_000 });
      const target = { name: SERVER, address: "127.0.0.1", port, identityFile: join(dir, "id") };
      // A wrong nonce: the proof does not check out, and the key is not trusted.
      await expect(runners.enroll(target, enrollNonce(KEY, PREFIX, "another-server"))).rejects.toThrow(/could not prove its host key/);
      const hostKey = await runners.enroll(target, nonce);
      const served = spawnSync("docker", ["exec", name, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"], { encoding: "utf8" }).stdout.trim().split(" ").slice(0, 2).join(" ");
      expect(hostKey).toBe(served);
      // The pinned key: a helper runs (read-env of an environment it does not have fails in the helper, not in ssh).
      const read = await runners.runner({ ...target, hostKey })(["hangar-disk", "read-env", ENV]);
      expect(read.code).not.toBe(255);
      expect(read.code).not.toBe(0);
      const usage = await runners.runner({ ...target, hostKey })(["hangar-disk", "nothing"]);
      expect(usage.stderr).toContain("usage: hangar-disk");
      // Another host key pinned: refused before anything runs.
      await expect(runners.runner({ ...target, name: `${SERVER}-x`, hostKey: `ssh-ed25519 ${"A".repeat(68)}` })(["hangar-disk", "nothing"])).rejects.toThrow(/host-key/);
      // Anything but a helper is refused by the forced command, whatever is asked.
      const known = join(stateDir, `${SERVER}.known`);
      const raw = (remote: string[], identity = join(dir, "id")) => spawnSync("ssh", sshArgv({ name: SERVER, address: "127.0.0.1", port, user: "root", identityFile: identity, bin: "x", publishHost: "x" } as never, { knownHostsFile: known, connectTimeoutSec: 10, controlDir: stateDir, controlPersistSec: 0, sshBin: "ssh" } as never, remote), { encoding: "utf8" });
      const shell = raw(["sh", "-c", "id"]);
      expect({ code: shell.status, stderr: shell.stderr.trim() }).toEqual({ code: 126, stderr: "hangar: refused" });
      // A key that is not the environment's is refused by sshd.
      const other = envSshKey(KEY, PREFIX, ENV, "req-2");
      writeFileSync(join(stateDir, "other"), other.privateKey, { mode: 0o600 });
      const denied = raw(["hangar-enroll"], join(stateDir, "other"));
      expect(denied.status).toBe(255);
      expect(denied.stderr).toMatch(/Permission denied/);
    } finally {
      for (const sub of readdirSync(join(stateDir, "c"))) spawnSync("ssh", ["-O", "exit", "-o", `ControlPath=${join(stateDir, "c", sub, "%C")}`, "-p", String(port), "root@127.0.0.1"], { stdio: "ignore" });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 120_000);
});
