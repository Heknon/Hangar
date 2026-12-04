# Kubernetes and OpenShift

The Kubernetes provider runs each environment as a pod in one namespace of a cluster, with a persistent disk, a default-deny NetworkPolicy and a Service. It uses plain namespaced objects only: no CRDs, no operator and no cluster-admin. Anyone who administers one namespace can run it, and on OpenShift anyone who created the project.

It works on any conformant cluster (EKS, GKE, AKS, k3s and others) and on OpenShift under the `restricted` security context.

## What it creates

| Object | Lives |
| --- | --- |
| A Secret holding the environment's inputs | From create to delete |
| A Pod | From resume to pause. Pausing deletes the pod; resuming makes a new one on the same disk. |
| A PersistentVolumeClaim for the disk | From create to delete |
| A NetworkPolicy | From create to delete. It denies everything but DNS, the broker, the environment's network profile and the gateway. |
| A Service | From the first connect to delete |
| A VolumeSnapshot | For each disk snapshot, where the cluster has the snapshot API |

Pods are bare: nothing in the cluster restarts one. When a pod is evicted or its node goes away, Hangar's recovery starts it again, as it does on every provider.

## Give Hangar an identity

Hangar needs a service account with a Role in the namespace. The repository has a Helm chart and a Terraform module, generated from the provider's own list of permissions, that make exactly that. With Helm, from a checkout:

```sh
helm install hangar deploy/helm/hangar-kubernetes --namespace hangar-envs --create-namespace
kubectl get secret hangar-token -n hangar-envs -o jsonpath='{.data.token}' | base64 -d > hangar-token.txt
```

The Role grants what the provider requires (pods, pods/exec, persistentvolumeclaims, secrets, services, networkpolicies) and, behind switches in `values.yaml`, what it can use: events and pod logs to explain failures, volumesnapshots for disk snapshots, and a ClusterRole that reads storage classes and CSI drivers. Without an optional permission the connection test warns and says what turns off.

## Add the cluster as your own provider

```sh
hangar provider add kubernetes my-cluster --set auth.token=@hangar-token.txt --set apiServer=https://k8s.example.com:6443 --set namespace=hangar-envs
```

Use the `openshift` kind for an OpenShift cluster: it runs under the restricted SCC and uses OpenShift's DNS. Hangar checks every permission with an access review before it saves the provider. `hangar provider add kubernetes --setup` prints every field and step, and the console has the same under **Providers**.

## Add it in broker.yaml

For a shared provider, write its settings to a file and have the broker run it:

```yaml
# broker.yaml
providers:
  cluster:
    cli: ["hangar", "provider", "serve", "kubernetes", "--config", "/etc/hangar/kubernetes.yaml"]
```

```yaml
# /etc/hangar/kubernetes.yaml
kubeconfig: /etc/hangar/kubeconfig
namespace: hangar-envs
bundleImage: registry.internal/hangar-bundle:0.1.0
storageClass: ceph-rbd
defaultStorage: 20gb
restricted: true
networkProfiles:
  restricted:
    egress:
      - { cidrs: ["10.0.0.0/8"], ports: [443] }
defaultNetworkProfile: restricted
warmPools:
  python: { replicas: 2 }
```

Without `kubeconfig` the provider uses the in-cluster service account, then `$KUBECONFIG`. The settings you are most likely to change:

| Setting | What it does |
| --- | --- |
| `namespace` | Where environments run. |
| `bundleImage` | The image the bundle is copied from into each pod. |
| `storageClass`, `defaultStorage` | The disk's class, and its size when the spec names none. |
| `restricted`, `runAsUser` | Run as a non-root user under OpenShift's restricted SCC or Pod Security `restricted`. |
| `isolation`, `runtimeClassName` | `sandboxed` runs pods with a runtime class such as gVisor. |
| `networkProfiles`, `defaultNetworkProfile` | Egress allowlists by CIDR. NetworkPolicy matches addresses only, so a host name needs its CIDRs. |
| `brokerEgress` | Where every environment may reach the broker. |
| `warmPools` | Pre-booted pods per template, for fast starts. |
| `imagePullSecrets` | Secrets for private registries. |
| `zones` | Namespaces environments may ask for as zones. |

## Disk snapshots and forks

With a CSI driver, a fork copies the whole disk: a volume clone, or a VolumeSnapshot and a claim made from it. Disk snapshots also need the snapshot API and a VolumeSnapshotClass for the driver; the Helm chart can make one (`volumeSnapshotClass.create`). Without them, light snapshots and forks still work.

A disk snapshot of a running environment is taken as the disk is, as after a power cut. Pause the environment first for a clean one.

## Zones

The provider can also give environments namespaces as zones, for deploying and testing: namespaces it makes (`zones.dynamic: namespace`, or `projectrequest` on OpenShift) or existing ones it administers (`zones.fixedNamespaces`). An environment on any provider can get one, as its template and policy allow.

## Check it

```sh
hangar provider check my-cluster
```
