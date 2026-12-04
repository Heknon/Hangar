import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { localRunner, type RunResult, type Runner } from "@hangar/provider-docker";
import { SSH_FAILURE, type SshConfig, type SshHost, sshArgv } from "@hangar/provider-ssh";
import { writePrivateFile } from "@hangar/vm";
import { proofMatches } from "./keys.ts";

/**
 * Commands on a server over SSH, with the ssh provider's own argv (sshArgv: batch mode, strict host key checking
 * against one file, connection sharing). The provider's key logs in as root, where only the forced command
 * (hangar-ssh-exec) runs: hangar-docker, hangar-disk and hangar-enroll.
 *
 * The server's host key is pinned per server: learned once by `enroll`, which accepts it only with the server's
 * proof (keys.ts), and from then on every connection checks it (StrictHostKeyChecking=yes). Only ed25519 host
 * keys are offered and accepted. What ssh or the server says when a connection fails is never relayed: one fixed
 * word says why.
 */

export interface ServerTarget {
  /** The server's name (`<prefix>-<made>-<n>`): its known-hosts file and control socket are per server. */
  name: string;
  address: string;
  port: number;
  /** The environment's private key file (keys.ts). */
  identityFile: string;
  /** The pinned host key, `ssh-ed25519 <blob>`; absent before enrollment. */
  hostKey?: string;
}

export interface SshRunnerOptions {
  /** Where known-hosts files and control sockets go: short (a socket path is at most about 100 bytes). */
  stateDir: string;
  sshBin: string;
  timeoutMs: number;
  /** Runs the ssh binary (tests: a recorder). */
  exec?: Runner;
}

/** Why a connection failed, in one word: never ssh's or the server's own text. */
export function sshFailure(stderr: string): "host-key" | "refused" | "timeout" | "denied" | "unreachable" {
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return "host-key";
  if (/permission denied \(/i.test(stderr)) return "denied";
  if (/connection refused/i.test(stderr)) return "refused";
  if (/timed out|killed by SIGKILL/i.test(stderr)) return "timeout";
  return "unreachable";
}

const hostPattern = (target: Pick<ServerTarget, "address" | "port">) => (target.port === 22 ? target.address : `[${target.address}]:${target.port}`);

export function sshRunners(options: SshRunnerOptions) {
  const exec = options.exec ?? localRunner(options.sshBin);
  const controlRoot = join(options.stateDir, "c");
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  /**
   * A shared connection is reused without checking the host key again, so each server and pinned key has its own
   * control directory: an address Hetzner gives to a new server never rides an old server's connection.
   */
  const controlDirOf = (target: ServerTarget) => {
    const dir = join(controlRoot, createHash("sha256").update(`${target.name}\0${target.hostKey ?? ""}`).digest("hex").slice(0, 12));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const knownHosts = (target: ServerTarget) => join(options.stateDir, `${target.name}.known`);
  const config = (file: string, controlDir: string | undefined) =>
    ({ knownHostsFile: file, connectTimeoutSec: 10, controlDir: controlDir ?? controlRoot, controlPersistSec: controlDir ? 60 : 0, sshBin: options.sshBin }) as SshConfig;
  const host = (target: ServerTarget) => ({ name: target.name, address: target.address, port: target.port, user: "root", identityFile: target.identityFile, bin: "podman", publishHost: target.address }) as SshHost;
  /** Only ed25519 host keys: the one the server's proof is for. */
  const withAlgorithms = (argv: string[]) => {
    const at = argv.indexOf("--");
    return [...argv.slice(0, at), "-o", "HostKeyAlgorithms=ssh-ed25519", ...argv.slice(at)];
  };
  const failed = (target: ServerTarget, r: RunResult) => (r.code === 255 && SSH_FAILURE.test(r.stderr)) || /\bkilled by SIGKILL$/.test(r.stderr);
  const unreachable = (target: ServerTarget, r: RunResult) =>
    new HangarError("backend_unavailable", `server ${target.name} could not be reached over SSH (${sshFailure(r.stderr)})`, { retryable: true, cause: { ssh: sshFailure(r.stderr) } });

  /** The pinned host key's file, written from the definition (so any process of the provider can connect). */
  const pin = (target: ServerTarget) => {
    if (!target.hostKey || !/^ssh-ed25519 [A-Za-z0-9+/=]{60,100}$/.test(target.hostKey)) throw new HangarError("backend_unavailable", `server ${target.name} has no pinned host key yet`, { retryable: true });
    const file = knownHosts(target);
    writePrivateFile(file, `${hostPattern(target)} ${target.hostKey}\n`);
    return file;
  };

  /** A docker Runner on the server: `hangar-docker <argv…>`, or `hangar-disk …` as it is. */
  const runner = (target: ServerTarget): Runner => async (argv, opts = {}) => {
    const file = pin(target);
    const remote = argv[0] === "hangar-disk" ? argv : ["hangar-docker", ...argv];
    const r = await exec(withAlgorithms(sshArgv(host(target), config(file, controlDirOf(target)), remote)), { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? options.timeoutMs, options.timeoutMs) });
    if (failed(target, r)) throw unreachable(target, r);
    return r;
  };

  /**
   * The first connection to a new server: its ed25519 host key is learned (accept-new, into a file of its own), and
   * kept only if the server's proof for it checks out against the nonce. Answers the key to pin, or undefined
   * while the server is still setting up (or not up yet). A wrong proof is refused outright.
   */
  const enroll = async (target: ServerTarget, nonce: string): Promise<string | undefined> => {
    const file = join(options.stateDir, `${target.name}.enroll`);
    rmSync(file, { force: true });
    try {
      const argv = sshArgv(host(target), config(file, undefined), ["hangar-enroll"]).map((arg) => (arg === "StrictHostKeyChecking=yes" ? "StrictHostKeyChecking=accept-new" : arg));
      const at = argv.indexOf("--");
      const r = await exec([...argv.slice(0, at), "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "HashKnownHosts=no", ...argv.slice(at)], { timeoutMs: 60_000 });
      if (r.code !== 0) return undefined;
      const proof = /^HANGAR-ENROLL ([0-9a-f]{64})$/m.exec(r.stdout)?.[1];
      let seen: string | undefined;
      try {
        seen = /\sssh-ed25519 ([A-Za-z0-9+/=]{60,100})\s*$/m.exec(readFileSync(file, "utf8"))?.[1];
      } catch {
        seen = undefined;
      }
      if (!proof || !seen) return undefined;
      if (!proofMatches(nonce, seen, proof)) throw new HangarError("backend_unavailable", `server ${target.name} could not prove its host key; it is not trusted`, { retryable: false, cause: { ssh: "host-key" } });
      return `ssh-ed25519 ${seen}`;
    } finally {
      rmSync(file, { force: true });
    }
  };

  /** Forgets a server's files (it was deleted). */
  const forget = (name: string) => rmSync(join(options.stateDir, `${name}.known`), { force: true });

  return { runner, enroll, forget };
}
