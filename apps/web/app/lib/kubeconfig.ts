import { parse } from "yaml";

export interface KubeContext {
  name: string;
  cluster: string;
  user: string;
  namespace?: string;
  server?: string;
  /** How that context's user authenticates, so the form can warn about exec plugins the broker can't run. */
  userAuth: "token" | "clientCertificate" | "exec" | "authProvider" | "basic" | "unknown";
}

export interface ParsedKubeconfig {
  contexts: KubeContext[];
  currentContext?: string;
}

/** `clusters: [{ name, cluster: {...} }]` and friends. */
const named = (value: unknown, field: string): { name: string; body: Record<string, unknown> }[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const { name, [field]: body } = entry as Record<string, unknown>;
        if (typeof name !== "string") return [];
        return [{ name, body: body && typeof body === "object" ? (body as Record<string, unknown>) : {} }];
      })
    : [];

/** Parse kubeconfig YAML client-side (contexts only; nothing is sent anywhere). Throws on invalid YAML. */
export function parseKubeconfig(text: string): ParsedKubeconfig {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (cause) {
    throw new Error(`not valid YAML: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not a kubeconfig: expected a YAML mapping");
  const root = doc as Record<string, unknown>;
  if (root.kind !== undefined && root.kind !== "Config") throw new Error(`not a kubeconfig: kind is ${String(root.kind)}`);
  const clusters = new Map(named(root.clusters, "cluster").map((c) => [c.name, c.body]));
  const users = new Map(named(root.users, "user").map((u) => [u.name, u.body]));
  const contexts = named(root.contexts, "context").map(({ name, body }): KubeContext => {
    const cluster = typeof body.cluster === "string" ? body.cluster : "";
    const user = typeof body.user === "string" ? body.user : "";
    const server = clusters.get(cluster)?.server;
    const u = users.get(user) ?? {};
    const userAuth: KubeContext["userAuth"] =
      u.token || u.tokenFile ? "token"
      : u["client-certificate-data"] || u["client-certificate"] ? "clientCertificate"
      : u.exec ? "exec"
      : u["auth-provider"] ? "authProvider"
      : u.username ? "basic"
      : "unknown";
    return {
      name,
      cluster,
      user,
      ...(typeof body.namespace === "string" ? { namespace: body.namespace } : {}),
      ...(typeof server === "string" ? { server } : {}),
      userAuth,
    };
  });
  if (!contexts.length) throw new Error("no contexts found in this kubeconfig");
  const current = root["current-context"];
  return { contexts, ...(typeof current === "string" && current ? { currentContext: current } : {}) };
}
