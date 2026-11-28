import { main } from "./cli.ts";

main(process.argv.slice(2), { out: (text) => process.stdout.write(`${text}\n`), err: (text) => process.stderr.write(`${text}\n`) }).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`hangar-pkg: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
