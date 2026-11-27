/**
 * Everything the kubernetes provider does in its namespace, as access-review attributes. These are all
 * namespaced resources a namespace admin holds (OpenShift's `admin` role on a project covers them):
 * the provider needs no CRDs and no cluster-scoped rights.
 */
export const ACCESS = [
  { name: "pods", group: "", resource: "pods", verbs: ["create", "get", "list", "patch", "delete"] },
  { name: "pods/exec", group: "", resource: "pods", subresource: "exec", verbs: ["create"] },
  { name: "persistentvolumeclaims", group: "", resource: "persistentvolumeclaims", verbs: ["create", "get", "list", "patch", "delete"] },
  { name: "secrets", group: "", resource: "secrets", verbs: ["create", "get", "list", "patch", "update", "delete"] },
  { name: "services", group: "", resource: "services", verbs: ["create", "get", "patch", "delete"] },
  { name: "networkpolicies", group: "networking.k8s.io", resource: "networkpolicies", verbs: ["create", "get", "delete"] },
  // Only for explaining failures (status diagnostics): missing them is a warning.
  { name: "events", group: "", resource: "events", verbs: ["list"], diagnostics: true },
  { name: "pods/log", group: "", resource: "pods", subresource: "log", verbs: ["get"], diagnostics: true },
] as const;

export type Access = (typeof ACCESS)[number];

/** A Role granting exactly ACCESS, for operators to apply (the console shows it too). */
export function roleYaml(namespace: string, name = "hangar-provider"): string {
  const rules = ACCESS.map((a) => {
    const resource = "subresource" in a ? `${a.resource}/${a.subresource}` : a.resource;
    return `  - apiGroups: ["${a.group}"]\n    resources: ["${resource}"]\n    verbs: [${a.verbs.map((v) => `"${v}"`).join(", ")}]`;
  });
  return `apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: ${name}\n  namespace: ${namespace}\nrules:\n${rules.join("\n")}\n`;
}
