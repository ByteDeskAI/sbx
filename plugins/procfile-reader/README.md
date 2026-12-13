# procfile-reader

The reference sbx plug-in. It is a source reader: it turns each row of a `Procfile` into one
workload. It is plain Node.js with no dependencies. Copy it to start your own reader.

## Files

- `sbx-plugin.yaml` is the manifest. It names the plug-in, its kind and how to start it. `reads`
  lists the files the plug-in is sent.
- `main.mts` is the program. It answers two calls, `initialize` and `read`.

sbx reads the `Procfile` itself and sends its text. The plug-in never gets a file path.

## Use it

```sh
sbx plugin add ./plugins/procfile-reader   # records path, version and SHA-256
sbx plugin test procfile-reader            # runs the reader conformance checks
sbx trust review --tree .                  # the plug-in appears in the review
```

A plug-in can be used only after `plugin test` passes. Then the overlay picks the reader:

```yaml
apiVersion: sandbox/v1alpha1
source: {kind: plugin, reader: procfile-reader}
services:
  web: {run: native, argv: [node, server.js]}
```

## The exchange

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"kind":"reader"}}
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"name":"procfile-reader","methods":["read"]}}
{"jsonrpc":"2.0","id":2,"method":"read","params":{"files":{"Procfile":"web: node server.js\n"}}}
{"jsonrpc":"2.0","id":2,"result":{"workloads":[{"id":"web","role":"service","argv":["node","server.js"],"location":{"file":"Procfile","line":1}}]}}
```

## Limits

The example splits commands on spaces to stay short. A real reader would handle quoting.
This README is part of the plug-in directory, so it is part of the SHA-256 that a grant pins.
