import { durationMs, HangarError, type ControlExit, type RunEvent } from "@hangar/protocol";
import { parse, splitDashDash, positionals } from "../args.ts";
import { clientFor, environments } from "../api.ts";
import type { Command } from "../registry.ts";
import { envArg } from "./common.ts";
import { UsageError, type Ctx } from "../io.ts";
import { openSession, writeOut } from "./control.ts";

export const runUsage = `usage: hangar run [<env>] [options] -- <command…>

Run one command in the environment, as its user, and exit with the command's
own exit code. Output streams as it comes, stdout and stderr apart. Input
piped in reaches the command; Ctrl-C sends it SIGINT (twice: hang up, leave).

  --cwd <dir>        where it runs: absolute, or from the workspace (default)
  --env NAME=value   a variable for the command; repeat for more
  --timeout <time>   stop it after 90 (seconds), 90s, 10m or 2h; says so
  --json             each output chunk and the exit as JSON lines, as the
                     API's POST :run gives them

Example: hangar run my-app -- npm test
`;

/** Seconds from `90`, `90s`, `10m`, `2h` or `1d`. */
export function parseTimeout(value: string): number {
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^\d+[smhd]$/.test(value)) return durationMs(value) / 1000;
  throw new UsageError(`--timeout takes seconds or a time like 90s, 10m or 2h, not ${value}`, runUsage);
}

function parseEnv(pairs: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.slice(0, eq))) throw new UsageError(`--env takes NAME=value, not ${pair}`, runUsage);
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return env;
}

export async function run(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { before, after } = splitDashDash(argv);
  const { values, positionals: rest } = parse(before, { cwd: { type: "string" }, env: { type: "string", multiple: true }, timeout: { type: "string" }, json: { type: "boolean" } }, runUsage);
  const [given] = positionals(rest, ["env"], runUsage, 1);
  if (!after?.length) throw new UsageError("missing the command: put it after --", runUsage);
  const env = await envArg(ctx, given, runUsage, environments(client));
  const timeout = values.timeout === undefined ? undefined : parseTimeout(values.timeout);
  const vars = parseEnv(values.env ?? []);
  const json = values.json === true;
  const stdin = process.stdin;
  const line = (event: RunEvent) => ctx.out(`${JSON.stringify(event)}\n`);

  let exit: ControlExit | undefined;
  let failure: HangarError | undefined;
  // Whoever reads our output went away (`| head`): hang up, as a pipe would.
  let readerGone = false;
  const write = (stream: NodeJS.WriteStream, data: Uint8Array) => writeOut(stream, data, () => ((readerGone = true), connection.close()));
  const connection = await openSession(client, env!, { type: "run", argv: after, ...(values.cwd ? { cwd: values.cwd } : {}), ...(Object.keys(vars).length ? { env: vars } : {}), ...(timeout ? { timeout } : {}) }, {
    stdout: (data) => (json ? line({ channel: "stdout", data: Buffer.from(data).toString("base64") }) : write(process.stdout, data)),
    stderr: (data) => (json ? line({ channel: "stderr", data: Buffer.from(data).toString("base64") }) : write(process.stderr, data)),
    exit: (value) => (exit = value),
    error: (error) => (failure = error),
  });

  // Piped input goes to the command; a terminal's stays here (the command gets an empty stdin).
  const feed = !ctx.stdinIsTTY;
  const onData = (chunk: Buffer) => {
    connection.write(chunk);
    if (connection.buffered > 4 << 20) {
      stdin.pause();
      const wait = setInterval(() => connection.buffered < 1 << 20 && (clearInterval(wait), stdin.resume()), 20);
    }
  };
  const onEnd = () => connection.closeStdin();
  if (feed) {
    stdin.on("data", onData);
    stdin.once("end", onEnd);
  } else connection.closeStdin();

  let interrupted = 0;
  const onInt = () => {
    interrupted++;
    if (interrupted === 1) return connection.signal("INT");
    ctx.err("\nhangar: hanging up; the command gets SIGHUP\n");
    connection.close();
  };
  const onTerm = () => connection.signal("TERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    await connection.closed;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (feed) {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.pause();
    }
  }
  if (exit) {
    if (json) line({ channel: "exit", ...exit });
    else if (exit.timedOut) ctx.err(`hangar: the command ran past its timeout (${values.timeout}) and was stopped\n`);
    return exit.code;
  }
  if (interrupted > 1) return 130;
  if (readerGone) return 141;
  throw failure ?? new HangarError("backend_unavailable", `the connection to ${env} closed before the command finished`);
}

export const runCommand: Command = { path: ["run"], args: "[<env>] -- <command…>", section: "Work inside", summary: "run one command and exit with its code", usage: runUsage, run };
