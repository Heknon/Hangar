import { join } from "node:path";

export function bundlePaths(env: NodeJS.ProcessEnv = process.env) {
  const run = env.HANGAR_RUN_DIR ?? "/run/hangar";
  const home = env.HANGAR_HOME ?? "/opt/hangar";
  return {
    run,
    home,
    inputs: env.HANGAR_INPUTS ?? join(run, "inputs.json"),
    secrets: join(run, "secrets"),
    logs: join(run, "logs"),
    activity: join(run, "activity"),
    /** The control runtime's own files, owned by remoteUser: the name a rename pushed (`name`). */
    control: join(run, "control"),
    /** Environment networks, owned by remoteUser: the control runtime's Noise key and the peers' names (`hosts`, HANGAR_PEERS). */
    network: join(run, "network"),
    /** The workload identity token the control runtime keeps fresh (`token`, HANGAR_IDENTITY_TOKEN_FILE), owned by remoteUser. */
    identity: join(run, "identity"),
    report: join(run, "bootstrap.json"),
    materialized: join(run, "materialized.json"),
    tmp: join(run, "tmp"),
    /** The forge credential agent's tmpfs files: gh and glab config, git's token file. */
    forge: join(run, "forge"),
    runtimes: join(home, "runtimes"),
    toolsBin: join(home, "tools", "bin"),
    gitHelper: join(home, "bin", "git-credential-hangar"),
    /** The environment's broker credential, readable by remoteUser: hangar zone uses it. Rewritten every start. */
    access: join(run, "hangar-access.json"),
  };
}
export type BundlePaths = ReturnType<typeof bundlePaths>;
