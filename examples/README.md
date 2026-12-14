# Examples

Ten small sandboxes. Each directory holds configuration, the few stub files that configuration names, and a
README with the commands to run and what they print. No example holds a real application or a real secret.

Run the commands from the repo root. `validate`, `plan` and the other read-only commands need no container
engine. `up` needs an approved tree and, for containers, an engine that already holds the images: sbx never
pulls one. `test/examples.test.mts` runs the read-only commands of every example.

| Example | Shows |
| --- | --- |
| [01-compose-postgres-redis](01-compose-postgres-redis) | A Compose app with Postgres and Redis, planned with no overlay. A recipe generates the database password. |
| [02-overlay-native](02-overlay-native) | An overlay with no Compose file: one native process with an endpoint, a probe and environment bindings. |
| [03-postgres-seeding](03-postgres-seeding) | A seed job that fills Postgres with generated rows, and a test login shown by `sbx logins`. |
| [04-gateway-routes-checks](04-gateway-routes-checks) | A gateway listener with routes to two workloads, and HTTP and command checks run by `sbx check`. |
| [05-podman-profile](05-podman-profile) | One app on Docker or Podman: machine settings, shared repo settings with profiles, and `engineOptions.podman`. |
| [06-kubernetes-profile](06-kubernetes-profile) | A profile that binds a local kind cluster, with `engineOptions.kubernetes` resources. |
| [07-detected-nextjs-prisma](07-detected-nextjs-prisma) | A Next.js and Prisma repo with no Compose file: `sbx detect`, `sbx init --detect` and the drafted overlay. |
| [08-cue-and-jsonnet](08-cue-and-jsonnet) | One sandbox written in CUE, Jsonnet and Pkl, and `sbx config render`. |
| [09-repo-recipe-mysql-seeder](09-repo-recipe-mysql-seeder) | A repo recipe in `.sbx/recipes/` that generates passwords and names the `mysql` seeder for a seed job. |
| [10-procfile-reader-plugin](10-procfile-reader-plugin) | A Procfile app read through the reference reader plug-in: `plugin add`, `plugin test`, then `plan`. |

## Starting an example

`up` runs only an approved tree. The steps are the same for every example. See
[Approving a checkout family](../README.md#approving-a-checkout-family) and
[Run journals and cleanup](../README.md#run-journals-and-cleanup).

```sh
tree=examples/02-overlay-native
mkdir -m 700 "$HOME/.sbx-grants"
./bin/sbx.ts trust review --tree "$tree" --exec-dir "$(dirname "$(command -v node)")"
./bin/sbx.ts trust enroll --tree "$tree" --exec-dir "$(dirname "$(command -v node)")"   # paste the review ID
./bin/sbx.ts up --tree "$tree"          # stays in the foreground
./bin/sbx.ts down --tree "$tree"        # from a second terminal
```

`--exec-dir` names the directory that holds `node`. Only the examples with a native process need it. An example
with containers also needs `--docker-socket <path>` on `up`, or an engine bound in machine settings.
