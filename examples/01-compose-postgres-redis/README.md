# 01: Compose app with Postgres and Redis

A web container, Postgres and Redis, described by a Compose file alone. There is no `sandbox.yaml`. The default
`compose-local` plan and the built-in recipes decide everything.

## Files

- `compose.yaml` is the whole example. The `web` command is an inline stub that answers 200 once both services
  accept a connection.

## Commands

These need no engine.

```sh
./bin/sbx.ts inventory --tree examples/01-compose-postgres-redis
./bin/sbx.ts validate --tree examples/01-compose-postgres-redis
./bin/sbx.ts plan --explain --tree examples/01-compose-postgres-redis
./bin/sbx.ts recipes --tree examples/01-compose-postgres-redis
```

`inventory` lists the three workloads as Compose wrote them, with literal values. `validate` and `plan` exit 0
with `"valid": true`, `"defaults": "compose-local"` and `"overlay": null`. In the plan:

- `web` keeps `DB_HOST` and `CACHE_HOST` (rule `dependency DNS name`), `POOL_SIZE` and `LOG_REQUESTS`. Port 3000
  is published on `127.0.0.1` at a port the run assigns, not at 3000.
- `db` gets a password that no file holds:

```json
{ "key": "POSTGRES_PASSWORD", "action": "generate", "origin": { "kind": "recipe" },
  "rule": { "priority": "default", "name": "postgres" },
  "value": { "id": "recipe:db:POSTGRES_PASSWORD", "bytes": 24, "encoding": "hex" } }
```

`recipes --tree` shows which recipe each image matched:

```json
"matches": [
  { "workload": "web", "image": "node:24-alpine", "recipe": null },
  { "workload": "db", "image": "postgres:16", "recipe": "postgres", "source": "builtin" },
  { "workload": "cache", "image": "redis:7", "recipe": "redis", "source": "builtin" }
]
```

A literal string such as `PGUSER: postgres` is not kept by default. Add it to `web` and `validate` exits 2 with
`UNCOVERED` and an `UNCOVERED_ENVIRONMENT` issue for the key. That is the point where an overlay is needed. `web` also cannot read the generated
password without an overlay binding. [03-postgres-seeding](../03-postgres-seeding) shows one.

## Running it

Needs Docker with `node:24-alpine`, `postgres:16` and `redis:7` already pulled. Review and enroll the tree, then
`up --docker-socket /var/run/docker.sock`. See [Starting an example](../README.md#starting-an-example). `up` was
not run for this example: the machine it was written on had no container engine.
