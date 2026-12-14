# 03: Seed Postgres and create a test login

A Postgres container whose empty tables a seed job fills with generated rows. One identity, `lark`, gets a new
password for each run. A job receives it, and `sbx logins` shows it.

## Files

- `sandbox.yaml` is the overlay. It is `sandbox/v1alpha2` for two things: the read-only `mount` and
  `${generated.db-password}`.
- `db/001-schema.sql` creates the tables. The mount puts it in `/docker-entrypoint-initdb.d`, where the official
  image runs it once. A real app would run a migration job instead and need no mount.
- `server.mts` is a stub app that receives `DATABASE_URL`.
- `scripts/create-test-login.mts` is a stub job. A real one would hash the password and insert the account.

## Commands

These need no engine.

```sh
./bin/sbx.ts validate --tree examples/03-postgres-seeding
./bin/sbx.ts plan --explain --tree examples/03-postgres-seeding
mkdir -m 700 /tmp/sbx-grants
./bin/sbx.ts trust review --tree examples/03-postgres-seeding --grant-store /tmp/sbx-grants \
  --exec-dir "$(dirname "$(command -v node)")"
```

`validate` exits 0. The seed job in the plan names its seeder, which the `postgres` recipe chose:

```json
{ "id": "populate", "stage": "beforeReady", "status": "planned", "onFailure": "fail",
  "seed": { "schemas": ["public"], "seed": 7, "rows": 20, "database": "db", "user": "shop", "name": "shop",
            "seeder": "postgres",
            "tables": { "public.accounts": { "app": true }, "public.audit_log": { "skip": "[redacted]" },
                        "public.orders": { "rows": 50 } } } }
```

`trust review` lists what a grant would cover. Among its rows:

```text
identity     lark          {"domain":"example.test"}
image        db            {"image":"postgres:16"}
mount        db            {"kind":"tree","host":"…/03-postgres-seeding/db","target":"/docker-entrypoint-initdb.d","readOnly":true}
seed         populate      {"schemas":["public"],"seed":7,"rows":20,"database":"db","user":"shop","name":"shop","seeder":"postgres",…}
environment  create-login  {"phase":"workload","key":"LOGIN_PASSWORD","action":"bind"}
```

## Running it

Needs Node and Docker with `postgres:16` already pulled. Podman and Kubernetes do not offer `mount`, so
`validate` fails there with `PROVIDER_CAPABILITY`. Review and enroll with `--exec-dir`, then:

```sh
./bin/sbx.ts up --tree examples/03-postgres-seeding --docker-socket /var/run/docker.sock
./bin/sbx.ts logins --tree examples/03-postgres-seeding     # second terminal
./bin/sbx.ts up --tree examples/03-postgres-seeding --docker-socket /var/run/docker.sock --seed 8   # other rows, same grant
```

The `seeds` field of the `up` result says what was seeded, skipped or left to the app. `logins` prints:

```json
{ "version": 1, "id": "…",
  "identities": { "lark": { "username": "lark", "email": "lark@example.test", "password": "…" } } }
```

The container part of `up` was not run for this example: the machine it was written on had no container
engine. The identity, the login job and `logins` were run with the native part alone.
