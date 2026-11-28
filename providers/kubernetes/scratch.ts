import { resolveSpec } from "@hangar/core";
import { inProcessClient } from "@hangar/provider-kit";
import { kubernetesProvider } from "./src/index.ts";
const config = { warmPools: { warm: { replicas: 1 } }, kubeconfig: "/tmp/claude-0/ns-admin.kubeconfig", namespace: "hangar-test", bundleImage: "hangar-bundle:dev", networkProfiles: { open: { egress: ["0.0.0.0/0"] } }, defaultNetworkProfile: "open", gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } } };
const c = inProcessClient(kubernetesProvider({ config }));
const spec = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } }, ...(process.env.WARM ? { template: { name: "warm", spec: {} } } : {}) }).spec;
const [cmd, arg] = process.argv.slice(2);
if (cmd === "create") console.log(JSON.stringify(await c.call("create", { requestId: arg ?? "r1", owner: "e2e", spec, specHash: "h", runtimes: [{ name: "echo" }] })));
else console.log(JSON.stringify(await c.call(cmd as never, { envId: arg } as never), null, 1));
