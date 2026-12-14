# 04: Gateway listener, routes and checks

One loopback listener in front of two native workloads. Two prefix routes forward to them, one exact route is
refused by the gateway, and four bounded checks run on demand: three HTTP checks and one command check.

## Files

- `sandbox.yaml` is the overlay: `instance.listeners`, `routes` and `checks`.
- `server.mts` is a stub app, started once as `api` and once as `docs`.
- `scripts/same-run.mts` is the command check. It compares the gateway's `X-Sbx-Run-Id` header with `SBX_RUN_ID`.

## Commands

These need no engine.

```sh
./bin/sbx.ts validate --tree examples/04-gateway-routes-checks
./bin/sbx.ts plan --explain --tree examples/04-gateway-routes-checks
mkdir -m 700 /tmp/sbx-grants
./bin/sbx.ts trust review --tree examples/04-gateway-routes-checks --grant-store /tmp/sbx-grants \
  --exec-dir "$(dirname "$(command -v node)")"
```

`validate` exits 0. `trust review` lists the listener, each route and each check:

```text
listener  front         {"bind":"127.0.0.1","tls":"off","port":"auto"}
route     api           {"listener":"front","match":{"kind":"prefix","path":"/api"},"stripPrefix":true,"target":"api"}
route     admin         {"listener":"front","match":{"kind":"exact","path":"/admin"},"reject":403}
check     api-ready     {"timeoutMs":3000}
check     same-run      {"timeoutMs":5000}
executable same-run     {"phase":"check","path":"…/bin/node","sha256":"…"}
```

## Running it

Needs only Node. No engine and no image. Follow [Starting an example](../README.md#starting-an-example), with
this tree. `up` reports the listener:

```json
"listeners": [{ "id": "front", "host": "127.0.0.1", "port": 52032, "origin": "http://127.0.0.1:52032" }]
```

In a second terminal:

```sh
./bin/sbx.ts check --tree examples/04-gateway-routes-checks
curl -i http://127.0.0.1:52032/docs/anything     # use the origin `up` printed
```

```json
{ "version": 1, "id": "…", "generation": "…",
  "checks": [
    { "id": "api-ready", "kind": "http", "status": "passed", "actualStatus": 200, "expectedStatus": 200 },
    { "id": "docs-ready", "kind": "http", "status": "passed", "actualStatus": 200, "expectedStatus": 200 },
    { "id": "admin-closed", "kind": "http", "status": "passed", "actualStatus": 403, "expectedStatus": 403 },
    { "id": "same-run", "kind": "argv", "status": "passed", "exitCode": 0 }
  ] }
```

`curl` shows `HTTP/1.1 200 OK` with `x-sbx-run-id` and `x-sbx-run-generation` headers and the body
`docs ready`. `check` exits 1 when a check fails.
