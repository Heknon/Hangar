import { HangarError, type ControlExit } from "@hangar/protocol";
import type { ControlConnection } from "@hangar/core";
import { parse, positionals } from "../args.ts";
import { clientFor, environments } from "../api.ts";
import type { Command } from "../registry.ts";
import { envArg } from "./common.ts";
import { UsageError, type Ctx } from "../io.ts";
import { openSession } from "./control.ts";

export const shellUsage = `usage: hangar shell [<env>]

Open a login shell in the environment, as its user, in the workspace. Job
control and Ctrl-C work as in a local terminal. If the connection drops (a
laptop sleeps, a network changes), it reconnects to the same shell on its own
and shows what you missed, for up to 10 minutes. Leave with exit or Ctrl-D.

To run one command without a terminal: hangar run <env> -- <command…>
`;

const BACKOFF_MS = [250, 500, 1000, 2000, 4000, 5000];

/** Drops come in runs while a connection is behind: one line per run, with the total, not one per drop. */
export function coalesce(write: (total: number) => void, quietMs = 500) {
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    if (total) write(total);
    total = 0;
  };
  return {
    add(bytes: number) {
      total += bytes;
      clearTimeout(timer);
      timer = setTimeout(flush, quietMs);
    },
    flush: () => (clearTimeout(timer), flush()),
  };
}

export async function shell(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, shellUsage);
  if (values.json) throw new UsageError("hangar shell is a terminal session and has no JSON output; for a script, use hangar run <env> --json -- <command…>", shellUsage);
  const [given] = positionals(rest, ["env"], shellUsage, 1);
  const env = await envArg(ctx, given, shellUsage, environments(client));
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) throw new UsageError(`hangar shell needs a terminal; to run one command, use hangar run ${env} -- <command…>`, shellUsage);
  const size = () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 });

  let session: string | undefined;
  let received = 0;
  let reattachMs = 10 * 60_000;
  let exit: ControlExit | undefined;
  let connection: ControlConnection | undefined;
  /** The last attempt got the shell back, so a later drop starts its own wait. */
  let reattached = false;
  const dropNotice = coalesce((total) => stdout.write(`\r\n[hangar: ${total} bytes of output were dropped: this connection fell behind]\r\n`));

  /** One connection: resolves with why it ended (exit, a refusal, or a drop worth reconnecting after). */
  const attach = async (): Promise<{ error?: HangarError }> => {
    let error: HangarError | undefined;
    const current = await openSession(client, env!, { type: "shell", ...size(), ...(session ? { session, offset: received } : {}) }, {
      opened: (message) => {
        if (session) {
          reattached = true;
          ctx.err(`\r\x1b[2Khangar: reconnected to ${env}\r\n`);
        }
        session = message.session ?? session;
        if (message.truncated) stdout.write("\r\n[hangar: some output from while you were away no longer fits the buffer]\r\n");
        received = message.offset ?? received;
        if (message.reattachSeconds) reattachMs = message.reattachSeconds * 1000;
      },
      stdout: (data) => {
        received += data.length;
        stdout.write(data);
      },
      dropped: (message) => {
        received = message.offset;
        dropNotice.add(message.offset - message.from);
      },
      exit: (value) => (exit = value),
      error: (value) => (error = value),
    });
    connection = current;
    await current.closed;
    connection = undefined;
    return error ? { error } : {};
  };

  const onData = (chunk: Buffer) => connection?.write(chunk);
  const onResize = () => connection?.resize(size().cols, size().rows);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on("data", onData);
  stdout.on("resize", onResize);
  let lostSince: number | undefined;
  let attempt = 0;
  try {
    for (;;) {
      let error: HangarError | undefined;
      try {
        // Each attempt asks for a fresh token: the last one may have expired while away.
        ({ error } = await attach());
      } catch (cause) {
        // The broker could not hand out a token (unreachable, or the environment is restarting).
        error = HangarError.wrap(cause);
        if (!session || !["backend_unavailable", "conflict"].includes(error.code)) throw error;
        error = new HangarError("backend_unavailable", error.message);
      }
      if (exit) return exit.code;
      // Gone for good: refused, the shell ended, or another client took it. Only a dropped connection is worth another try.
      // The shell would not take more input: its connection went, the shell did not. Say so, and come back to it.
      if (session && error?.code === "quota_exceeded") {
        ctx.err(`\r\nhangar: ${error.message}; input sent since was not delivered. Reattaching to the same shell (Ctrl-C reaches it)\r\n`);
        error = new HangarError("backend_unavailable", error.message);
      }
      if (!session || !error || error.code !== "backend_unavailable") throw error ?? new HangarError("backend_unavailable", `the shell in ${env} closed without an exit code`);
      if (reattached) {
        lostSince = undefined;
        attempt = 0;
        reattached = false;
      }
      lostSince ??= Date.now();
      const waited = Math.round((Date.now() - lostSince) / 1000);
      if (Date.now() - lostSince > reattachMs) throw new HangarError("backend_unavailable", `could not reach ${env} again within ${Math.round(reattachMs / 60_000)} minutes, so that shell is gone; hangar shell ${env} opens a new one`);
      ctx.err(`\r\x1b[2Khangar: connection lost; reconnecting to ${env}${waited >= 3 ? ` (${waited}s)` : ""}…`);
      await Bun.sleep(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]!);
    }
  } finally {
    dropNotice.flush();
    stdin.off("data", onData);
    stdout.off("resize", onResize);
    stdin.setRawMode(false);
    stdin.pause();
  }
}

export const shellCommand: Command = { path: ["shell"], args: "[<env>]", section: "Work inside", summary: "a login shell in the environment; reconnects on its own", usage: shellUsage, run: shell };
