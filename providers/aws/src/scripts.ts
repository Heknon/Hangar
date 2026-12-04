/**
 * What runs on the instance. User data only installs the container engine (rootless Podman) and these helpers,
 * and makes the instance's sealing key (next.md section 9, "AWS"): it carries no inputs, secrets, owner or spec.
 * The bundle comes as the docker provider's bundle image, pulled over the engine, and everything an environment
 * needs reaches it later over SSM, sealed (seal.ts).
 *
 * Assumptions (from AWS's and Ubuntu's docs, unverified without an account): the Ubuntu 24.04 server AMI has the
 * SSM agent (as a snap), python3, openssl 3 and cloud-init, and runs user data as root once at first boot; an EBS
 * volume on a Nitro instance shows up as /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id without the dash>.
 */

/** Where the helpers keep their state on the instance. */
export const STATE_DIR = "/var/lib/hangar";
/** The most of a sealed request one SSM command carries; a larger one is staged in parts (an assumption: SSM's
 *  documented limits are on the whole SendCommand request, and this keeps each well under them). */
export const COMMAND_CHUNK = 12_000;
/** The most of an answer one command prints: SSM returns the first 24,000 characters of a command's stdout. */
export const OUTPUT_CHUNK = 20_000;

/**
 * hangar-ssm-exec: opens a sealed request (seal.ts), runs it (only the helpers below, never an arbitrary
 * program), and prints the sealed answer as `HANGAR1 <parts> <first part>`; larger answers are kept in the spool
 * for `--chunk`. Requests too large for one command are staged with `--stage` and run with `--run`.
 */
export const SSM_EXEC = `#!/usr/bin/env python3
import base64, gzip, hashlib, hmac, json, os, re, subprocess, sys, tempfile, time
STATE = os.environ.get("HANGAR_STATE", "${STATE_DIR}")
SPOOL = os.path.join(STATE, "spool")
SEEN = os.path.join(STATE, "seen")
CHUNK = ${OUTPUT_CHUNK}
ALLOWED = ("hangar-docker", "hangar-disk")
ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")

def ossl(args, data=None):
    return subprocess.run(["openssl", *args], input=data, capture_output=True, check=True).stdout

def open_request(blob):
    if blob[:3] != b"HS1" or len(blob) < 3 + 44 + 16 + 32:
        raise ValueError("not a sealed request")
    eph, iv, body, tag = blob[3:47], blob[47:63], blob[63:-32], blob[-32:]
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, "eph.der"), "wb") as f:
            f.write(eph)
        ossl(["pkey", "-pubin", "-inform", "DER", "-in", os.path.join(d, "eph.der"), "-out", os.path.join(d, "eph.pem")])
        shared = ossl(["pkeyutl", "-derive", "-inkey", os.path.join(STATE, "ssm.key"), "-peerkey", os.path.join(d, "eph.pem")])
    keys = hashlib.sha512(shared + eph + b"hangar-ssm-v1").digest()
    if not hmac.compare_digest(hmac.new(keys[32:], iv + body, "sha256").digest(), tag):
        raise ValueError("the request is not sealed to this instance")
    plain = ossl(["enc", "-d", "-aes-256-ctr", "-K", keys[:32].hex(), "-iv", iv.hex()], body)
    return json.loads(gzip.decompress(plain))

def seal_answer(reply_hex, payload):
    reply = bytes.fromhex(reply_hex)
    enc = hashlib.sha256(reply + b"enc").digest()
    mac = hashlib.sha256(reply + b"mac").digest()
    iv = os.urandom(16)
    body = ossl(["enc", "-aes-256-ctr", "-K", enc.hex(), "-iv", iv.hex()], gzip.compress(payload))
    return iv + body + hmac.new(mac, iv + body, "sha256").digest()

def fresh(at):
    # Sealed in the last 15 minutes (5 minutes of clock skew ahead): an older request is not run.
    return isinstance(at, int) and -300 <= time.time() - at / 1000 <= 900

def first_use(rid):
    # Each request id runs once: a replayed request (its SendCommand repeated, or copied) is refused. Ids are
    # remembered for an hour, longer than a request stays fresh.
    os.makedirs(SEEN, mode=0o700, exist_ok=True)
    cutoff = time.time() - 3600
    for n in os.listdir(SEEN):
        try:
            if os.path.getmtime(os.path.join(SEEN, n)) < cutoff:
                os.unlink(os.path.join(SEEN, n))
        except OSError:
            pass
    try:
        os.close(os.open(os.path.join(SEEN, rid), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        return True
    except FileExistsError:
        return False

def emit(rid, data):
    text = base64.b64encode(data).decode()
    parts = [text[i:i + CHUNK] for i in range(0, len(text), CHUNK)] or [""]
    if len(parts) > 1:
        with open(os.path.join(SPOOL, rid + ".out"), "w") as f:
            f.write(text)
    print("HANGAR1 %d %s" % (len(parts), parts[0]))

def main(args):
    os.makedirs(SPOOL, mode=0o700, exist_ok=True)
    if args[:1] == ["--pubkey"]:
        with open(os.path.join(STATE, "ssm.pub")) as f:
            print("HANGAR1 KEY " + base64.b64encode(f.read().encode()).decode())
        return
    if args[:1] == ["--stage"] and len(args) == 4 and ID.match(args[1]) and args[2].isdigit():
        with open(os.path.join(SPOOL, "%s.in.%06d" % (args[1], int(args[2]))), "w") as f:
            f.write(args[3])
        print("HANGAR1 STAGED")
        return
    if args[:1] == ["--chunk"] and len(args) == 3 and ID.match(args[1]) and args[2].isdigit():
        path = os.path.join(SPOOL, args[1] + ".out")
        with open(path) as f:
            text = f.read()
        i = int(args[2])
        print("HANGAR1 PART " + text[i * CHUNK:(i + 1) * CHUNK])
        if (i + 1) * CHUNK >= len(text):
            os.unlink(path)
        return
    if args[:1] == ["--run"] and len(args) == 2 and ID.match(args[1]):
        names = sorted(n for n in os.listdir(SPOOL) if n.startswith(args[1] + ".in."))
        blob = ""
        for n in names:
            with open(os.path.join(SPOOL, n)) as f:
                blob += f.read()
            os.unlink(os.path.join(SPOOL, n))
    elif len(args) == 1:
        blob = args[0]
    else:
        print("HANGAR1 ERR usage")
        return
    try:
        request = open_request(base64.b64decode(blob))
    except Exception as error:
        print("HANGAR1 ERR " + type(error).__name__)
        return
    rid, argv = request["id"], request["argv"]
    if not ID.match(rid) or not argv or argv[0] not in ALLOWED:
        print("HANGAR1 ERR refused")
        return
    if not fresh(request.get("at")):
        print("HANGAR1 ERR stale")
        return
    if not first_use(rid):
        print("HANGAR1 ERR replayed")
        return
    try:
        done = subprocess.run(argv, input=(request.get("stdin") or "").encode(), capture_output=True, timeout=request.get("timeoutSec") or None)
        answer = {"code": done.returncode, "stdout": done.stdout.decode("utf-8", "replace"), "stderr": done.stderr.decode("utf-8", "replace")}
    except subprocess.TimeoutExpired:
        answer = {"code": 124, "stdout": "", "stderr": "timed out on the instance"}
    except OSError as error:
        answer = {"code": 127, "stdout": "", "stderr": type(error).__name__}
    emit(rid, seal_answer(request["reply"], json.dumps(answer).encode()))

main(sys.argv[1:])
`;

/**
 * hangar-disk: the environment's data volume on the instance. `attach <volume> <envId>` finds the EBS device by
 * its volume id, formats it the first time (ext4), mounts it at <state>/envs/<envId> and makes the workspace and
 * home directories the container bind-mounts (the docker provider's volumeRoot), then prints that root.
 * `write-env` and `read-env` keep the environment's definition on the volume itself (no secrets), so a
 * replacement instance (after a spot interruption, or a spot environment's stop) can recreate its container.
 */
export const DISK = `#!/usr/bin/env python3
import glob, json, os, re, subprocess, sys, time
STATE = os.environ.get("HANGAR_STATE", "${STATE_DIR}")
ENVS = os.path.join(STATE, "envs")
ID = re.compile(r"^env-[a-z0-9-]{1,60}$")
VOL = re.compile(r"^vol-[0-9a-f]{8,17}$")

def run(*argv):
    return subprocess.run(argv, capture_output=True, text=True)

def device(volume):
    # Nitro: the NVMe serial is the volume id without its dash. Xen: the name it was attached as.
    wanted = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_" + volume.replace("-", "")
    for _ in range(120):
        for path in [wanted, "/dev/xvdf", "/dev/sdf"]:
            if os.path.exists(path) and (path == wanted or not glob.glob("/dev/disk/by-id/nvme-*")):
                return os.path.realpath(path)
        time.sleep(1)
    raise SystemExit("the volume did not appear on the instance")

def attach(volume, env):
    mount = os.path.join(ENVS, env)
    os.makedirs(mount, exist_ok=True)
    if run("mountpoint", "-q", mount).returncode != 0:
        dev = device(volume)
        if run("blkid", dev).returncode != 0:
            made = run("mkfs.ext4", "-q", "-L", "hangar", dev)
            if made.returncode != 0:
                raise SystemExit("formatting the volume failed")
        mounted = run("mount", "-o", "noatime", dev, mount)
        if mounted.returncode != 0:
            raise SystemExit("mounting the volume failed")
    for sub in ("workspace", "home", ".hangar"):
        path = os.path.join(mount, sub)
        if not os.path.isdir(path):
            os.makedirs(path)
            run("chown", "hangar:hangar", path)

def fake_attach(volume, env):
    # Tests only (the fake AWS): the volume is a directory, linked where a real one is mounted.
    mount = os.path.join(ENVS, env)
    source = os.path.join(os.environ["HANGAR_FAKE_VOLUMES"], volume)
    if not os.path.isdir(source):
        raise SystemExit("the volume did not appear on the instance")
    if os.path.islink(mount) and os.readlink(mount) != source:
        os.unlink(mount)  # a restore gave the environment another volume
    if not os.path.islink(mount):
        os.symlink(source, mount)
    for sub in ("workspace", "home", ".hangar"):
        os.makedirs(os.path.join(mount, sub), exist_ok=True)

def main(args):
    os.makedirs(ENVS, exist_ok=True)
    if len(args) == 3 and args[0] == "attach" and VOL.match(args[1]) and ID.match(args[2]):
        (fake_attach if os.environ.get("HANGAR_FAKE_VOLUMES") else attach)(args[1], args[2])
        print(ENVS)
    elif len(args) == 2 and args[0] == "write-env" and ID.match(args[1]):
        definition = json.loads(sys.stdin.read())
        path = os.path.join(ENVS, args[1], ".hangar", "env.json")
        with open(path + ".tmp", "w") as f:
            json.dump(definition, f)
        os.replace(path + ".tmp", path)
    elif len(args) == 2 and args[0] == "read-env" and ID.match(args[1]):
        with open(os.path.join(ENVS, args[1], ".hangar", "env.json")) as f:
            sys.stdout.write(f.read())
    else:
        raise SystemExit("usage: hangar-disk attach <volume> <envId> | write-env <envId> | read-env <envId>")

main(sys.argv[1:])
`;

/** hangar-docker: rootless Podman as the unprivileged `hangar` user, with the docker CLI's words. */
export const DOCKER = `#!/bin/sh
# Nothing of an environment's runs while the metadata service is open to it (hangar-imds.service).
nft list table inet hangar_imds >/dev/null 2>&1 || { echo "hangar-docker: the metadata-service block (hangar-imds) is not loaded; refusing" >&2; exit 1; }
uid=$(id -u hangar)
cd /home/hangar
exec runuser -u hangar -- env XDG_RUNTIME_DIR=/run/user/$uid HOME=/home/hangar podman "$@"
`;

/**
 * The instance metadata service (169.254.169.254, and fd00:ec2::254 on IPv6) hands out the instance role's
 * credentials to whoever asks from the instance. Rootless Podman's networking (pasta, or slirp4netns) makes an
 * environment's connections as host sockets of the user `hangar`, so the hop limit of 1 does not stop them: this
 * nftables table rejects that user's packets to the metadata addresses, and the SSM agent (root) keeps it. A
 * container user other than root (`--user 1000`), on the host's network (`--network host`), makes them as one of
 * hangar's subordinate uids (/etc/subuid), so `uids` is hangar's uid and its whole subuid range (`1001, 100000-165535`).
 */
export function imdsRules(uids: string): string {
  return [
    "table inet hangar_imds",
    "delete table inet hangar_imds",
    "table inet hangar_imds {",
    "  chain output {",
    "    type filter hook output priority 0; policy accept;",
    `    meta skuid { ${uids} } ip daddr 169.254.169.254 reject`,
    `    meta skuid { ${uids} } ip6 daddr fd00:ec2::254 reject`,
    "  }",
    "}",
    "",
  ].join("\n");
}

/**
 * Loads the rules at every boot, before the network and the user's services, and now. hangar's user manager
 * (user@.service, which lingering starts) requires it (IMDS_REQUIRED), so it does not start without the block,
 * and hangar-docker refuses to run while the table is missing.
 */
const IMDS_UNIT = `[Unit]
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
const IMDS_REQUIRED = `[Unit]
Requires=hangar-imds.service
After=hangar-imds.service
`;

const heredoc = (path: string, body: string, mode: string) => `cat > "${path}" <<'HANGAR_EOF'\n${body}HANGAR_EOF\nchmod ${mode} "${path}"\n`;

/** The part of user data that installs the helpers and makes the sealing key; the fake runs this part too. */
export function helpersScript(): string {
  return [
    `BIN="\${HANGAR_BIN:-/usr/local/bin}"`,
    `STATE="\${HANGAR_STATE:-${STATE_DIR}}"`,
    `install -d -m 0700 "$STATE" "$STATE/spool"`,
    `install -d -m 0755 "$STATE/envs"`,
    heredoc("$BIN/hangar-ssm-exec", SSM_EXEC, "0755"),
    heredoc("$BIN/hangar-disk", DISK, "0755"),
    heredoc("$BIN/hangar-docker", DOCKER, "0755"),
    // The sealing key: made here, never leaves the instance.
    `[ -f "$STATE/ssm.key" ] || { (umask 077; openssl genpkey -algorithm X25519 -out "$STATE/ssm.key"); openssl pkey -in "$STATE/ssm.key" -pubout -out "$STATE/ssm.pub"; }`,
    `touch "$STATE/ready"`,
    "",
  ].join("\n");
}

/**
 * The instance's user data: the container engine, the unprivileged user it runs as (lingering, so its user
 * services run without a login), then the helpers. Nothing about the environment is in it.
 */
export function userData(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -q",
    "apt-get install -y -q podman uidmap passt slirp4netns fuse-overlayfs openssl python3 nftables",
    "id hangar >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin hangar",
    // Before anything runs as hangar: its packets to the metadata service are rejected, now and at every boot.
    "mkdir -p /etc/hangar",
    heredoc("/etc/hangar/imds.nft.in", imdsRules("HANGAR_UIDS"), "0644"),
    // hangar's uid and every subordinate range of its in /etc/subuid (useradd gives it one).
    `uids="$(id -u hangar)$(awk -F: '$1 == "hangar" { printf ", %d-%d", $2, $2 + $3 - 1 }' /etc/subuid)"`,
    `sed "s/HANGAR_UIDS/$uids/" /etc/hangar/imds.nft.in > /etc/hangar/imds.nft`,
    heredoc("/etc/systemd/system/hangar-imds.service", IMDS_UNIT, "0644"),
    "mkdir -p /etc/systemd/system/user@.service.d",
    heredoc("/etc/systemd/system/user@.service.d/hangar-imds.conf", IMDS_REQUIRED, "0644"),
    "systemctl daemon-reload",
    "systemctl enable --now hangar-imds.service",
    "loginctl enable-linger hangar",
    // Wait for the user's runtime directory, which lingering makes.
    'for i in $(seq 1 60); do [ -d "/run/user/$(id -u hangar)" ] && break; sleep 1; done',
    helpersScript(),
  ].join("\n");
}
