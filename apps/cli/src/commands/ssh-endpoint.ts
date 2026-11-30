import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HangarError, type SshEndpoint } from "@hangar/protocol";

/** A provider's own ssh address (the ssh provider's certificate endpoint), as ssh's arguments and files. */

const knownHostsName = (host: string, port: number) => (port === 22 ? host : `[${host}]:${port}`);

/** ssh arguments for an endpoint whose key, certificate and known_hosts live in `dir`. */
export function sshArgs(endpoint: SshEndpoint, dir: string, extra: readonly string[]): string[] {
  const args: string[] = [];
  if (endpoint.credential.type !== "none") args.push("-i", join(dir, "id"), "-o", "IdentitiesOnly=yes");
  if (endpoint.hostKey) args.push("-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-o", "StrictHostKeyChecking=yes");
  if (endpoint.proxyCommand) args.push("-o", `ProxyCommand=${endpoint.proxyCommand}`);
  if (endpoint.credential.type === "cert") args.push("-o", `CertificateFile=${join(dir, "id-cert.pub")}`);
  args.push("-p", String(endpoint.port));
  if (endpoint.jump) args.push("-J", endpoint.jump);
  args.push("-l", endpoint.user, "--", endpoint.host, ...extra);
  return args;
}

/** The credential in a 0700 temp dir (files 0600); the caller removes it once ssh exits. */
export function writeSshFiles(endpoint: SshEndpoint): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-ssh-"));
  const withNewline = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);
  const { credential } = endpoint;
  const privateKey = credential.type === "cert" ? credential.privateKey : credential.type === "key" ? credential.value : undefined;
  if (credential.type !== "none" && !privateKey) {
    rmSync(dir, { recursive: true, force: true });
    throw new HangarError("internal", "the ssh endpoint has a certificate but no private key");
  }
  if (privateKey) writeFileSync(join(dir, "id"), withNewline(privateKey), { mode: 0o600 });
  if (credential.type === "cert" && credential.value) writeFileSync(join(dir, "id-cert.pub"), withNewline(credential.value), { mode: 0o600 });
  if (endpoint.hostKey) writeFileSync(join(dir, "known_hosts"), `${knownHostsName(endpoint.host, endpoint.port)} ${endpoint.hostKey.trim()}\n`, { mode: 0o600 });
  return dir;
}
