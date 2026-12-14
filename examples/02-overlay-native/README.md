# 02: Overlay only, one native process

No Compose file. The overlay declares one native workload with an endpoint, an HTTP probe, a typed input and
three environment decisions.

## Files

- `sandbox.yaml` is the overlay, with `source: {kind: overlay}`.
- `server.mts` is a stub app. It listens on `SBX_HOST` and `SBX_PORT`.

## Commands

These need no engine.

```sh
./bin/sbx.ts validate --tree examples/02-overlay-native
./bin/sbx.ts plan --explain --tree examples/02-overlay-native
```

Both exit 0 with `"valid": true` and `"defaults": "explicit"`. The plan keeps `LOG_LEVEL`, binds `GREETING` to
the input `greeting` and binds `PUBLIC_URL` to the workload's own origin. The references stay references:

```json
{ "key": "PUBLIC_URL", "action": "bind",
  "value": { "kind": "reference", "path": "services.api.origin", "phase": "hostEndpoint" } }
```

## Running it

Needs only Node. No engine and no image. Follow [Starting an example](../README.md#starting-an-example). `up`
prints, with IDs and paths elided:

```json
{ "version": 1, "id": "…", "status": "ready",
  "endpoints": [{ "workload": "api", "protocol": "tcp", "host": "127.0.0.1", "port": 52016,
                  "origin": "http://127.0.0.1:52016" }],
  "listeners": [], "jobs": {}, "workloads": { "api": { "generation": "…", "pid": 80851 } } }
```

`curl` on the origin answers `hello from http://127.0.0.1:52016`. `status` reports `"live": true` and `down`
ends with `"status": "stopped"`.
