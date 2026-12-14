# 08: The overlay in CUE, Jsonnet or Pkl

One sandbox, three Redis containers made from one definition, written three times. Each subdirectory is its own
tree, because a tree with two default overlay files fails with `CONFIG_AMBIGUOUS`.

## Files

- `cue/.sbx/sandbox.cue`, `jsonnet/.sbx/sandbox.jsonnet` and `pkl/.sbx/sandbox.pkl` are the same overlay.
- `rendered.json` is the JSON all three render to. sbx plans from that JSON, exactly as from a YAML overlay.
- `machine-config.example.yaml` shows the machine `tools` block. It lives outside the repo, so sbx never reads
  this copy.

## Machine settings

sbx never searches `PATH` for an evaluator. Name each one by absolute path:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
tools:
  cue: {path: /opt/homebrew/bin/cue}
  jsonnet: {path: /opt/homebrew/bin/jsonnet}
  pkl: {path: /opt/homebrew/bin/pkl}
```

Set only the ones you have. Tested with CUE 0.18.0, go-jsonnet 0.22.0 and Pkl 0.33.1.

## Commands

These need the evaluator and no engine.

```sh
./bin/sbx.ts config render --tree examples/08-cue-and-jsonnet/cue
./bin/sbx.ts config render --tree examples/08-cue-and-jsonnet/jsonnet
./bin/sbx.ts validate --tree examples/08-cue-and-jsonnet/cue
./bin/sbx.ts plan --tree examples/08-cue-and-jsonnet/jsonnet
```

`config render` prints the source, the evaluator and the JSON:

```json
{ "version": 1,
  "source": { "file": ".sbx/sandbox.cue", "frontend": "cue",
              "tool": { "path": "/opt/homebrew/bin/cue", "sha256": "f176…", "version": "0.18.0" } },
  "config": { "apiVersion": "sandbox/v1alpha1", "source": { "kind": "overlay" },
              "services": { "sessions": { "run": "container", "workload": { "image": "redis:7" }, "…": "…" },
                            "queue": { "…": "…" }, "limits": { "…": "…" } } } }
```

`config` is the same for all three languages and equals `rendered.json`. `validate` and `plan` exit 0, and the
plan gains a `frontend` entry with the SHA-256 of the source file, the rendered JSON and the evaluator.

With no evaluator set, every command on these trees exits 2 with `FRONTEND_UNAVAILABLE`. The message names the
settings file to edit. To see the plan without one, use the rendered JSON as the overlay of a tree:

```sh
mkdir /tmp/sbx-rendered && cp examples/08-cue-and-jsonnet/rendered.json /tmp/sbx-rendered/sandbox.json
./bin/sbx.ts validate --tree /tmp/sbx-rendered --config sandbox.json
```

## Running it

Needs the evaluator, and Docker with `redis:7` already pulled. The grant pins the evaluator, so review and
enroll after setting `tools`. `up` was not run for this example: the machine it was written on had no container
engine.
