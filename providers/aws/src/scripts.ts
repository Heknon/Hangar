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
import { DOCKER, diskHelper, engineSetup, heredoc, metadataRules } from "@hangar/vm";

export { DOCKER };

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
 * hangar-disk (@hangar/vm's diskHelper) for EBS: a Nitro instance shows the volume as an NVMe device whose serial
 * is the volume id without its dash; a Xen one as the name it was attached as.
 */
export const DISK = diskHelper({
  stateDir: STATE_DIR,
  volume: "^vol-[0-9a-f]{8,17}$",
  device: `    # Nitro: the NVMe serial is the volume id without its dash. Xen: the name it was attached as.
    wanted = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_" + volume.replace("-", "")
    for _ in range(120):
        for path in [wanted, "/dev/xvdf", "/dev/sdf"]:
            if os.path.exists(path) and (path == wanted or not glob.glob("/dev/disk/by-id/nvme-*")):
                return os.path.realpath(path)
        time.sleep(1)
    raise SystemExit("the volume did not appear on the instance")
`,
});

/** AWS's instance metadata service, on IPv4 and on IPv6 (Nitro). */
const METADATA = { ip: ["169.254.169.254"], ip6: ["fd00:ec2::254"] };

/**
 * The instance metadata service hands out the instance role's credentials to whoever asks from the instance; the
 * SSM agent (root) keeps it, environments do not (@hangar/vm's metadataRules).
 */
export const imdsRules = (uids: string): string => metadataRules(uids, METADATA);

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
    ...engineSetup(METADATA),
    helpersScript(),
  ].join("\n");
}
