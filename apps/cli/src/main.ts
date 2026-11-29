import { text } from "node:stream/consumers";
import { HangarError } from "@hangar/protocol";
import { splitCommand, wantsHelp } from "./args.ts";
import { brokerBackend, directBackend, type Backend } from "./backend.ts";
import { BrokerClient } from "./broker.ts";
import * as account from "./commands/account.ts";
import { conformance, conformanceUsage } from "./commands/conformance.ts";
import * as envs from "./commands/env.ts";
import { resolveCommand, resolveUsage } from "./commands/resolve.ts";
import { run as runCommand, runUsage } from "./commands/run.ts";
import { shell as shellCommand, shellUsage } from "./commands/shell.ts";
import { ssh as sshCommand, sshUsage } from "./commands/ssh.ts";
import { selectServer } from "./config.ts";
import { renderError, UsageError, type Ctx } from "./io.ts";
import { importBundle, importUsage, mirror, mirrorUsage } from "./supply/bundle.ts";

export const usage = `usage: hangar [--server <name>] [--provider "<command…>"] <command> [options]

Accounts
  login <url>          sign in to a broker (token, password or OIDC device flow)
  logout [<name>]      forget a server's tokens
  hello                protocol, user, quotas and runtimes
  templates            list templates
  overrides            get | set -f <file> | clear your per-user overrides
  credentials          list | set <name> | delete <name> your per-user credentials

Environments
  create               create an environment (--wait to follow it to ready)
  list                 list environments (--state, --label, --search, --deleted, …)
  status <env>         show one environment
  events <env>         stream status changes
  start <env>          resume a paused environment
  stop <env>           pause an environment (keeps its disk)
  delete <env>         delete an environment
  recreate <envId>     a new environment from a recently deleted one
  connect <env>        print endpoints; --ssh to open a shell, --open for a browser

Work inside
  shell <env>          a login shell in the environment; reconnects on its own
  run <env> -- <cmd…>  run one command and exit with its code
  ssh <env>            SSH through the gateway; ssh setup <env> adds a Host entry for VS Code and Cursor

  <env> is a name, owner/name for someone else's, or an envId.

Offline tools
  resolve              run the resolver and policy check locally
  provider conformance run the provider conformance suite against a CLI provider
  mirror               fetch a release manifest's artifacts into a bundle tar
  import <bundle.tar>  verify a bundle and push it to internal registries

Global options
  --server <name>      use this server from the config (default: current; env HANGAR_SERVER)
  --provider <cmd>     direct mode: call a CLI provider instead of a broker (env HANGAR_PROVIDER)
  -h, --help           help for hangar or for a command

Config: $HANGAR_CONFIG or $XDG_CONFIG_HOME/hangar/config.json. HANGAR_URL and HANGAR_TOKEN, both set,
bypass it unless --server names a server.
Every command takes --json for scripting. Errors print "error <code>: <message>" and exit 1.
`;

interface Globals {
  server: string | undefined;
  provider: string | undefined;
}

type EnvCommand = (argv: string[], ctx: Ctx, backend: Backend) => Promise<number>;
const ENV_COMMANDS: Record<string, { run: EnvCommand; usage: string; direct: boolean }> = {
  create: { run: envs.create, usage: envs.createUsage, direct: true },
  list: { run: envs.list, usage: envs.listUsage, direct: true },
  status: { run: envs.status, usage: envs.statusUsage, direct: true },
  events: { run: envs.events, usage: envs.eventsUsage, direct: true },
  start: { run: (a, c, b) => envs.lifecycle("start", a, c, b), usage: envs.startUsage, direct: true },
  stop: { run: (a, c, b) => envs.lifecycle("stop", a, c, b), usage: envs.stopUsage, direct: true },
  delete: { run: envs.remove, usage: envs.deleteUsage, direct: true },
  recreate: { run: envs.recreate, usage: envs.recreateUsage, direct: false },
  connect: { run: envs.connect, usage: envs.connectUsage, direct: true },
};

type BrokerCommand = (argv: string[], ctx: Ctx, client: BrokerClient) => Promise<number>;
const BROKER_COMMANDS: Record<string, { run: BrokerCommand; usage: string }> = {
  hello: { run: account.helloCommand, usage: account.helloUsage },
  templates: { run: account.templates, usage: account.templatesUsage },
  overrides: { run: account.overrides, usage: account.overridesUsage },
  credentials: { run: account.credentials, usage: account.credentialsUsage },
  // The control runtime's commands (phase 2b); the CLI's command tree (2c) rehomes them.
  run: { run: runCommand, usage: runUsage },
  shell: { run: shellCommand, usage: shellUsage },
  ssh: { run: sshCommand, usage: sshUsage },
};

const LOCAL_COMMANDS: Record<string, { run: (argv: string[], ctx: Ctx, globals: Globals) => Promise<number>; usage: string }> = {
  login: { run: (a, c) => account.login(a, c), usage: account.loginUsage },
  logout: { run: (a, c, g) => account.logout(a, c, g.server), usage: account.logoutUsage },
  resolve: { run: (a, c) => resolveCommand(a, c), usage: resolveUsage },
  mirror: { run: (a, c) => mirror(a, c), usage: mirrorUsage },
  import: { run: (a, c) => importBundle(a, c), usage: importUsage },
};

function parseGlobals(argv: string[], ctx: Ctx): { globals: Globals; rest: string[]; help: boolean } {
  const globals: Globals = { server: undefined, provider: ctx.env.HANGAR_PROVIDER || undefined };
  let i = 0;
  let help = false;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "--server" || flag === "--provider") {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new UsageError(`${flag} needs a value`, usage);
      globals[flag === "--server" ? "server" : "provider"] = value;
    } else if (flag === "-h" || flag === "--help") {
      help = true;
    } else if (flag === "--version") {
      return { globals, rest: ["version"], help: false };
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown global option ${arg}`, usage);
    } else {
      break;
    }
  }
  return { globals, rest: argv.slice(i), help };
}

async function dispatch(argv: string[], ctx: Ctx): Promise<number> {
  const { globals, rest, help } = parseGlobals(argv, ctx);
  const [name, ...args] = rest;
  if (!name || name === "help") {
    const topic = name === "help" ? args[0] : undefined;
    if (topic) return dispatch([topic, "--help"], ctx);
    ctx.out(usage);
    return name || help ? 0 : 1;
  }
  if (name === "version") {
    ctx.out(`hangar ${account.CLIENT.version}\n`);
    return 0;
  }

  if (name === "provider") {
    const [sub, ...subArgs] = args;
    if (sub !== "conformance") {
      if (!sub || sub === "-h" || sub === "--help") {
        ctx.out(conformanceUsage);
        return sub ? 0 : 1;
      }
      throw new UsageError(`unknown provider subcommand ${sub}`, conformanceUsage);
    }
    if (help || wantsHelp(subArgs)) return (ctx.out(conformanceUsage), 0);
    return conformance(subArgs, ctx);
  }

  const env = ENV_COMMANDS[name];
  const broker = BROKER_COMMANDS[name];
  const local = LOCAL_COMMANDS[name];
  const commandUsage = env?.usage ?? broker?.usage ?? local?.usage;
  if (!commandUsage) throw new UsageError(`unknown command ${name}`, usage);
  if (help || wantsHelp(args)) {
    ctx.out(commandUsage);
    return 0;
  }
  if (local) return local.run(args, ctx, globals);
  if (globals.provider) {
    if (!env) throw new UsageError(`${name} needs a broker; it is not available in direct mode (--provider / HANGAR_PROVIDER)`);
    const command = splitCommand(globals.provider);
    if (!command.length) throw new UsageError("--provider needs a command");
    return env.run(args, ctx, directBackend({ command, env: ctx.env }));
  }
  const client = new BrokerClient(() => selectServer(ctx.env, globals.server));
  if (env) return env.run(args, ctx, brokerBackend(client));
  return broker!.run(args, ctx, client);
}

/** Run the CLI; returns the exit code. Errors are rendered on stderr, never thrown. */
export async function run(argv: string[], ctx: Ctx): Promise<number> {
  try {
    return await dispatch(argv, ctx);
  } catch (error) {
    ctx.err(renderError(error));
    if (error instanceof HangarError && error.code === "unauthorized" && !/hangar login/.test(error.message)) {
      ctx.err("hint: run hangar login <url> to sign in again\n");
    }
    return 1;
  }
}

function promptSecret(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (result: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(value);
        if (ch === "\u0003") return done(new UsageError("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export function nodeCtx(): Ctx {
  return {
    env: process.env,
    cwd: process.cwd(),
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
    isTTY: process.stderr.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
    readStdin: () => text(process.stdin),
    promptSecret,
  };
}
