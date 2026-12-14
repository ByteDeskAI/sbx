# 06: A profile for a local Kubernetes cluster

Two containers that run on Docker by default and on a local kind cluster with `--profile k8s`. Each workload
sets its pod's CPU and memory under `engineOptions.kubernetes`.

## Files

- `sandbox.yaml` is the overlay. `web` gives `resources: {cpu, memory}`. `cache` gives `requests` and `limits`.
- `.sbx/config.yaml` binds `runtime` to `{type: docker}` and, in the `k8s` profile, to `{type: kubernetes}`.
- `machine-config.example.yaml` shows the machine settings: the kind context and the absolute path of `kubectl`.
  They live outside the repo, so sbx never reads this copy.

## Set up the cluster

sbx never pulls or loads an image. Load each image of the plan into the cluster yourself:

```sh
kind create cluster --name sbx
for image in busybox:1.37 redis:7; do
  docker pull "$image"
  docker save --platform linux/arm64 "$image" -o image.tar    # or linux/amd64: the platform of the nodes
  kind load image-archive image.tar --name sbx
done
mkdir -p ~/.config/sbx
cp examples/06-kubernetes-profile/machine-config.example.yaml ~/.config/sbx/config.yaml   # then fix the kubectl path
```

## Commands

`validate`, `plan`, `providers ls` and `config explain` contact no cluster. `validate` and `trust review` do
hash the `kubectl` file, so its path must exist. They never start it. `plan` only compiles the overlay. It
resolves no provider, so `plan --profile k8s` succeeds even when the `kubectl` path does not exist.

```sh
./bin/sbx.ts validate --tree examples/06-kubernetes-profile
./bin/sbx.ts validate --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts plan --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts providers ls --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts config explain bindings.runtime --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts providers test kind-dev --tree examples/06-kubernetes-profile     # this one calls kubectl
```

`validate` exits 0 for both. The plan keeps the options of every engine type and redacts the values:

```json
"engineOptions": { "docker": { "memory": "[redacted]", "cpus": "[redacted]" },
                   "kubernetes": { "resources": { "cpu": "[redacted]", "memory": "[redacted]" } } }
```

`providers ls --profile k8s` shows `runtime` bound to `kind-dev`, type `kubernetes`, from the `profile` layer
within `.sbx/config.yaml`. `trust review --profile k8s` pins `kubectl` by path and SHA-256 under `providers`.

Errors you may meet:

- `PROVIDER_UNBOUND` with `--profile k8s`: the machine has no `defaults.kubernetes`.
- `PROVIDER_EXECUTABLE` from `validate --profile k8s`: the `kubectl` path in machine settings does not exist.
  `plan --profile k8s` does not report it.
- `ENGINE_KUBECTL` from `providers test`: the same, found when it tries to start `kubectl`.

## Running it

```sh
./bin/sbx.ts trust review --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts trust enroll --tree examples/06-kubernetes-profile --profile k8s
./bin/sbx.ts up --tree examples/06-kubernetes-profile --profile k8s
```

On Docker, `busybox:1.37` and `redis:7` must be pulled and the profile is left out. On the cluster a workload
has no outbound traffic. See
[Running on a local Kubernetes cluster](../../README.md#running-on-a-local-kubernetes-cluster). `up` and
`providers test` against a real cluster were not run for this example: the machine it was written on had no
cluster.
