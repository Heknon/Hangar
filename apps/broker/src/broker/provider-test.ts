import { HangarError, type ProviderTestResult } from "@hangar/protocol";
import { PERMISSIONS, WITHOUT, type KubeClient } from "@hangar/provider-kubernetes";

type Check = ProviderTestResult["checks"][number];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const is = (error: unknown, ...codes: string[]) => error instanceof HangarError && codes.includes(error.code);

/**
 * Checks a cluster connection the way the provider will use it: reachable over TLS, credentials
 * accepted, namespace present, and the needed (namespace-scoped) RBAC granted. No CRDs are needed.
 */
export async function testCluster(kube: KubeClient, namespace: string, now: () => number = Date.now, imagePullSecrets: readonly string[] = []): Promise<ProviderTestResult> {
  const checks: Check[] = [];
  const skip = (names: string[], why: string) => names.forEach((name) => checks.push({ name, ok: false, message: `skipped: ${why}` }));
  const later = ["credentials", "namespace", ...PERMISSIONS.map((a) => `rbac:${a.name}`)];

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

  const [namespaceCheck, ...accessChecks] = await Promise.all([
    kube.request("GET", `/api/v1/namespaces/${namespace}`).then(
      (): Check => ({ name: "namespace", ok: true, message: `namespace ${namespace} exists` }),
      (error): Check =>
        is(error, "not_found")
          ? { name: "namespace", ok: false, message: `namespace ${namespace} does not exist` }
          : is(error, "forbidden")
            ? { name: "namespace", ok: true, message: `cannot read namespace ${namespace} (forbidden); assuming it exists` }
            : { name: "namespace", ok: false, message: message(error) },
    ),
    // Every permission in the provider's list (the same list the setup artifacts grant): a namespaced one in the
    // namespace, a cluster-wide read across the cluster. Only `required` ones fail the test.
    ...PERMISSIONS.map(async (access): Promise<Check> => {
      const name = `rbac:${access.name}`;
      const where = access.scope === "namespace" ? ` in ${namespace}` : " across the cluster";
      try {
        const denied: string[] = [];
        await Promise.all(
          access.verbs.map(async (verb) => {
            const review = await kube.request<{ status?: { allowed?: boolean } }>("POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", {
              apiVersion: "authorization.k8s.io/v1",
              kind: "SelfSubjectAccessReview",
              spec: {
                resourceAttributes: {
                  ...(access.scope === "namespace" ? { namespace } : {}),
                  verb,
                  group: access.group,
                  resource: access.resource,
                  ...("subresource" in access ? { subresource: access.subresource } : {}),
                },
              },
            });
            if (review.status?.allowed !== true) denied.push(verb);
          }),
        );
        const verbs: readonly string[] = access.verbs.filter((v) => !denied.includes(v));
        const optional = access.need !== "required";
        const without = access.need === "required" ? "" : ` (${WITHOUT[access.need]})`;
        return denied.length
          ? { name, ok: false, message: `missing ${access.verbs.filter((v) => denied.includes(v)).join(", ")} on ${access.name}${where}${without}`, ...(optional ? { warning: true } : {}) }
          : { name, ok: true, message: `can ${verbs.join(", ")} ${access.name}${where}` };
      } catch (error) {
        return { name, ok: false, message: message(error) };
      }
    }),
  ]);
  checks.push(namespaceCheck!, ...accessChecks);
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
