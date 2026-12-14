# 05: One app on Docker or Podman

The same Compose app runs on Docker by default and on Podman with `--profile podman`. The repo asks for an
engine by type or by name. The machine says where the engines are. One workload carries tuning for each engine.

## Files

- `compose.yaml` is the app: a `busybox` web server and Redis.
- `sandbox.yaml` declares the profiles a plan may select, and `engineOptions.docker` and `engineOptions.podman`
  for `cache`.
- `.sbx/config.yaml` is the shared repo settings file. It binds `runtime` by type (`{type: docker}`,
  `{type: podman}`) and, in the `rootless` profile, by instance name (`podman-local`).
- `machine-config.example.yaml` shows the machine settings. They live outside the repo, so sbx never reads this
  copy.

## Machine settings

```sh
mkdir -p ~/.config/sbx
cp examples/05-podman-profile/machine-config.example.yaml ~/.config/sbx/config.yaml   # then fix the sockets
```

```yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local: {type: docker, socket: /var/run/docker.sock}
  podman-local: {type: podman, socket: /run/user/1000/podman/podman.sock}
defaults:
  docker: docker-local
  podman: podman-local
bindings:
  runtime: docker-local
```

## Commands

These contact no engine. A socket path that does not exist is fine for them.

```sh
./bin/sbx.ts validate --tree examples/05-podman-profile
./bin/sbx.ts validate --tree examples/05-podman-profile --profile podman
./bin/sbx.ts plan --tree examples/05-podman-profile --profile podman
./bin/sbx.ts providers ls --tree examples/05-podman-profile --profile podman
./bin/sbx.ts config explain bindings.runtime --tree examples/05-podman-profile --profile podman
```

`validate` exits 0 for the default and for both profiles. The plan carries both option sets and redacts their
values. `providers ls` shows what the profile bound:

```json
{ "port": "runtime", "configurable": true, "types": ["docker", "kubernetes", "podman"],
  "bound": { "instance": "podman-local", "type": "podman", "binding": { "type": "podman" },
             "source": { "layer": "profile", "profile": "podman", "within": "shared",
                         "file": ".sbx/config.yaml", "line": 8, "column": 7 },
             "located": true, "supported": true, "overridden": ["shared", "global", "builtin"] } }
```

`config explain` lists each value with its layer and marks the ones the profile replaced as `overridden`.

Without machine settings, `--profile podman` still compiles, because `{type: podman}` falls back to the
built-in instance, which has no socket. `--profile rootless` fails with `PROVIDER_UNBOUND`: no instance is
named `podman-local`.

## Running it

- Docker: `busybox:1.37` and `redis:7` already pulled. Then review, enroll and `up`.
- Podman: Podman 6.2 or newer on Linux, with the API socket started
  (`systemctl --user enable --now podman.socket`) and the same two images pulled with `podman pull`. On macOS
  the provider fails with `ENGINE_UNSUPPORTED`. Review and enroll with `--profile podman`, then
  `up --profile podman`.

The grant records the profile and the provider type, so review and enroll again when you switch. `up` was not run for this example: the
machine it was written on had no container engine.
