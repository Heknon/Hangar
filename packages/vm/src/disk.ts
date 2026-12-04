/**
 * hangar-disk: the environment's data volume on a server. `attach <volume> <envId>` finds the volume's device,
 * formats it the first time (ext4), mounts it at <state>/envs/<envId> and makes the workspace and home directories
 * the container bind-mounts (the docker provider's volumeRoot), then prints that root. `write-env` and `read-env`
 * keep the environment's definition on the volume itself (no secrets), so a replacement server (after a park, a
 * spot interruption) can recreate its container.
 *
 * Each cloud names its volumes and their devices its own way: `volume` is the Python regex a volume id must match,
 * and `device` the body of `def device(volume):`, which answers the device's path or raises SystemExit.
 */
export interface DiskDevice {
  stateDir: string;
  volume: string;
  device: string;
}

export const diskHelper = (cloud: DiskDevice) => `#!/usr/bin/env python3
import glob, json, os, re, subprocess, sys, time
STATE = os.environ.get("HANGAR_STATE", "${cloud.stateDir}")
ENVS = os.path.join(STATE, "envs")
ID = re.compile(r"^env-[a-z0-9-]{1,60}$")
VOL = re.compile(r"${cloud.volume}")

def run(*argv):
    return subprocess.run(argv, capture_output=True, text=True)

def device(volume):
${cloud.device}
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
    # Tests only (a fake cloud): the volume is a directory, linked where a real one is mounted.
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
