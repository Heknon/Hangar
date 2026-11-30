import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ConnectResponse, HangarError, type SshEndpoint } from "@hangar/protocol";
import { parse, positionals, splitCommand, splitDashDash } from "../args.ts";
import type { BrokerClient } from "../broker.ts";
import { json, next, UsageError, type Ctx } from "../io.ts";
import { clientFor, environments } from "../api.ts";
import type { Command } from "../registry.ts";
import { envArg } from "./common.ts";
import { openSession, quoteWord, selfCommand, writeOut } from "./control.ts";
import { sshArgs, writeSshFiles } from "./ssh-endpoint.ts";

/** The sshd runtime's port inside every environment. */
export const SSHD_PORT = 2222;

export const sshUsage = `usage: hangar ssh [<env>] [--port <n>] [-- <ssh arguments…>]
       hangar ssh setup [<env>] [--key <public key>] [--config <file>] [--json]

SSH into the environment's sshd through Hangar's gateway, so nothing else
needs to be reachable. A provider's own ssh address is used directly when this
machine can reach it.

  setup            add a Host entry for <env> to ~/.ssh/config, for ssh, scp,
                   VS Code and Cursor Remote-SSH, and install your public key
                   in the environment
  --key <file>     the public key to install (default ~/.ssh/id_ed25519.pub,
                   id_ecdsa.pub or id_rsa.pub)
  --config <file>  the ssh config file to write (default ~/.ssh/config)
  --port <n>       the sshd port inside it (default ${SSHD_PORT}, the sshd runtime's)

The environment needs an sshd: the sshd runtime, or one of its own on --port.
`;

export async function ssh(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { before, after } = splitDashDash(argv);
  const { values, positionals: rest } = parse(before, { stdio: { type: "boolean" }, port: { type: "string" }, key: { type: "string" }, config: { type: "string" }, json: { type: "boolean" } }, sshUsage);
  const port = values.port === undefined ? SSHD_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new UsageError(`--port takes a port number, not ${values.port}`, sshUsage);
  if (rest[0] === "setup") {
    const [, given] = positionals(rest, ["setup", "env"], sshUsage, 1);
    const env = await envArg(ctx, given, sshUsage, environments(client));
    return setup(env, ctx, client, { port, ...(values.key ? { key: values.key } : {}), ...(values.config ? { config: values.config } : {}) });
  }
  if (values.json) throw new UsageError("only hangar ssh setup has JSON output; hangar ssh is a session", sshUsage);
  const [given] = positionals(rest, ["env"], sshUsage, 1);
  const env = await envArg(ctx, given, sshUsage, environments(client));
  if (values.stdio) return stdio(env, port, client);
  return interactive(env, ctx, client, port, after ?? []);
}

export const sshCommand: Command = { path: ["ssh"], args: "[<env>]", section: "Work inside", summary: "SSH through the gateway; ssh setup <env> for VS Code and Cursor", usage: sshUsage, run: ssh };

/**
 * The ProxyCommand: ssh's bytes on stdin and stdout, carried by the control runtime's tcp channel to sshd
 * inside the environment. Errors go to stderr, where ssh shows them.
 */
async function stdio(env: string, port: number, client: BrokerClient): Promise<number> {
  let failure: HangarError | undefined;
  // Whoever reads our output went away (`| head`): hang up, as a pipe would.
  let readerGone = false;
  const write = (stream: NodeJS.WriteStream, data: Uint8Array) => writeOut(stream, data, () => ((readerGone = true), connection.close()));
  const connection = await openSession(client, env, { type: "tcp", port }, {
    stdout: (data) => write(process.stdout, data),
    error: (error) => (failure = error),
  });
  const stdin = process.stdin;
  const onData = (chunk: Buffer) => connection.write(chunk);
  const onEnd = () => connection.closeStdin();
  stdin.on("data", onData);
  stdin.once("end", onEnd);
  await connection.closed;
  stdin.off("data", onData);
  stdin.off("end", onEnd);
  stdin.pause();
  if (readerGone) return 0;
  if (failure && failure.code === "not_found" && /nothing listens/.test(failure.message)) {
    throw new HangarError("not_found", `${failure.message}: the environment has no sshd there; add the sshd runtime to its template (customizations.hangar.runtimes), or start one and pass --port`);
  }
  if (failure) throw failure;
  return 0;
}

/** What `ssh setup` and `ssh` do inside first: install the key, and say which user to log in as. */
const PREPARE = `umask 077
mkdir -p "$HOME/.ssh"
key=$(cat)
touch "$HOME/.ssh/authorized_keys"
if [ -n "$key" ] && ! grep -qxF "$key" "$HOME/.ssh/authorized_keys"; then printf '%s\\n' "$key" >> "$HOME/.ssh/authorized_keys"; fi
id -un 2>/dev/null || printf '%s\\n' "\${USER:-$(id -u)}"`;

async function prepare(client: BrokerClient, env: string, publicKey: string): Promise<string> {
  let out = "";
  let err = "";
  let code: number | undefined;
  let failure: HangarError | undefined;
  const connection = await openSession(client, env, { type: "run", argv: ["sh", "-c", PREPARE] }, {
    stdout: (data) => (out += Buffer.from(data).toString()),
    stderr: (data) => (err += Buffer.from(data).toString()),
    exit: (exit) => (code = exit.code),
    error: (error) => (failure = error),
  });
  connection.write(`${publicKey.trim()}\n`);
  connection.closeStdin();
  await connection.closed;
  if (failure) throw failure;
  if (code !== 0) throw new HangarError("internal", `installing your key in ${env} failed (exit ${code}): ${err.trim() || "no output"}`);
  return loginUser(env, out.trim().split("\n").at(-1));
}

/**
 * A POSIX user name, and nothing else: the answer comes from inside the environment, and it goes into ssh's
 * argv and into ~/.ssh/config on this machine, where `-o…` or a space would be the environment's to choose.
 */
export const SSH_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

export function loginUser(env: string, answer: string | undefined): string {
  if (!answer) throw new HangarError("internal", `${env} did not say which user to log in as`);
  if (/^\d+$/.test(answer)) throw new HangarError("unsupported_field", `${env} runs as uid ${answer}, which has no user name in its image, and sshd can only log in a user it can look up; use hangar shell ${env} instead`);
  if (!SSH_USER.test(answer)) throw new HangarError("internal", `${env} answered with a user name that is not one (${JSON.stringify(answer.slice(0, 40))}); nothing was written`);
  return answer;
}

/** An environment's envId and name as the broker gives them, checked: both go into ssh's argv and config. */
const ENV_ID = /^env-[a-z0-9]+(-[a-z0-9]+)*$/;
const ENV_NAME = /^[a-z0-9]([a-z0-9-]{0,38})$/;

function publicKeyFile(given: string | undefined, home: string): string {
  if (given) {
    if (!existsSync(given)) throw new UsageError(`no public key at ${given}`, sshUsage);
    return given;
  }
  const found = ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].map((name) => join(home, ".ssh", name)).find(existsSync);
  if (!found) throw new HangarError("not_found", "no ssh key found in ~/.ssh; create one with ssh-keygen -t ed25519, or pass --key <public key>");
  return found;
}

const alias = (env: string) => `hangar-${env.replaceAll("/", "-")}`;
const START = (env: string) => `# hangar ssh setup ${env}: begin`;
const END = (env: string) => `# hangar ssh setup ${env}: end`;

/** The Host block for the environment `envId`, replacing the one an earlier setup wrote for it (a rename too). */
export function writeHostBlock(file: string, envId: string, block: string): void {
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  // Every block of ours for this environment goes: keyed by its envId, or one an earlier version keyed by its
  // name (whatever name, a sharee's too) whose HostName is this environment's.
  const ours = /# hangar ssh setup (\S+): begin\n([\s\S]*?)# hangar ssh setup \1: end\n?/g;
  const kept = current.replace(ours, (block, key: string, body: string) => (key === envId || body.includes(`  HostName ${alias(envId)}\n`) ? "" : block));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A Host block lasts until the next Host line: ours goes first, so it cannot swallow what follows.
  writeFileSync(file, `${block}\n${kept.replace(/^\n+/, "")}`, { mode: 0o600 });
}

/** `host` is what follows hangar- in the Host line: the name, or owner-name for someone else's environment. */
export function hostBlock(options: { host: string; envId: string; user: string; identity: string; proxy: string[] }): string {
  const { host, envId } = options;
  return [
    START(envId),
    `Host ${alias(host)}`,
    `  HostName ${alias(envId)}`,
    `  User ${options.user}`,
    `  ProxyCommand ${options.proxy.map(quoteWord).join(" ")}`,
    `  IdentityFile ${quoteWord(options.identity)}`,
    `  HostKeyAlias ${alias(envId)}`,
    `  UserKnownHostsFile ~/.ssh/hangar_known_hosts`,
    `  StrictHostKeyChecking accept-new`,
    `  ServerAliveInterval 30`,
    END(envId),
    "",
  ].join("\n");
}

async function resolveEnv(client: BrokerClient, env: string): Promise<{ envId: string; name: string; owner: string }> {
  const response = await client.fetch("GET", `/v1/environments/${encodeURIComponent(env)}`);
  const body = (await response.json()) as { envId: string; name: string; owner: string };
  if (!ENV_ID.test(body.envId) || !ENV_NAME.test(body.name)) throw new HangarError("internal", `the broker answered with an envId or name that is not one for ${env}`);
  return { envId: body.envId, name: body.name, owner: body.owner };
}

/** The Host alias after hangar-: the name for your own environment, owner-name for someone else's (their dev is not yours). */
async function hostFor(client: BrokerClient, found: { envId: string; name: string; owner: string }): Promise<string> {
  const me = (await (await client.fetch("GET", "/v1/me")).json()) as { id?: string };
  if (found.owner === me.id) return found.name;
  return /^[A-Za-z0-9._-]{1,64}$/.test(found.owner) ? `${found.owner}-${found.name}` : found.envId;
}

function proxyFor(client: BrokerClient, envId: string, port: number): string[] {
  const instance = client.instance.name;
  return [...selfCommand(), ...(instance && instance !== "env" ? ["--instance", instance] : []), "ssh", envId, "--stdio", ...(port === SSHD_PORT ? [] : ["--port", String(port)])];
}

async function setup(env: string, ctx: Ctx, client: BrokerClient, options: { port: number; key?: string; config?: string }): Promise<number> {
  const home = ctx.env.HOME || homedir();
  const keyFile = publicKeyFile(options.key, home);
  const found = await resolveEnv(client, env);
  const { envId } = found;
  const host = await hostFor(client, found);
  const user = await prepare(client, envId, readFileSync(keyFile, "utf8"));
  const config = options.config ?? join(home, ".ssh", "config");
  const identity = keyFile.replace(/\.pub$/, "");
  writeHostBlock(config, envId, hostBlock({ host, envId, user, identity, proxy: proxyFor(client, envId, options.port) }));
  if (ctx.json) {
    ctx.out(json({ host: alias(host), envId, user, identity, config }));
    return 0;
  }
  ctx.out(`added ${alias(host)} to ${config}, logging in as ${user} with ${identity}\n`);
  ctx.out(next(`ssh ${alias(host)}, or in VS Code or Cursor: Remote-SSH: Connect to Host… > ${alias(host)}`));
  return 0;
}

/** Whether this machine reaches host:port within `ms`. */
function reachable(host: string, port: number, ms = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => (socket.destroy(), resolve(ok));
    socket.setTimeout(ms, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function spawnSsh(ctx: Ctx, args: string[]): Promise<number> {
  const command = ctx.env.HANGAR_SSH ? splitCommand(ctx.env.HANGAR_SSH) : ["ssh"];
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, [...command.slice(1), ...args], { stdio: "inherit", env: ctx.env as NodeJS.ProcessEnv });
    child.on("error", () => reject(new HangarError("not_found", `could not run ${command[0]}; install OpenSSH's client`)));
    child.on("close", (code) => resolve(code ?? 255));
  });
}

async function interactive(env: string, ctx: Ctx, client: BrokerClient, port: number, extra: string[]): Promise<number> {
  // A provider's own ssh address, when this machine can reach it.
  const { endpoints, notes } = await client.json(ConnectResponse, "POST", `/v1/environments/${encodeURIComponent(env)}:connect`, { body: {} });
  for (const note of notes ?? []) ctx.err(`hangar: ${note}\n`);
  // Only an address that is one: the user and host go into ssh's argv.
  const direct = endpoints.find((each): each is SshEndpoint => each.kind === "ssh" && SSH_USER.test(each.user) && /^[A-Za-z0-9.:\[\]-]+$/.test(each.host) && !/[\r\n]/.test(each.hostKey ?? ""));
  if (direct && (direct.jump || direct.proxyCommand || (await reachable(direct.host, direct.port)))) {
    const dir = writeSshFiles(direct);
    try {
      return await spawnSsh(ctx, sshArgs(direct, dir, extra));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const home = ctx.env.HOME || homedir();
  const keyFile = publicKeyFile(undefined, home);
  const { envId } = await resolveEnv(client, env);
  const user = await prepare(client, envId, readFileSync(keyFile, "utf8"));
  return spawnSsh(ctx, [
    "-o", `ProxyCommand=${proxyFor(client, envId, port).map(quoteWord).join(" ")}`,
    "-o", `HostKeyAlias=${alias(envId)}`,
    "-o", `UserKnownHostsFile=${join(home, ".ssh", "hangar_known_hosts")}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-i", keyFile.replace(/\.pub$/, ""),
    // The user as its own option, and -- before the host: nothing from the environment can be read as an ssh option.
    "-l", user,
    "--",
    alias(envId),
    ...extra,
  ]);
}
