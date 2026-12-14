# 09: A repo recipe and the MySQL seeder

A repo recipe for `mysql:8.4` that replaces the built-in one. It generates the app user's password as well as
the root password, and names the `mysql` seeder. A seed job then fills the tables as the app user.

## Files

- `.sbx/recipes/mysql-8.4.yaml` is the recipe. `tags: ["8.4"]` limits it to those tags.
- `compose.yaml` is the database. It sets no password.
- `sandbox.yaml` adds the schema mount, keeps two literal values and declares the seed job. The job names no
  seeder.
- `db/001-schema.sql` creates the tables. The mount puts it in `/docker-entrypoint-initdb.d`, where the official
  image runs it once. A real app would run a migration job instead and need no mount.

## Commands

These need no engine.

```sh
./bin/sbx.ts recipes --tree examples/09-repo-recipe-mysql-seeder
./bin/sbx.ts validate --tree examples/09-repo-recipe-mysql-seeder
./bin/sbx.ts plan --explain --tree examples/09-repo-recipe-mysql-seeder
```

`recipes --tree` lists the repo recipe before the built-in ones and shows the match:

```json
{ "image": "mysql", "tags": ["8.4"], "source": "repo", "file": ".sbx/recipes/mysql-8.4.yaml",
  "generated": ["MYSQL_ROOT_PASSWORD", "MYSQL_PASSWORD"], "seeder": "mysql", "…": "…" }
```

```json
"matches": [{ "workload": "db", "image": "mysql:8.4", "recipe": "mysql", "source": "repo" }]
```

`validate` exits 0. In the plan, `db` keeps `MYSQL_DATABASE` and `MYSQL_USER` and gets two generated values
with `"origin": {"kind": "recipe"}`: `MYSQL_ROOT_PASSWORD` and `MYSQL_PASSWORD`. The seed job reads
`"seeder": "mysql"` and `"schemas": ["depot"]`.

Two things to know:

- A recipe's generated values apply to a workload that comes from Compose under the default `compose-local`
  plan. A container declared in an overlay with `source: {kind: overlay}` gets none. Its seed jobs still take
  the recipe's seeder.
- A changed recipe changes the plan, so it needs a new trust review.

## Running it

Needs Docker with `mysql:8.4` already pulled. The image must provide the `mysql` client and `/bin/sh`. Podman
and Kubernetes do not offer `mount`. Review, enroll and `up --docker-socket /var/run/docker.sock`. The `seeds`
field of the `up` result lists each table as seeded, skipped or left to the app. `up` was not run for this
example: the machine it was written on had no container engine.
