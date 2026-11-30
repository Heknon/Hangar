import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { HangarError } from "@hangar/protocol";
import { splitDashDash, wantsHelp } from "./args.ts";
import { setAvailable } from "./available.ts";
import { renderError, UsageError, type Ctx } from "./io.ts";
import { exitCode, EXIT, find, NotAvailable, renderGroupHelp, renderHelp, suggestTop, suggestVerb, type Tree } from "./registry.ts";

/** What the environment build leaves out (next.md section 16). */
const FULL_ONLY = ["server", "gateway", "provider", "airgap"];

const GLOBAL_USAGE = "usage: hangar [--instance <name>] <command> [options]\n";

/** `--instance`, `-h` and `--version` before the command; everything else is the command's. */
function parseGlobals(argv: string[], ctx: Ctx): { rest: string[]; help: boolean; version: boolean } {
  let i = 0;
  let help = false;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "--instance" || flag === "--server") {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new UsageError(`${flag} needs a name`, GLOBAL_USAGE);
      // The old name, which Host blocks hangar ssh setup wrote before keep running as their ProxyCommand. The note
      // goes to stderr: ssh reads the ProxyCommand's stdout.
      if (flag === "--server") ctx.err("hangar: --server is now --instance; hangar ssh setup <env> rewrites a Host block that uses it\n");
      ctx.instance = value;
    } else if (flag === "-h" || flag === "--help") help = true;
    else if (flag === "--version") return { rest: [], help: false, version: true };
    else if (arg.startsWith("-")) throw new UsageError(`${arg} goes after a command; hangar help lists them`, GLOBAL_USAGE);
    else break;
  }
  return { rest: argv.slice(i), help, version: false };
}

async function dispatch(tree: Tree, argv: string[], ctx: Ctx): Promise<number> {
  const { rest, help, version } = parseGlobals(argv, ctx);
  setAvailable(tree.commands.filter((c) => !c.planned).map((c) => c.path.join(" ")));
  if (version || rest[0] === "version") {
    ctx.out(`hangar ${tree.version}${tree.variant === "environment" ? " (environment build)" : ""}\n`);
    return EXIT.ok;
  }
  if (rest[0] === "help" || !rest.length) {
    const topic = rest.slice(1);
    if (topic.length) return dispatch(tree, [...topic, "--help"], ctx);
    ctx.out(renderHelp(tree, ctx));
    return EXIT.ok;
  }
  const found = find(tree, rest);
  if (!found && tree.variant === "environment" && FULL_ONLY.includes(rest[0]!)) {
    throw new UsageError(`hangar ${rest[0]} is not in the environment build of hangar; run it where Hangar is installed`);
  }
  if (!found) {
    const suggestion = suggestTop(tree, ctx, rest[0]!);
    throw new UsageError(`unknown command ${rest[0]}${suggestion ? `. Did you mean "hangar ${suggestion}"?` : "; hangar help lists the commands"}`);
  }
  if ("group" in found) {
    const groupHelp = renderGroupHelp(tree, found.group);
    if (found.verb === undefined || found.verb === "-h" || found.verb === "--help") {
      if (help || found.verb) {
        ctx.out(groupHelp);
        return EXIT.ok;
      }
      // A group never acts without its verb.
      ctx.err(groupHelp);
      return EXIT.usage;
    }
    const suggestion = suggestVerb(tree, ctx, found.group, found.verb);
    throw new UsageError(`hangar ${found.group} has no verb ${found.verb}${suggestion ? `. Did you mean "hangar ${found.group} ${suggestion}"?` : ""}`, groupHelp);
  }
  const { command, rest: args } = found;
  if (help || wantsHelp(args)) {
    ctx.out(command.usage);
    return EXIT.ok;
  }
  return command.run(args, ctx);
}

const nextStep = (error: unknown): string | undefined => {
  if (!(error instanceof HangarError)) return undefined;
  if (error.code === "unauthorized" && !/hangar (login|instance)|broker credential/.test(error.message)) return "hangar login, to sign in again";
  if (error.code === "backend_unavailable" && /cannot reach the Hangar instance/.test(error.message)) return "hangar instance list, to check the URL; or try again shortly";
  if (error.code === "not_found" && /^environment \S+ not found$/.test(error.message)) return "hangar list --all, to see yours and the ones that can be brought back";
  const taken = /^you already have an environment named (\S+)$/.exec(error.message);
  if (error.code === "conflict" && taken) return `another name, or hangar status ${taken[1]} to see the one you have`;
  return undefined;
};

/** Run the CLI; returns the exit code. Errors are rendered on stderr, never thrown. */
export async function run(tree: Tree, argv: string[], ctx: Ctx): Promise<number> {
  const asJson = splitDashDash(argv).before.includes("--json");
  // --json is for scripts: nothing asks a question then (section 2).
  ctx.json = asJson;
  try {
    return await dispatch(tree, argv, ctx);
  } catch (error) {
    if (error instanceof NotAvailable) {
      // Not one of the API's error codes: the CLI has no backend to ask yet.
      ctx.err(asJson ? `${JSON.stringify({ error: { code: "not_available", message: error.message, retryable: false } })}\n` : `error: ${error.message}\n`);
      return EXIT.failure;
    }
    // Under --json every failure is one JSON object on stderr, a usage error too (exit 2 tells them apart).
    if (asJson && error instanceof UsageError) ctx.err(`${JSON.stringify({ error: { code: "usage", message: error.message, retryable: false } })}\n`);
    else if (asJson) ctx.err(`${JSON.stringify({ error: HangarError.wrap(error).toBody() })}\n`);
    else {
      ctx.err(renderError(error));
      const step = nextStep(error);
      if (step) ctx.err(`next: ${step}\n`);
    }
    return exitCode(error);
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

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export function processCtx(): Ctx {
  return {
    env: process.env,
    cwd: process.cwd(),
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
    isTTY: process.stderr.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
    readStdin: () => text(process.stdin),
    promptSecret,
    prompt,
  };
}
