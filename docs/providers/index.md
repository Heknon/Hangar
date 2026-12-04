# Choosing a provider

A provider is where environments run. Hangar ships five, and every one passes the same conformance suite, so the CLI, the console and the API work the same on each. They differ in what they run on, who sets them up, and what their platform can do: how deep a pause goes, whether a disk can be snapshotted or cloned, and whether spot capacity exists.

The table below is generated from the providers' own code when these docs are built.

{{providers}}

## Who adds a provider

- **The operator** configures shared providers in `broker.yaml`. Docker and SSH hosts are set up this way, and any other kind can be too.
- **Anyone with an account** can add their own Kubernetes or OpenShift cluster, AWS account or Hetzner Cloud project, when `userProviders.enabled` is on. The console's **Providers** page walks through each kind; on the command line, `hangar provider add <kind> --setup` prints its fields and setup steps.

## Which one to pick

- **Docker** for one machine: your laptop with `hangar server start --local`, a CI runner, or a single server.
- **SSH hosts** for a few Linux machines you already have, without a cluster.
- **Kubernetes** for a team on a cluster, including restricted OpenShift namespaces and air-gapped clusters. It has warm pools, shared caches and namespace zones.
- **AWS** to run environments in your own AWS account, with spot capacity, hibernation and disk forks.
- **Hetzner Cloud** for low-cost servers in your own project. Parking deletes the server and keeps its Volume, so a parked environment costs only its disk.

You can use several at once. `hangar spec` shows which providers can run a spec, and `hangar move` takes an environment from one to another.

## Writing your own

A provider is any program that speaks the provider protocol: eight JSON verbs (`capabilities`, `create`, `resume`, `pause`, `delete`, `status`, `connect`, `list`) over stdin and stdout, or over HTTP. Run the conformance suite against yours:

```sh
hangar provider test --image mirror.gcr.io/library/debian:bookworm-slim -- ./my-provider
```

The contracts are in `docs/architecture.md` in the repository.
