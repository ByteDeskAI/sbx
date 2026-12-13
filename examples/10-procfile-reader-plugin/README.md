# 10: A Procfile app through a reader plug-in

The source is a `Procfile`. The reference plug-in [`plugins/procfile-reader`](../../plugins/procfile-reader)
turns each row into a workload, and the overlay decides how each one runs.

## Files

- `Procfile` has three process types.
- `sandbox.yaml` is the overlay, with `source: {kind: plugin, reader: procfile-reader}`. It runs `web` and
  `worker` natively and excludes `release`.
- `server.mts` and `worker.mts` are stubs.

## Commands

A repo cannot install a plug-in. The machine does, once. Read a plug-in before you add it: it runs as your user.

```sh
./bin/sbx.js plugin add ./plugins/procfile-reader
./bin/sbx.js plugin test procfile-reader
./bin/sbx.js validate --tree examples/10-procfile-reader-plugin
./bin/sbx.js plan --explain --tree examples/10-procfile-reader-plugin
./bin/sbx.js plugin remove procfile-reader      # when you are done
```

The store is `~/.config/sbx/plugins`. To keep it elsewhere, create a directory with mode 0700 outside the
checkout and pass `--plugin-store <directory>` to every command above.

`plugin add` records the version and a SHA-256 over the directory:

```json
{ "version": 1, "added": { "name": "procfile-reader", "kind": "reader", "version": "0.1.0",
                           "sha256": "7b9c…", "source": "…/plugins/procfile-reader", "directory": "…" } }
```

`plugin test` runs the conformance checks and ends with `"selectable": true`:

```json
"checks": [{ "id": "initialize", "status": "passed" }, { "id": "unknown-method", "status": "passed" },
           { "id": "read-repeatable", "status": "passed" }, { "id": "shutdown", "status": "passed" },
           { "id": "conformance/rows", "status": "passed" }]
```

`plan` then exits 0. Each workload's location is its `Procfile` line: `web` (line 1) and `worker` (line 2) run
natively, and `release` (line 3) is excluded.

Before `plugin add`, `plan` exits 2 with `PLUGIN_NOT_INSTALLED`. Between `plugin add` and `plugin test`, it
exits 2 with `PLUGIN_UNTESTED`.

## Running it

Needs only Node. No engine and no image. Follow [Starting an example](../README.md#starting-an-example), with
this tree. `trust review` lists the plug-in with its version and SHA-256, and the grant pins them. `up` reports
`"status": "ready"` with one endpoint for `web`.
