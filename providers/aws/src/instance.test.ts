import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DOCKER, userData } from "./scripts.ts";

/**
 * The instance's block on the metadata service, in a real Ubuntu 24.04 (the instances' AMI) container: the user
 * data's own lines write the nftables rules, and the environment's side is the user `hangar` and a rootless
 * Podman container started through hangar-docker (runuser), as on an instance. The metadata service is a
 * listener on 169.254.169.254 (and fd00:ec2::254 where the kernel has IPv6). Needs Docker, a privileged container
 * and the Ubuntu archive (apt); the container is named w7-aws-imds-<pid> and removed after.
 */
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping the instance's metadata-service block test: `docker info` failed (no docker daemon)");

/**
 * A container's request the rules stopped: refused on the host's network, or, through slirp4netns and pasta (which
 * accept the connection inside the container and then get the rejection on the host), wget's timeout. Anything else
 * (a podman error, DNS) is not the block at work.
 */
const BLOCKED = /^blocked \(wget: (download timed out|can't connect to remote host \(.+\): Connection refused)\)$/;

const UBUNTU = "mirror.gcr.io/library/ubuntu:24.04";
const ALPINE = "mirror.gcr.io/library/alpine:3.20";

/** The part of user data that sets up the block: from making /etc/hangar to enabling the unit (no systemd here). */
const blockLines = () => {
  const text = userData();
  const start = text.indexOf("mkdir -p /etc/hangar");
  const end = text.indexOf("systemctl daemon-reload");
  if (start < 0 || end < 0) throw new Error("user data no longer sets up the metadata-service block where this test looks");
  return text.slice(start, end);
};

const RUN = `#!/bin/sh
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -q >/dev/null
apt-get install -y -q nftables python3 iproute2 podman uidmap passt slirp4netns fuse-overlayfs >/dev/null 2>&1
id hangar >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin hangar
uid=$(id -u hangar)
sh /work/block.sh
ip addr add 169.254.169.254/32 dev lo
ip addr add 169.254.10.10/32 dev lo
if ip -6 addr add fd00:ec2::254/128 dev lo 2>/dev/null; then V6=1; else V6=; echo "v6: not in this kernel"; fi
serve() { python3 -c 'import http.server, socket, sys
class S(http.server.HTTPServer): address_family = socket.AF_INET6 if ":" in sys.argv[1] else socket.AF_INET
S((sys.argv[1], 80), http.server.SimpleHTTPRequestHandler).serve_forever()' "$1" >/dev/null 2>&1 & }
serve 169.254.169.254
serve 169.254.10.10
[ -z "$V6" ] || serve fd00:ec2::254
sleep 1
probe() { cd / && "$@" python3 -c "import sys, urllib.request
try:
    urllib.request.urlopen(sys.argv[1], timeout=3); print('reached')
except Exception as e:
    print('blocked', type(e).__name__)" "$URL"; }
URL=http://169.254.169.254/; echo "before the rules, hangar v4: $(probe runuser -u hangar --)"
nft -f /etc/hangar/imds.nft
nft -f /etc/hangar/imds.nft
echo "loaded twice: $(nft list table inet hangar_imds | grep -c reject) reject rules"
URL=http://169.254.169.254/; echo "root v4: $(probe env)"; echo "hangar v4: $(probe runuser -u hangar --)"
[ -z "$V6" ] || { URL='http://[fd00:ec2::254]/'; echo "root v6: $(probe env)"; echo "hangar v6: $(probe runuser -u hangar --)"; }
URL=http://169.254.10.10/; echo "hangar elsewhere: $(probe runuser -u hangar --)"
# As on an instance: the devices rootless Podman uses are open to users (a privileged container makes them 0600).
chmod 666 /dev/fuse /dev/net/tun
mount --make-rshared /
mkdir -p /run/user/$uid && chown hangar:hangar /run/user/$uid && chmod 700 /run/user/$uid
cp /work/hangar-docker /usr/local/bin/hangar-docker && chmod 755 /usr/local/bin/hangar-docker
hangar-docker load -q -i /work/alpine.tar >/dev/null
# One verdict per check: "reached", or "blocked (<wget's reason>)". wget's own message is caught inside the container:
# podman forwards a container's stdout and stderr on separate streams, so a message left on stderr can arrive after
# the verdict, and under load it did ("container v4: wget: download timed out"). Through slirp4netns or pasta a
# rejected connection is accepted inside the container and then hangs, so "blocked" there is wget's own -T timeout.
WGET='out=$(wget -q -T 5 -O /dev/null "$0" 2>&1) && echo reached || echo "blocked ($out)"'
verdict() { out=$("$@" 2>&1); v=$(printf '%s\\n' "$out" | grep -E '^(reached|blocked)' | tail -1); if [ -n "$v" ]; then echo "$v"; else echo "error: $(printf '%s\\n' "$out" | tail -1)"; fi; }
fetch() { verdict hangar-docker run --rm ${ALPINE} sh -c "$WGET" "$1"; }
echo "container v4: $(fetch http://169.254.169.254/)"
[ -z "$V6" ] || echo "container v6: $(fetch 'http://[fd00:ec2::254]/')"
echo "container elsewhere: $(fetch http://169.254.10.10/)"
# The ways out a rootless container has: another user inside (a subordinate uid), the host's network, either networking.
fetchx() { opts="$1"; shift; verdict hangar-docker run --rm $opts ${ALPINE} sh -c "$WGET" "$1"; }
echo "as user 1000: $(fetchx '--user 1000' http://169.254.169.254/)"
echo "slirp4netns: $(fetchx '--network slirp4netns' http://169.254.169.254/)"
echo "pasta: $(fetchx '--network pasta' http://169.254.169.254/)"
echo "host network: $(fetchx '--network host' http://169.254.169.254/)"
echo "host network as user 1000: $(fetchx '--network host --user 1000' http://169.254.169.254/)"
echo "host network as user 1000, elsewhere: $(fetchx '--network host --user 1000' http://169.254.10.10/)"
echo "subuid range: $(grep -o 'skuid { [^}]* }' /etc/hangar/imds.nft | head -1)"
nft delete table inet hangar_imds
echo "hangar-docker without the rules: $(hangar-docker run --rm ${ALPINE} true >/dev/null 2>&1 && echo ran || echo refused)"
podman_direct() { runuser -u hangar -- env XDG_RUNTIME_DIR=/run/user/$uid HOME=/home/hangar sh -c "cd && podman run --rm $1 ${ALPINE} wget -q -T 3 -O /dev/null http://169.254.169.254/ >/dev/null 2>&1 && echo reached || echo blocked" 2>&1 | tail -1; }
echo "container v4 without the rules: $(podman_direct '')"
echo "host network as user 1000 without the rules: $(podman_direct '--network host --user 1000')"
`;

describe.skipIf(!dockerOk)("the instance keeps environments off the metadata service (a real Ubuntu 24.04 container)", () => {
  const name = `w7-aws-imds-${process.pid}`;
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "w7-aws-imds-"));
    chmodSync(dir, 0o755);
    for (const image of [UBUNTU, ALPINE]) {
      if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0) spawnSync("docker", ["pull", "-q", image], { stdio: "ignore" });
    }
    // Podman in the container loads the image from a file: no registry needed in there.
    expect(spawnSync("docker", ["save", ALPINE, "-o", join(dir, "alpine.tar")]).status).toBe(0);
    chmodSync(join(dir, "alpine.tar"), 0o644);
    writeFileSync(join(dir, "block.sh"), blockLines(), { mode: 0o644 });
    writeFileSync(join(dir, "hangar-docker"), DOCKER, { mode: 0o644 });
    writeFileSync(join(dir, "run.sh"), RUN, { mode: 0o644 });
  }, 300_000);
  afterAll(() => {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rejects the user hangar's and its rootless containers' connections to it, and nothing else", () => {
    const run = spawnSync("docker", ["run", "--rm", "--name", name, "--privileged", "-v", `${dir}:/work:ro`, UBUNTU, "sh", "/work/run.sh"], { encoding: "utf8", timeout: 600_000 });
    const out = run.stdout;
    expect({ code: run.status, err: run.status === 0 ? "" : run.stderr.slice(-2000) }).toEqual({ code: 0, err: "" });
    const line = (label: string) => out.split("\n").find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2);
    // Without the rules the hole is there: the user hangar reaches the metadata service, and so does a container.
    expect(line("before the rules, hangar v4")).toBe("reached");
    expect(line("container v4 without the rules")).toBe("reached");
    // Loading twice (every boot, and user data's own start) leaves one table.
    expect(line("loaded twice")).toBe("2 reject rules");
    expect(line("root v4")).toBe("reached");
    expect(line("hangar v4")).toMatch(/^blocked /);
    expect(line("hangar elsewhere")).toBe("reached");
    expect(line("container v4")).toMatch(BLOCKED);
    expect(line("container elsewhere")).toBe("reached");
    // A subordinate uid and the host's network do not get around it (review round 3: the subuid range).
    for (const way of ["as user 1000", "slirp4netns", "pasta", "host network", "host network as user 1000"]) expect([way, line(way)]).toEqual([way, expect.stringMatching(BLOCKED)]);
    expect(line("host network as user 1000, elsewhere")).toBe("reached");
    expect(line("subuid range")).toMatch(/^skuid \{ \d+, \d+-\d+ \}$/);
    expect(line("host network as user 1000 without the rules")).toBe("reached");
    // Without the table, hangar-docker runs nothing.
    expect(line("hangar-docker without the rules")).toBe("refused");
    if (line("v6") === undefined) {
      expect(line("root v6")).toBe("reached");
      expect(line("hangar v6")).toMatch(/^blocked /);
      expect(line("container v6")).toMatch(BLOCKED);
    }
  }, 600_000);
});
