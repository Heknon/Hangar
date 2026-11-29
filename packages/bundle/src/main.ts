/**
 * The bundle's one program, compiled with `bun build --compile` into `platform/linux-<arch>/hangar`, so an
 * environment needs no Node or Bun of its own. The bin/ wrappers pick the binary for the machine and name the
 * command: `init` (hangar-init), `pkg` (hangar-pkg), `zone` (hangar-zone), `control` (the control runtime) and
 * `echo-server` (the echo runtime).
 * Each command's module is loaded only when it runs: init starts on import.
 */
import { restoreImageEnv } from "./image-env.ts";

// Bun has read its own variables by now; what the program starts gets the image's back.
restoreImageEnv(process.env);
const [command, ...args] = process.argv.slice(2);
const USAGE = "usage: hangar init | pkg <command> | zone <command> | control | echo-server";

const exit = (name: string) => [
  (code: number) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
] as const;

switch (command) {
  case "init":
    await import("./init.ts");
    break;
  case "pkg": {
    const { main } = await import("./pkg/cli.ts");
    main(args, { out: (text) => process.stdout.write(`${text}\n`), err: (text) => process.stderr.write(`${text}\n`) }).then(...exit("hangar-pkg"));
    break;
  }
  case "zone": {
    const { main } = await import("./zone-cli.ts");
    main(args).then(...exit("hangar-zone"));
    break;
  }
  case "echo-server":
    await import("./echo-server.ts");
    break;
  case "control": {
    const { serveControl } = await import("./control/serve.ts");
    serveControl();
    break;
  }
  default:
    process.stderr.write(`${command ? `unknown command ${command}\n` : ""}${USAGE}\n`);
    process.exit(2);
}
