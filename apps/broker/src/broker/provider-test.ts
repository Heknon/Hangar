import { HangarError, type ProviderTestResult } from "@hangar/protocol";
import { SANDBOX_API, type KubeClient } from "@hangar/provider-kubernetes";

type Check = ProviderTestResult["checks"][number];

/** What the kubernetes provider does in a namespace, as access-review attributes. */
const ACCESS = [
  { name: "sandboxes.agents.x-k8s.io", group: "agents.x-k8s.io", resource: "sandboxes", verbs: ["create", "get", "list", "patch", "delete"] },
  { name: "secrets", group: "", resource: "secrets", verbs: ["create", "get", "delete"] },
  { name: "services", group: "", resource: "services", verbs: ["create", "get", "delete"] },
  { name: "networkpolicies", group: "networking.k8s.io", resource: "networkpolicies", verbs: ["create", "get", "delete"] },
  { name: "persistentvolumeclaims", group: "", resource: "persistentvolumeclaims", verbs: ["create", "get", "delete"] },
  { name: "pods", group: "", resource: "pods", verbs: ["get"] },
  { name: "pods/exec", group: "", resource: "pods", subresource: "exec", verbs: ["create"] },
  // Only for explaining failures (status diagnostics): missing them is a warning.
  { name: "events", group: "", resource: "events", verbs: ["list"], diagnostics: true },
  { name: "pods/log", group: "", resource: "pods", subresource: "log", verbs: ["get"], diagnostics: true },
] as const;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const is = (error: unknown, ...codes: string[]) => error instanceof HangarError && codes.includes(error.code);

/**
 * Checks a cluster connection the way the provider will use it: reachable over TLS, credentials
 * accepted, namespace present, the needed RBAC granted, and the agent-sandbox CRDs served.
 */
export async function testCluster(kube: KubeClient, namespace: string, now: () => number = Date.now, imagePullSecrets: readonly string[] = []): Promise<ProviderTestResult> {
  const checks: Check[] = [];
  const skip = (names: string[], why: string) => names.forEach((name) => checks.push({ name, ok: false, message: `skipped: ${why}` }));
  const later = ["credentials", "namespace", "crds", ...ACCESS.map((a) => `rbac:${a.name}`)];

  try {
    const version = await kube.request<{ gitVersion?: string }>("GET", "/version");
    checks.push({ name: "reachable", ok: true, message: `reached the API server${version.gitVersion ? ` (Kubernetes ${version.gitVersion})` : ""}` });
  } catch (error) {
    if (is(error, "unauthorized", "forbidden")) checks.push({ name: "reachable", ok: true, message: "reached the API server" });
    else {
      checks.push({ name: "reachable", ok: false, message: message(error) });
      skip(later, "the API server is unreachable");
      return { ok: false, testedAt: new Date(now()).toISOString(), checks };
    }
  }

  try {
    const review = await kube.request<{ status?: { userInfo?: { username?: string } } } | undefined>(
      "POST",
      "/apis/authentication.k8s.io/v1/selfsubjectreviews",
      { apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" },
      { allow404: true },
    );
    if (review === undefined) {
      // Before Kubernetes 1.28: a rules review only succeeds for authenticated callers.
      await kube.request("POST", "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews", {
        apiVersion: "authorization.k8s.io/v1",
        kind: "SelfSubjectRulesReview",
        spec: { namespace },
      });
    }
    const username = review?.status?.userInfo?.username;
    checks.push({ name: "credentials", ok: true, message: username ? `authenticated as ${username}` : "credentials accepted" });
  } catch (error) {
    checks.push({ name: "credentials", ok: false, message: is(error, "unauthorized") ? "the API server rejected these credentials" : message(error) });
    skip(later.slice(1), "the credentials were not accepted");
    return { ok: false, testedAt: new Date(now()).toISOString(), checks };
  }

  const [namespaceCheck, crdCheck, ...accessChecks] = await Promise.all([
    kube.request("GET", `/api/v1/namespaces/${namespace}`).then(
      (): Check => ({ name: "namespace", ok: true, message: `namespace ${namespace} exists` }),
      (error): Check =>
        is(error, "not_found")
          ? { name: "namespace", ok: false, message: `namespace ${namespace} does not exist` }
          : is(error, "forbidden")
            ? { name: "namespace", ok: true, message: `cannot read namespace ${namespace} (forbidden); assuming it exists` }
            : { name: "namespace", ok: false, message: message(error) },
    ),
    kube.request<{ resources?: { name: string }[] } | undefined>("GET", `/apis/${SANDBOX_API}`, undefined, { allow404: true }).then(
      (list): Check =>
        list?.resources?.some((r) => r.name === "sandboxes")
          ? { name: "crds", ok: true, message: `agent-sandbox ${SANDBOX_API} is installed` }
          : { name: "crds", ok: false, message: `agent-sandbox is not installed: the cluster does not serve ${SANDBOX_API} sandboxes` },
      (error): Check => ({ name: "crds", ok: false, message: message(error) }),
    ),
    ...ACCESS.map(async (access): Promise<Check> => {
      const name = `rbac:${access.name}`;
      try {
        const denied: string[] = [];
        await Promise.all(
          access.verbs.map(async (verb) => {
            const review = await kube.request<{ status?: { allowed?: boolean } }>("POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", {
              apiVersion: "authorization.k8s.io/v1",
              kind: "SelfSubjectAccessReview",
              spec: {
                resourceAttributes: { namespace, verb, group: access.group, resource: access.resource, ...("subresource" in access ? { subresource: access.subresource } : {}) },
              },
            });
            if (review.status?.allowed !== true) denied.push(verb);
          }),
        );
        const verbs: readonly string[] = access.verbs.filter((v) => !denied.includes(v));
        const warning = "diagnostics" in access ? { warning: true } : {};
        return denied.length
          ? { name, ok: false, message: `missing ${denied.join(", ")} on ${access.name} in ${namespace}${"diagnostics" in access ? " (failures will be explained without them)" : ""}`, ...warning }
          : { name, ok: true, message: `can ${verbs.join(", ")} ${access.name}` };
      } catch (error) {
        return { name, ok: false, message: message(error) };
      }
    }),
  ]);
  checks.push(namespaceCheck!, crdCheck!, ...accessChecks);
  // Images from a private registry (Artifactory) need these; a missing one fails every pull, but only then.
  for (const name of imagePullSecrets) {
    checks.push(
      await kube.request("GET", `/api/v1/namespaces/${namespace}/secrets/${encodeURIComponent(name)}`).then(
        (): Check => ({ name: `imagePullSecret:${name}`, ok: true, message: `image pull secret ${name} exists` }),
        (error): Check =>
          is(error, "not_found")
            ? { name: `imagePullSecret:${name}`, ok: false, warning: true, message: `image pull secret ${name} does not exist in ${namespace}: pulls from a registry that needs it (Artifactory) will fail` }
            : { name: `imagePullSecret:${name}`, ok: false, warning: true, message: `cannot check image pull secret ${name}: ${message(error)}` },
      ),
    );
  }
  return { ok: checks.every((c) => c.ok || c.warning), testedAt: new Date(now()).toISOString(), checks };
}
