#!/usr/bin/env bun
/**
 * A fake `ssh` for the fake Hetzner Cloud (fake-hcloud.ts): it takes ssh's own argv (sshArgv's), finds the fake
 * server at the address, and does what sshd would there:
 *
 * - a server that is not running answers "Connection refused" (exit 255);
 * - the host key is checked against UserKnownHostsFile as StrictHostKeyChecking says (yes, or accept-new, which
 *   adds an unknown key and refuses a changed one);
 * - the identity file's public key must be in the server's authorized_keys, else "Permission denied (publickey)";
 * - a key with `command="…"` runs only that command, with SSH_ORIGINAL_COMMAND; one without runs the command line.
 *
 * stdin, stdout, stderr and the exit code pass through. Its first argument is the fake's root directory.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [root, ...argv] = process.argv.slice(2);
const options = new Map<string, string>();
let identity = "";
let port = 22;
let i = 0;
for (; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === "--") {
    i++;
    break;
  }
  if (arg === "-o") {
    const [key, ...value] = argv[++i]!.split("=");
    options.set(key!.toLowerCase(), value.join("="));
  } else if (arg === "-i") identity = argv[++i]!;
  else if (arg === "-p") port = Number(argv[++i]);
  else if (arg === "-l") i++;
}
const address = argv[i] ?? "";
const remote = argv.slice(i + 1).join(" ");

const fail = (message: string): never => {
  process.stderr.write(`${message}\r\n`);
  process.exit(255);
};

interface Entry {
  dir: string;
  status: string;
  port: number;
}
const servers = JSON.parse(readFileSync(join(root!, "servers.json"), "utf8")) as Record<string, Entry>;
const server = servers[address];
if (!server || server.port !== port) fail(`ssh: connect to host ${address} port ${port}: No route to host`);
if (server!.status !== "running" || !existsSync(join(server!.dir, "sshd", "ssh_host_ed25519_key.pub"))) fail(`ssh: connect to host ${address} port ${port}: Connection refused`);
const dir = server!.dir;

// The host key.
const hostBlob = readFileSync(join(dir, "sshd", "ssh_host_ed25519_key.pub"), "utf8").split(/\s+/)[1]!;
const pattern = port === 22 ? address : `[${address}]:${port}`;
const knownFile = options.get("userknownhostsfile") ?? "";
const known = existsSync(knownFile)
  ? readFileSync(knownFile, "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts[0] === pattern)
  : [];
const strict = (options.get("stricthostkeychecking") ?? "ask").toLowerCase();
if (known.length) {
  if (!known.some((parts) => parts[1] === "ssh-ed25519" && parts[2] === hostBlob)) fail("@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\nHost key verification failed.");
} else if (strict === "accept-new" || strict === "no") {
  appendFileSync(knownFile, `${pattern} ssh-ed25519 ${hostBlob}\n`);
} else {
  fail("Host key verification failed.");
}

// The client's key.
const derived = spawnSync("ssh-keygen", ["-y", "-f", identity], { encoding: "utf8" });
if (derived.status !== 0) fail("Load key: invalid format\r\nPermission denied (publickey).");
const clientBlob = derived.stdout.trim().split(/\s+/)[1];
const authorized = existsSync(join(dir, "auth")) ? readFileSync(join(dir, "auth"), "utf8").split("\n") : [];
const line = authorized.find((l) => l.split(/\s+/).includes(clientBlob!));
if (!line) fail("Permission denied (publickey).");
const forced = /(?:^|,)command="([^"]+)"/.exec(line!.split(/\s+/)[0]!)?.[1];

// A server whose engine refuses everything, saying what the test asked (the leak test's echo of a secret).
if (remote.startsWith("hangar-docker ") && existsSync(join(root!, "refuses"))) {
  process.stderr.write(`${readFileSync(join(root!, "refuses"), "utf8")}\n`);
  process.exit(1);
}

const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, HANGAR_STATE: join(dir, "state"), HANGAR_FAKE_VOLUMES: join(root!, "volumes"), SSH_ORIGINAL_COMMAND: remote };
const child = forced ? spawn(forced, [], { env, stdio: ["pipe", "inherit", "inherit"], cwd: dir }) : spawn("sh", ["-c", remote], { env, stdio: ["pipe", "inherit", "inherit"], cwd: dir });
process.stdin.pipe(child.stdin!);
child.stdin!.on("error", () => undefined);
child.on("close", (code) => process.exit(code ?? 255));
