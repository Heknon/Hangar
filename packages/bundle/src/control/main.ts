import { CONTROL_PORT } from "@hangar/protocol";
import type { JWK } from "jose";
import { bundlePaths } from "../paths.ts";
import { readFileSync } from "node:fs";
import { startNetworkAgent, type BrokerAccess } from "./network.ts";
import { assertionVerifier, startControl } from "./server.ts";
import { loginShell, onPath } from "./shell.ts";

/**
 * `hangar control`: the control runtime, started by bootstrap like any runtime (as the environment's user,
 * with HANGAR_ACTIVITY_FILE, the identity variables and PORT). Its own lines go to its runtime log.
 */

const log = (line: string) => process.stdout.write(`${line}\n`);
const env = process.env;
const issuer = env.HANGAR_ASSERTION_ISSUER;
const envId = env.HANGAR_ENV_ID;
if (!issuer || !envId) {
  // Without a broker there is no gateway to come through, so nothing could connect.
  log("hangar: the control runtime needs the broker's assertion settings (HANGAR_ASSERTION_ISSUER, HANGAR_ENV_ID); it accepts no connections without them");
}
let keys: JWK[] | undefined;
try {
  keys = env.HANGAR_ASSERTION_KEYS ? (JSON.parse(env.HANGAR_ASSERTION_KEYS) as JWK[]) : undefined;
} catch {
  log("hangar: HANGAR_ASSERTION_KEYS is not JSON; the control runtime asks the broker's JWKS instead");
}
const verify =
  issuer && envId
    ? assertionVerifier({ issuer, audience: envId, jwksUrl: env.HANGAR_ASSERTION_JWKS_URL, keys })
    : async () => {
        throw new Error("no assertion settings");
      };
const setsid = onPath("setsid");
const shell = loginShell();
if (!setsid) log("hangar: setsid is not in this image, so shells have no job control (Ctrl-C reaches the shell, not its job)");

const paths = bundlePaths(env);
// Environment networks and the identity token, with the environment's own broker credential (rewritten each start).
const network = issuer && envId
  ? startNetworkAgent({
      access: () => {
        try {
          return JSON.parse(readFileSync(env.HANGAR_ACCESS_FILE ?? paths.access, "utf8")) as BrokerAccess;
        } catch {
          return undefined;
        }
      },
      stateDir: paths.network,
      systemHosts: "/etc/hosts",
      identityDir: paths.identity,
      log,
    })
  : undefined;

const server = startControl({
  port: Number(env.PORT ?? CONTROL_PORT),
  hostname: env.HOST ?? "0.0.0.0",
  verify,
  env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  cwd: process.cwd(),
  shell,
  setsid,
  activityFile: env.HANGAR_ACTIVITY_FILE,
  stateDir: `${paths.run}/control`,
  peers: network?.directory,
  log,
});
log(`hangar: control listening on port ${server.port}; shells start ${shell}`);

const stop = () => void Promise.all([server.stop(), network?.stop()]).finally(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
