import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { localRunner, type Runner } from "@hangar/provider-docker";
import type { SshConfig, SshHost } from "./config.ts";

/** Quote one argument for a POSIX remote shell; ssh joins the remote command with spaces. */
export const shellQuote = (arg: string) => (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/** The local `ssh` argv that runs `remote` on `host`. Pure, so it can be tested. */
export function sshArgv(host: SshHost, config: SshConfig, remote: readonly string[]): string[] {
  return [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${config.knownHostsFile}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", `ConnectTimeout=${config.connectTimeoutSec}`,
    "-o", "ServerAliveInterval=15",
    "-o", "LogLevel=ERROR",
    ...(config.controlPersistSec > 0
      ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${join(config.controlDir, "%C")}`, "-o", `ControlPersist=${config.controlPersistSec}`]
      : []),
    ...(host.identityFile ? ["-i", host.identityFile, "-o", "IdentitiesOnly=yes"] : []),
    "-p", String(host.port),
    "-l", host.user,
    "--",
    host.address,
    remote.map(shellQuote).join(" "),
  ];
}

/** ssh's own failures (as opposed to the remote command's) exit 255 with one of these. */
export const SSH_FAILURE = /^ssh: |host key verification failed|permission denied \(|connection (closed|reset|refused|timed out)|kex_exchange_identification|banner exchange|no route to host|could not resolve hostname|operation timed out/im;

/** A docker Runner that runs `<bin> <argv…>` on `host` over ssh, with stdin passed through. */
export function sshRunner(host: SshHost, config: SshConfig, exec: Runner = localRunner(config.sshBin)): Runner {
  if (config.controlPersistSec > 0) mkdirSync(config.controlDir, { recursive: true, mode: 0o700 });
  return async (argv, opts = {}) => {
    const r = await exec(sshArgv(host, config, [host.bin, ...argv]), opts);
    if ((r.code === 255 && SSH_FAILURE.test(r.stderr)) || /\bkilled by SIGKILL$/.test(r.stderr)) {
      throw new HangarError("backend_unavailable", `host ${host.name} (${host.address}) is unreachable or timed out: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`);
    }
    return r;
  };
}

/** `ssh-keygen` argv that signs `<keyPath>.pub` into `<keyPath>-cert.pub`. */
export function certArgs(input: { caKey: string; keyPath: string; identity: string; principal: string; validity: string }): string[] {
  return [
    "-q",
    "-s", input.caKey,
    "-I", input.identity,
    "-n", input.principal,
    "-V", input.validity,
    "-O", "no-agent-forwarding",
    "-O", "no-x11-forwarding",
    "-O", "no-user-rc",
    `${input.keyPath}.pub`,
  ];
}

export const CERT_TTL_MS = 15 * 60_000;

/** An ephemeral ed25519 key and a user certificate for it, signed by the operator CA. */
export async function issueCert(
  input: { caKey: string; identity: string; principal: string },
  keygen: Runner = localRunner("ssh-keygen"),
): Promise<{ cert: string; privateKey: string; expiresAt: string }> {
  const dir = await mkdtemp(join(tmpdir(), "hangar-ssh-cert-"));
  try {
    const keyPath = join(dir, "id_ed25519");
    const must = async (argv: string[]) => {
      const r = await keygen(argv);
      if (r.code !== 0) throw new HangarError("internal", `ssh-keygen failed: ${r.stderr.trim() || r.stdout.trim()}`);
    };
    await must(["-q", "-t", "ed25519", "-N", "", "-C", input.identity, "-f", keyPath]);
    // Backdated a minute so a host whose clock lags slightly still accepts it.
    const expiresAt = new Date(Date.now() + CERT_TTL_MS).toISOString();
    await must(certArgs({ ...input, keyPath, validity: "-1m:+15m" }));
    const [cert, privateKey] = await Promise.all([readFile(`${keyPath}-cert.pub`, "utf8"), readFile(keyPath, "utf8")]);
    return { cert: cert.trim(), privateKey, expiresAt };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function caPublicKey(caKey: string, keygen: Runner = localRunner("ssh-keygen")): Promise<string> {
  const r = await keygen(["-y", "-f", caKey]);
  if (r.code !== 0) throw new HangarError("internal", `cannot read the SSH CA key ${caKey}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
