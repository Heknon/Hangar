import { PROTOCOL, type Capabilities } from "@islet/protocol";
import { awsProvider } from "@islet/provider-aws";
import { dockerProvider } from "@islet/provider-docker";
import { hetznerProvider } from "@islet/provider-hetzner";
import { kubernetesProvider } from "@islet/provider-kubernetes";
import { sshProvider } from "@islet/provider-ssh";
import { BUILT_IN_KINDS } from "../../broker/src/broker/provider-kinds.ts";

/**
 * What each built-in provider supports, for the landing page and the providers overview: read from the providers
 * themselves (each one's `capabilities`, made with a minimal configuration and never connected) and from the
 * broker's provider kinds (the label and description the console's wizard shows). Nothing here is copied by hand,
 * so the page changes when a provider does.
 */

export interface ProviderRow {
  name: string;
  label: string;
  /** What it runs environments on: the kind's own description, or the provider's for docker and ssh. */
  description: string;
  /** Who adds it: anyone with an account (a kind), or the operator in broker.yaml. */
  addedBy: "anyone" | "operator";
  pauses: { level: string; label: string; survives: string; billing: string; isDefault: boolean }[];
  diskSnapshots: boolean;
  forkMethods: string[];
  capacity: string[];
  prices: string[];
  arch: string[];
}

/** Docker and SSH are set up by the operator (no kind in the wizard), so their one line lives with them here. */
const OPERATOR_PROVIDERS: Record<string, { label: string; description: string }> = {
  docker: { label: "Docker", description: "Containers on one Docker host: the machine the broker runs on (islet server start --local), or any host whose Docker socket it can reach." },
  ssh: { label: "SSH hosts", description: "Your own Linux machines over SSH, each running Docker or Podman. Islet picks a host with room and runs environments as containers there." },
};

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as never;

/** The capabilities verb's request: it has no fields of its own. */
const REQUEST = { protocol: PROTOCOL };

async function capabilitiesOf(name: string): Promise<Capabilities> {
  switch (name) {
    case "docker":
      // A host that does not answer leaves the architecture unknown; the rest does not depend on it.
      return (await dockerProvider({}, { logger: silent }).capabilities(REQUEST)) as Capabilities;
    case "ssh":
      return (await sshProvider({ hosts: [{ name: "a", address: "a.example", user: "islet", publishHost: "a.example" }], knownHostsFile: "/dev/null", bundleImage: "islet-bundle" }, { logger: silent } as never).capabilities(REQUEST)) as Capabilities;
    case "kubernetes":
      return (await kubernetesProvider({ config: { kubeconfig: "/dev/null", namespace: "islet", bundleImage: "islet-bundle" } } as never).capabilities(REQUEST)) as Capabilities;
    case "aws":
      return (await awsProvider({ region: "eu-central-1", instanceProfile: "islet", bundleImage: "islet-bundle" }, { tagKey: "the-site-build-only-reads-caps", logger: silent }).capabilities(REQUEST)) as Capabilities;
    case "hetzner":
      return (await hetznerProvider({ allowFrom: ["192.0.2.1/32"], bundleImage: "islet-bundle" }, { token: "site", key: "the-site-build-only-reads-caps", logger: silent }).capabilities(REQUEST)) as Capabilities;
    default:
      throw new Error(`no provider ${name}`);
  }
}

const KIND_OF: Record<string, string> = { kubernetes: "kubernetes", aws: "aws", hetzner: "hetzner" };
export const PROVIDER_ORDER = ["docker", "ssh", "kubernetes", "aws", "hetzner"] as const;

export async function providerRows(): Promise<ProviderRow[]> {
  const rows: ProviderRow[] = [];
  for (const name of PROVIDER_ORDER) {
    const caps = await capabilitiesOf(name);
    const kind = BUILT_IN_KINDS.find((k) => k.view.kind === KIND_OF[name])?.view;
    const own = OPERATOR_PROVIDERS[name];
    rows.push({
      name,
      label: kind?.label ?? own!.label,
      description: kind?.description ?? own!.description,
      addedBy: kind ? "anyone" : "operator",
      pauses: (caps.pause ?? []).map((p) => ({ level: p.level, label: p.label, survives: p.survives, billing: p.billing, isDefault: !!p.default })),
      diskSnapshots: !!caps.snapshots?.disk,
      forkMethods: caps.fork?.methods ?? [],
      capacity: caps.placement?.capacity ?? ["on-demand"],
      prices: caps.estimate?.sources ?? [],
      arch: caps.placement?.arch ?? [],
    });
  }
  return rows;
}

/** OpenShift: the kubernetes provider under the restricted security context, as its own kind. */
export function openshiftNote(): string {
  return BUILT_IN_KINDS.find((k) => k.view.kind === "openshift")!.view.description;
}

const SURVIVES: Record<string, string> = { disk: "the disk", memory: "memory and disk", snapshot: "a light snapshot" };
const BILLED: Record<string, string> = { none: "nothing", storage: "storage", compute: "compute" };

/** The providers overview's table (docs/providers/index.md's `{{providers}}`), as Markdown. */
export function providersMarkdown(rows: ProviderRow[]): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const lines = [
    "| Provider | What it runs on | Added by | Pause levels (what a resume gets back; what is billed while paused) | Fork copies | Capacity | Prices |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const p of rows) {
    const pauses = p.pauses.map((x) => `${x.label} (${SURVIVES[x.survives] ?? x.survives}; ${BILLED[x.billing] ?? x.billing})`).join(", ");
    const fork = p.forkMethods.length ? `The whole disk (${p.forkMethods.join(", ")})` : "Files, uncommitted work and agent history";
    const prices = p.prices.length ? p.prices.join(", ") : "A rate card, if the operator sets one";
    lines.push(`| [${p.label}](${p.name}.md) | ${cell(p.description)} | ${p.addedBy === "anyone" ? "Anyone, when allowed" : "The operator"} | ${pauses} | ${fork} | ${p.capacity.join(", ")} | ${prices} |`);
  }
  return lines.join("\n");
}
