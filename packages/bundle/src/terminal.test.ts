import { spawnSync } from "node:child_process";
import { describe, expect, it } from "bun:test";

/**
 * What `hangar shell` (phase 2) needs from the runtime the bundle's program is compiled with: a PTY for the
 * user's shell, sized and resized from the client's window, Ctrl-C reaching the foreground job as SIGINT, and
 * the shell's own exit status. Bun's Terminal gives the first and the last. It does not make the PTY the
 * child's controlling terminal, so on its own the shell has no job control and Ctrl-C is only a byte; started
 * through `setsid -c` it gets one (util-linux and busybox both take `-c`; busybox has no `--ctty`). These tests
 * hold both facts, so a Bun that starts giving the child a controlling terminal shows up here.
 */

const decoder = new TextDecoder();
const hasSetsid = spawnSync("setsid", ["--help"], { stdio: "ignore" }).status === 0;

async function shell(argv: string[], script: (terminal: Bun.Terminal, seen: () => string) => Promise<void>) {
  let output = "";
  const terminal = new Bun.Terminal({ cols: 80, rows: 24, data: (_, data) => (output += decoder.decode(data)) });
  const proc = Bun.spawn(argv, { terminal, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PS1: "$ ", TERM: "xterm-256color" } });
  try {
    await script(terminal, () => output);
    return { code: await proc.exited, output };
  } finally {
    terminal.close();
  }
}

async function until(seen: () => string, pattern: RegExp, what: string) {
  const deadline = Date.now() + 10_000;
  while (!pattern.test(seen())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(seen())}`);
    await Bun.sleep(20);
  }
}

describe("Bun's terminal, for an interactive shell", () => {
  it("gives the shell a tty of the size asked for, follows a resize, and passes the shell's exit status back", async () => {
    const { code } = await shell(["/bin/sh", "-i"], async (terminal, seen) => {
      terminal.write("tty; stty size\n");
      await until(seen, /\/dev\/pts\/\d+[\s\S]*24 80/, "the tty and its first size");
      terminal.resize(132, 40);
      terminal.write("stty size\n");
      await until(seen, /40 132/, "the new size");
      terminal.write("exit 7\n");
    });
    expect(code).toBe(7);
  }, 20_000);

  it("does not make the PTY the shell's controlling terminal on its own", async () => {
    const { output } = await shell(["/bin/sh", "-i"], async (terminal, seen) => {
      terminal.write("ps -o tty= -p $$; exit\n");
      await until(seen, /\?\s/, "ps naming no controlling terminal");
    });
    expect(output).toMatch(/job control turned off|no job control/);
  }, 20_000);

  it.skipIf(!hasSetsid)("started through setsid -c, delivers Ctrl-C to the foreground job and keeps the shell", async () => {
    const { code, output } = await shell(["setsid", "-c", "/bin/sh", "-i"], async (terminal, seen) => {
      terminal.write("ps -o tty= -p $$\n");
      await until(seen, /pts\/\d+/, "the PTY as the controlling terminal");
      terminal.write("sleep 30; echo slept\n");
      await Bun.sleep(300);
      const sent = Date.now();
      terminal.write("\x03");
      terminal.write("echo alive\n");
      await until(seen, /(\$ |\n)alive\r\n/, "the shell after Ctrl-C");
      expect(Date.now() - sent).toBeLessThan(5000);
      terminal.write("exit 3\n");
    });
    expect(output).not.toContain("\nslept");
    expect(code).toBe(3);
  }, 20_000);
});
