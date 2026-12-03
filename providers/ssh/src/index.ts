import { HangarError, RuntimeManifest, Status, Verbs, type Capabilities, type RuntimeRequest, type Spec } from "@hangar/protocol";
import type { z } from "zod";
import { unmetFields } from "@hangar/core";
import { defineProvider, refuseUnmet, type Provider } from "@hangar/provider-kit";
import { containerName, dockerProvider, LABEL, type Inspect, type Runner } from "@hangar/provider-docker";
import { parseConfig, type SshConfigInput, type SshHost } from "./config.ts";
import { caPublicKey, issueCert, sshRunner } from "./ssh.ts";
import { createLogger, type Logger } from "@hangar/telemetry";

export * from "./config.ts";
export * from "./ssh.ts";

/** The env var the sshd runtime reads the operator's user CA public key from. */
export const USER_CA_ENV = "HANGAR_SSH_USER_CA";

const OUTER_ID = /^env-([a-z0-9]{1,20})-([a-z0-9]{1,32})$/;

/** `env-<hex>` on a host ↔ `env-<host>-<hex>` here; the host in the id routes every later verb. */
export const outerId = (host: string, innerId: string) => `env-${host}-${innerId.replace(/^env-/, "")}`;
export function parseEnvId(envId: string): { host: string; inner: string } | undefined {
  const m = OUTER_ID.exec(envId);
  return m ? { host: m[1]!, inner: `env-${m[2]}` } : undefined;
}

export interface SshProviderOptions {
  /** Runner per host; defaults to running the docker CLI over ssh. Tests pass fakes. */
  runnerFor?: (host: SshHost) => Runner;
  /** Runs ssh-keygen locally. */
  keygen?: Runner;
  /** Defaults to JSON lines on stderr as `hangar-provider-ssh`. */
  logger?: Logger;
}

const parseJson = (text: string | undefined): unknown => {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * A fixed pool of ssh hosts, each running docker or podman. Every host is driven by the docker backend
 * with an ssh runner; this layer only schedules, routes by envId and adds ssh endpoints.
 */
export function sshProvider(configInput: SshConfigInput, options: SshProviderOptions = {}): Provider {
  const config = parseConfig(configInput);
  const logger = options.logger ?? createLogger({ service: "hangar-provider-ssh" });
  const pool = config.hosts.map((host) => {
    const runner = options.runnerFor?.(host) ?? sshRunner(host, config);
    const docker = dockerProvider(
      {
        bin: host.bin,
        namePrefix: config.namePrefix,
        publishHost: host.publishHost,
        networks: config.networks,
        pullPolicy: config.pullPolicy,
        background: config.background,
        ...(config.region ? { region: config.region } : {}),
        ...(config.bundleDir ? { bundleDir: config.bundleDir } : { bundleImage: config.bundleImage }),
      },
      { runner, name: "ssh", logger: logger.child({ host: host.name }), publicId: (inner) => outerId(host.name, inner) },
    );
    return { host, runner, docker };
  });
  type Member = (typeof pool)[number];
  /** Where creates were sent, so a retry during background provisioning goes to the same host. */
  const scheduled = new Map<string, Member>();
  let caPub: Promise<string> | undefined;

  const route = (envId: string) => {
    const parsed = parseEnvId(envId);
    const member = parsed && pool.find((m) => m.host.name === parsed.host);
    if (!parsed || !member) throw new HangarError("not_found", `environment ${envId} not found`);
    return { member, inner: parsed.inner };
  };
  const outer = (member: Member, status: z.input<typeof Status>): Status => ({ ...Status.parse(status), envId: outerId(member.host.name, status.envId) });

  const names = async (member: Member, filters: string[]) => {
    const r = await member.runner(["ps", "-a", ...filters.flatMap((f) => ["--filter", f]), "--format", "{{.Names}}"]);
    if (r.code !== 0) throw new HangarError("backend_unavailable", `${member.host.name}: ${member.host.bin} ps failed: ${r.stderr.trim()}`);
    return r.stdout.split("\n").filter((name) => name.startsWith(`${config.namePrefix}-env-`));
  };

  /** One pass over every host: where the requestId already lives, and how full each host is. */
  const survey = async (owner: string, requestId: string) =>
    Promise.all(
      pool.map(async (member) => {
        const [existing, all] = await Promise.all([
          names(member, [`label=${LABEL.requestId}=${requestId}`, `label=${LABEL.owner}=${owner}`]),
          names(member, [`label=${LABEL.envId}`]),
        ]);
        return { member, existing: existing.length > 0, count: all.length };
      }),
    );

  const inspect = async (member: Member, inner: string): Promise<Inspect> => {
    const r = await member.runner(["inspect", "--type", "container", containerName(config.namePrefix, inner)]);
    const [info] = (parseJson(r.stdout) ?? []) as Inspect[];
    // Only Docker saying so is not_found: a host that did not answer (ssh exits 255) or a daemon that failed is not.
    if (r.code === 0 && info) return info;
    if (r.code === 0 || /no such (object|container)/i.test(r.stderr)) throw new HangarError("not_found", `environment ${inner} not found on ${member.host.name}`);
    throw new HangarError("backend_unavailable", `host ${member.host.name} did not answer for environment ${inner}: ${r.stderr.trim().split("\n").at(-1) ?? `exit ${r.code}`}`);
  };

  /** The env's sshd port (from its runtime manifest) and host key, read in one exec. */
  const sshdFacts = async (member: Member, name: string) => {
    const script = 'cat /opt/hangar/runtimes/sshd/runtime.json 2>/dev/null; echo; echo "--- hostkey"; cat /etc/ssh/ssh_host_ed25519_key.pub';
    const r = await member.runner(["exec", name, "sh", "-c", script], { timeoutMs: 15_000 });
    const [manifestText, keyText = ""] = r.stdout.split("--- hostkey\n");
    const manifest = RuntimeManifest.safeParse(parseJson(manifestText?.trim() || undefined));
    const hostKey = keyText.trim().split(/\s+/).slice(0, 2).join(" ");
    if (r.code !== 0 || !hostKey.startsWith("ssh-")) throw new HangarError("internal", `cannot read the sshd host key of ${name}: ${r.stderr.trim()}`);
    return { port: manifest.success && manifest.data.port ? manifest.data.port : 2222, hostKey };
  };

  /** What each host says it can do; a host that cannot answer is left out, as it is of scheduling. */
  const hostCapabilities = async () => {
    const answers = await Promise.allSettled(pool.map((member) => member.docker.capabilities({ protocol: "hangar/1" })));
    return answers.flatMap((answer, i) => (answer.status === "fulfilled" ? [{ member: pool[i]!, capabilities: Verbs.capabilities.response.parse(answer.value) }] : []));
  };
  const unique = <T>(values: T[]) => [...new Set(values)];

  /** The pool's placement: every host's regions, architectures and capacity together. */
  const capabilities = async (): Promise<Capabilities> => {
    const hosts = await hostCapabilities();
    // No host answers: the first one's own error says why.
    const first = hosts[0]?.capabilities ?? Verbs.capabilities.response.parse(await pool[0]!.docker.capabilities({ protocol: "hangar/1" }));
    const all = hosts.map((h) => h.capabilities.placement);
    return {
      ...first,
      provider: { name: "ssh", version: "0.1.0" },
      connectKinds: config.caKey ? ["ws", "ssh"] : ["ws"],
      placement: { regions: unique(all.flatMap((p) => p.regions)), arch: unique(all.flatMap((p) => p.arch)), capacity: unique(all.flatMap((p) => p.capacity)) },
      // Its envIds name their host (env-<host>-<id>): it cannot keep one another provider gave, so nothing moves here.
      adoptsEnvId: false,
    };
  };

  return defineProvider("ssh", {
    capabilities,

    create: async (request) => {
      const key = `${request.owner}\0${request.requestId}`;
      // An envId given back names its host: the environment comes back where its id says it lives. One from another
      // provider (a move here) names none, and every later verb routes by the host in the id.
      if (request.envId !== undefined && !parseEnvId(request.envId)) {
        throw new HangarError("unsupported", `an ssh provider's environment ids name their host (env-<host>-<id>), so it cannot take ${request.envId} from another provider; fork it here instead`, { retryable: false });
      }
      const reuse = request.envId === undefined ? undefined : route(request.envId);
      const hosts = await survey(request.owner, request.requestId);
      const placed = reuse?.member ?? hosts.find((s) => s.existing)?.member ?? scheduled.get(key);
      let target = placed;
      if (!target) {
        // A new environment goes to the least full host that meets its spec (an arm64 one for arch arm64).
        const able = new Set((await hostCapabilities()).filter((h) => !unmetFields(request.spec, h.capabilities).length).map((h) => h.member));
        if (!able.size) {
          refuseUnmet(request.spec, await capabilities());
          throw new HangarError("unsupported_field", "no single ssh host meets everything this spec asks for", { path: "customizations.hangar" });
        }
        target = hosts
          .filter((s) => able.has(s.member) && (s.member.host.maxEnvs === undefined || s.count < s.member.host.maxEnvs))
          .sort((a, b) => a.count - b.count)[0]?.member;
      }
      if (!target) throw new HangarError("quota_exceeded", "every ssh host that meets this spec is at its maxEnvs limit", { retryable: true });
      let spec: Spec = request.spec;
      if (config.caKey && request.runtimes.some((r) => r.name === "sshd")) {
        caPub ??= caPublicKey(config.caKey, options.keygen);
        spec = { ...spec, containerEnv: { ...spec.containerEnv, [USER_CA_ENV]: await caPub } };
      }
      scheduled.set(key, target);
      const created = await target.docker.create({ ...request, spec, ...(reuse ? { envId: reuse.inner } : {}) });
      return { ...created, envId: outerId(target.host.name, created.envId) };
    },

    resume: ({ envId, ...rest }) => {
      const { member, inner } = route(envId);
      return member.docker.resume({ ...rest, envId: inner });
    },

    pause: ({ envId, ...rest }) => {
      const { member, inner } = route(envId);
      return member.docker.pause({ ...rest, envId: inner });
    },

    delete: async ({ envId, ...rest }) => {
      const parsed = parseEnvId(envId);
      const member = parsed && pool.find((m) => m.host.name === parsed.host);
      if (!parsed || !member) return { state: "deleted" as const };
      return member.docker.delete({ ...rest, envId: parsed.inner });
    },

    status: async ({ envId, protocol }) => {
      const { member, inner } = route(envId);
      return outer(member, await member.docker.status({ protocol, envId: inner }));
    },

    connect: async ({ envId, protocol }) => {
      const { member, inner } = route(envId);
      const { endpoints } = await member.docker.connect({ protocol, envId: inner });
      const info = await inspect(member, inner);
      const labels = info.Config.Labels ?? {};
      const runtimes = (parseJson(labels[LABEL.runtimes]) ?? []) as RuntimeRequest[];
      if (!config.caKey || !runtimes.some((r) => r.name === "sshd")) return { endpoints };
      const name = containerName(config.namePrefix, inner);
      const { port, hostKey } = await sshdFacts(member, name);
      const hostPort = info.NetworkSettings.Ports?.[`${port}/tcp`]?.[0]?.HostPort;
      if (!hostPort) throw new HangarError("internal", `sshd port ${port} of ${envId} is not published`);
      const spec = (parseJson(labels[LABEL.spec]) ?? {}) as Spec;
      const user = spec.remoteUser ?? "root";
      const cert = await issueCert({ caKey: config.caKey, identity: `${envId}:${labels[LABEL.owner] ?? ""}`, principal: user }, options.keygen);
      return {
        endpoints: [
          ...endpoints,
          {
            runtime: "sshd",
            kind: "ssh" as const,
            host: member.host.publishHost,
            port: Number(hostPort),
            user,
            hostKey,
            credential: { type: "cert" as const, value: cert.cert, privateKey: cert.privateKey, expiresAt: cert.expiresAt },
          },
        ],
      };
    },

    list: async (request) => {
      const results = await Promise.allSettled(pool.map(async (member) => (await member.docker.list(request)).items.map((s) => outer(member, s))));
      return {
        items: results.flatMap((result, i) => {
          if (result.status === "fulfilled") return result.value;
          logger.warn("List skipped a host that did not answer", { host: pool[i]!.host.name, error: result.reason });
          return [];
        }),
      };
    },
  });
}
