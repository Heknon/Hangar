import { describe, expect, it } from "bun:test";
import { parseKubeconfig } from "./kubeconfig.ts";

const KUBECONFIG = `
apiVersion: v1
kind: Config
current-context: prod
clusters:
  - name: prod-cluster
    cluster:
      server: https://api.prod.example:6443
      certificate-authority-data: LS0t
  - name: dev-cluster
    cluster:
      server: https://dev.example:6443
users:
  - name: hangar-sa
    user:
      token: eyJhbGciOi
  - name: me-oidc
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1
        command: kubelogin
  - name: cert-user
    user:
      client-certificate-data: LS0t
      client-key-data: LS0t
contexts:
  - name: prod
    context:
      cluster: prod-cluster
      user: hangar-sa
      namespace: hangar-envs
  - name: dev
    context:
      cluster: dev-cluster
      user: me-oidc
  - name: dev-cert
    context:
      cluster: dev-cluster
      user: cert-user
`;

describe("kubeconfig contexts", () => {
  it("lists contexts with their server, namespace and auth kind", () => {
    const parsed = parseKubeconfig(KUBECONFIG);
    expect(parsed.currentContext).toBe("prod");
    expect(parsed.contexts).toEqual([
      { name: "prod", cluster: "prod-cluster", user: "hangar-sa", namespace: "hangar-envs", server: "https://api.prod.example:6443", userAuth: "token" },
      { name: "dev", cluster: "dev-cluster", user: "me-oidc", server: "https://dev.example:6443", userAuth: "exec" },
      { name: "dev-cert", cluster: "dev-cluster", user: "cert-user", server: "https://dev.example:6443", userAuth: "clientCertificate" },
    ]);
  });

  it("tolerates dangling references", () => {
    const parsed = parseKubeconfig(`contexts:\n  - name: x\n    context: { cluster: nope, user: nobody }\n`);
    expect(parsed.contexts).toEqual([{ name: "x", cluster: "nope", user: "nobody", userAuth: "unknown" }]);
    expect(parsed.currentContext).toBeUndefined();
  });

  it("explains what is wrong with bad input", () => {
    expect(() => parseKubeconfig("a: [")).toThrow(/not valid YAML/);
    expect(() => parseKubeconfig("- a\n- b")).toThrow(/expected a YAML mapping/);
    expect(() => parseKubeconfig("kind: Pod\nmetadata: {}")).toThrow(/kind is Pod/);
    expect(() => parseKubeconfig("kind: Config\ncontexts: []")).toThrow(/no contexts/);
  });
});
