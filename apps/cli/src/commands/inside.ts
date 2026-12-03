import { UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";

/**
 * Commands that work inside an environment: zones, packages, and the container's entrypoint. They run the
 * bundle's own code (packages/bundle), loaded only when they run. Zone and package commands print JSON for
 * agents (zone always; package with --json).
 */

const zone = (verb: string, args: string, summary: string, body: string): Command => {
  const usage = `usage: hangar zone ${verb}${args ? ` ${args}` : ""}\n\n${body}`;
  return {
    path: ["zone", verb],
    args,
    summary,
    section: "Inside an environment",
    inside: true,
    usage,
    run: async (argv, ctx) => {
      const { main } = await import("@hangar/bundle/zone");
      try {
        return await main([verb, ...argv], { out: ctx.out, err: ctx.err });
      } catch (error) {
        // The zone verbs' own argument errors, and parseArgs's, are usage errors here (exit 2).
        const code = (error as { code?: unknown }).code;
        if (error instanceof Error && (error.name === "UsageError" || (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")))) throw new UsageError(error.message, usage);
        throw error;
      }
    },
  };
};

const ZONE_NOTE = "Prints JSON. Zones are extra places to deploy into, test against or spread\nacross; Hangar removes what you deployed when the app or the zone goes.\n";

const zoneCommands: Command[] = [
  zone("kinds", "", "the kinds of zone you may ask for", `The kinds of zone this environment may ask for, their units and options.\n\n${ZONE_NOTE}`),
  zone(
    "request",
    "--reason <text> [options]",
    "ask for a zone",
    `Ask for a zone: a namespace, a compose network, VMs or devices (see hangar
zone kinds). Within policy's limits it is granted at once; beyond them it
waits for an approver, who reads --reason.

  --reason <text>         why, for an approver (required)
  --kind <kind>           the kind of zone (hangar zone kinds lists them)
  --cpus <n>              CPUs
  --memory <size>         memory, e.g. 8gb
  --pods <n>              pods (namespace zones)
  --unit <name=n>         another unit the kind counts (repeatable)
  --option <name=value>   an option the kind takes (repeatable)
  --namespace <ns>        a fixed namespace policy allows
  --duration <time>       how long it is needed, e.g. 30h: approved up front

${ZONE_NOTE}`,
  ),
  zone("list", "", "this environment's zones", `This environment's zones, as a JSON array (kinds and apps print one too).\n\n${ZONE_NOTE}`),
  zone("get", "<zone>", "one zone: state, checkpoint, approvals", `One zone: its state, checkpoint and pending approvals.\n\n${ZONE_NOTE}`),
  zone("wait", "<zone> [--timeout 15m]", "wait until it is ready or denied", `Wait until the zone is ready, denied or released. Exits 0 when ready, 1 when\ndenied, released or failed, 3 when the timeout passes.\n\n${ZONE_NOTE}`),
  zone(
    "deploy",
    "<zone> <app> --file <file>",
    "deploy an app into a zone",
    `Deploy (create or update) an app: Kubernetes manifests for a namespace zone,
a compose file for a compose zone. --file - reads stdin, so
helm template ./chart | hangar zone deploy <zone> <app> --file - works.
Objects a redeploy no longer lists are removed.

${ZONE_NOTE}`,
  ),
  zone("apps", "<zone>", "the zone's apps and their objects", `The zone's apps, and the state of each object.\n\n${ZONE_NOTE}`),
  zone("logs", "<zone> <app> [--tail 200]", "an app's logs", "An app's logs, the last --tail lines of each source. --json prints the\nAPI's { sources: [{ source, lines }] }.\n"),
  zone("remove", "<zone> <app>", "remove an app: exactly what was deployed", `Remove an app: exactly the objects Hangar deployed for it.\n\n${ZONE_NOTE}`),
  zone(
    "connect",
    "<zone> [--out <dir>]",
    "credentials and variables to reach a zone",
    `How to reach the zone: writes its kubeconfig, keys or other files under
--out (default ~/.hangar/zones/<zone>) and prints the variables to export.
They can read, follow logs, exec and port-forward, not write. They expire:
run it again for fresh ones.

${ZONE_NOTE}`,
  ),
  zone("resize", "<zone> --cpus <n> --memory <size> --reason <text>", "ask for a different size", `Ask for a different size, with a reason for an approver.\n\n${ZONE_NOTE}`),
  zone(
    "extend",
    "<zone> --by <time> --reason <text>",
    "answer the lifetime checkpoint",
    `Answer the zone's lifetime checkpoint, or move it ahead (--by 4h). A zone in
state checkpoint is released unless it is extended by checkpoint.respondBy.

${ZONE_NOTE}`,
  ),
  zone("touch", "<zone> [--for 2h]", "keep it after this environment goes idle", `Keep the zone after this environment goes idle, for unattended jobs.\n\n${ZONE_NOTE}`),
  zone("release", "<zone>", "give the zone back", `Give the zone back: every app in it is removed first.\n\n${ZONE_NOTE}`),
];

const pkg = (verb: string, args: string, summary: string, body: string, extra: Partial<Command> = {}): Command => ({
  path: ["package", verb],
  args,
  summary,
  section: "Inside an environment",
  inside: true,
  usage: `usage: hangar package ${verb}${args ? ` ${args}` : ""}\n\n${body}`,
  run: async (argv: string[], ctx: Ctx) => {
    const { main } = await import("@hangar/bundle/pkg");
    return main([verb, ...argv], { out: (text) => ctx.out(`${text}\n`), err: (text) => ctx.err(`${text}\n`) });
  },
  ...extra,
});

const PKG_NOTE = "Packages come from Artifactory, the only package source in this environment.\nAdd --json for JSON.\n";

const packageCommands: Command[] = [
  pkg("find", "<ecosystem> <name> [<version>]", "find a package in every repository", `Find a package: in the default repository first, then in every repository of\nthat type, with the command that installs it from where it is.\n\n${PKG_NOTE}`),
  pkg("setup", "<ecosystem|all>", "write or repair the tools' configs", `Write or repair the package tools' configs (npm, pip, uv, maven, go, apt, ...)\nfor Artifactory. Run it when a tool can't reach an index, or after you\ninstalled one. apt and rpm need sudo.\n\n${PKG_NOTE}`),
  pkg("doctor", "", "what is set up, and how to fix the rest", `What is set up, and how to fix what isn't; and where each tool came from.\n\n${PKG_NOTE}`),
  pkg("install", "<apt|rpm> <package>... --repo <repository>", "an OS package from another repository", `Install an OS package from a repository that isn't this environment's source,\nfor this one install. Needs sudo: sudo hangar package install apt jq --repo r\n\n${PKG_NOTE}`),
  pkg("search", "<ecosystem> <query>", "package names across repositories", `Package names matching <query> in every repository of that type.\n\n${PKG_NOTE}`),
  pkg("tags", "<image>", "an image's tags in every docker repository", `An image's tags in every docker repository.\n\n${PKG_NOTE}`),
  pkg("repos", "[<ecosystem>]", "repositories, and each ecosystem's default", `The repositories, with each ecosystem's default.\n\n${PKG_NOTE}`),
  pkg("mcp", "", "the same, as MCP tools over stdio", "Serve find, search, tags, repos, setup and doctor as MCP tools over stdio.\nAgents in this environment have it already.\n"),
  // The sudo wrappers' entry: `apt-get`/`dnf` under sudo, checked before the real one runs.
  pkg("os", "<manager> <args...>", "check an OS package manager's arguments", "Used by the sudo wrappers for apt-get and dnf.\n", { hidden: true }),
];

const environmentCommands: Command[] = [
  {
    path: ["environment", "boot"],
    summary: "the environment's entrypoint",
    section: "Inside an environment",
    hidden: true,
    usage: "usage: hangar environment boot\n\nThe environment's entrypoint: bootstraps it, then runs and watches its\nruntimes. Providers start it; people never need to.\n",
    run: async () => {
      // Starts on import, and keeps the process until it stops on a signal.
      await import("@hangar/bundle/init");
      return 0;
    },
  },
  {
    path: ["environment", "control"],
    summary: "the control runtime: shell, run and ssh",
    section: "Inside an environment",
    hidden: true,
    usage: "usage: hangar environment control\n\nThe control runtime, which hangar shell, run and ssh reach through the gateway.\nThe environment starts it; people never need to.\n",
    run: async () => {
      // Starts on import, and keeps the process until it stops on a signal.
      await import("@hangar/bundle/control");
      return 0;
    },
  },
  {
    path: ["environment", "echo"],
    summary: "the echo runtime, for tests",
    section: "Inside an environment",
    hidden: true,
    usage: "usage: hangar environment echo\n\nAn HTTP and WebSocket echo server: the echo runtime, for end-to-end tests.\n",
    run: async () => {
      await import("@hangar/bundle/echo-server");
      return 0;
    },
  },
];

/** `hangar network hosts` and `hangar identity token` (next.md section 19), run by the bundle's own code. */
const networkInside = (path: [string, string], verb: string, args: string, summary: string, body: string): Command => {
  const usage = `usage: hangar ${path.join(" ")}${args ? ` ${args}` : ""}\n\n${body}`;
  return {
    path,
    args,
    summary,
    section: "Inside an environment",
    inside: true,
    usage,
    run: async (argv, ctx) => {
      const { main } = await import("@hangar/bundle/network");
      try {
        return await main([verb, ...argv], { out: ctx.out, err: ctx.err, env: ctx.env });
      } catch (error) {
        if (error instanceof Error && error.name === "UsageError") throw new UsageError(error.message, usage);
        throw error;
      }
    },
  };
};

const networkInsideCommands: Command[] = [
  networkInside(
    ["network", "hosts"],
    "hosts",
    "[--json]",
    "peer names and addresses in this environment's networks",
    `The names and addresses of this environment's network peers, as /etc/hosts
lines (also in the file HANGAR_PEERS names). Where the environment cannot
write /etc/hosts (a restricted platform), resolve names from here.
`,
  ),
  networkInside(
    ["identity", "token"],
    "token",
    "[--audience <aud>] [--json]",
    "a workload identity token for this environment",
    `Print a workload identity token for this environment: an OIDC token from
Hangar's issuer that a cloud trusts to assume a role, with no stored keys.
Its subject is env:<owner>/<envId>, the same on any provider and after a
rename; its env_name claim is the environment's name now.

  --audience <aud>   the audience the cloud expects (sts.amazonaws.com, a GCP
                     workload identity provider, api://AzureADTokenExchange);
                     default hangar, whose token is also kept fresh in the
                     file HANGAR_IDENTITY_TOKEN_FILE names
  --json             the token, its audience and when it expires
`,
  ),
];

export const insideGroups = {
  zone: "places to deploy into and test against",
  package: "packages from Artifactory",
  identity: "workload identity for this environment",
};

export const insideCommands: Command[] = [
  ...zoneCommands,
  ...packageCommands,
  ...networkInsideCommands,
  ...environmentCommands,
];
