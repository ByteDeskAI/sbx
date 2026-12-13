# buildpack-image

A reference sbx plug-in of the `image` kind. It builds an app image from the tree with no
Dockerfile. It does not build anything itself. It runs a builder CLI that the machine configured:

- [Cloud Native Buildpacks](https://buildpacks.io) `pack build`, or
- [Railpack](https://railpack.com) `railpack build`.

It is plain Node.js with no dependencies. Copy it to start your own image source.

> **Not run against a real builder.** No `pack`, `railpack` or container engine was available when
> this was written. The tests drive it with a fake builder script that records its arguments. Check
> the argv in `main.mts` against your builder's version before you rely on it.

## Files

- `sbx-plugin.yaml` is the manifest. `capabilities: [build]` says the plug-in builds. A build needs
  network access, so sbx asks for approval first.
- `main.mts` answers `initialize`, `resolve` and `build`.

## Set it up

The builder path comes from machine or private settings, never from the repo:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  buildpack-image:
    type: buildpack-image
    kind: pack                       # or railpack
    builder: /usr/local/bin/pack     # absolute path, outside every checkout
    docker: /usr/local/bin/docker    # used only for `docker image inspect`
    packBuilder: paketobuildpacks/builder-jammy-base   # optional, pack only
    # dockerHost: unix:///var/run/docker.sock          # optional
    # buildkitHost: docker-container://buildkit        # optional, Railpack
    # timeoutSeconds: 900                              # optional
```

The instance is named after the plug-in. Then install, test and select it:

```sh
sbx plugin add ./plugins/buildpack-image
sbx plugin test buildpack-image
```

```yaml
# .sbx/sandbox.yaml
apiVersion: sandbox/v1alpha1
source: {kind: overlay}
services:
  web: {run: container, workload: {image: "web:dev"}, imageSource: buildpack-image, endpoint: {port: 3000}}
```

`sbx trust review` then shows an `imageSource` row for `web`: the plug-in's version and hash, the
`build` capability, `network: true` and the digest of the build context. Nothing is built until you
enroll that review. A change to a file in the context changes the digest, so it needs a new review.

## The exchange

sbx copies the tree to a private directory first. The copy leaves out secrets, files that
`.gitignore` hides, links and folders such as `node_modules`. The plug-in gets that directory and
its own settings. It never gets the repo path.

```json
{"jsonrpc":"2.0","id":2,"method":"build","params":{"reference":"web:dev","context":{"directory":"/tmp/sbx-context-abc/context","sha256":"…","files":12,"bytes":4096},"settings":{"kind":"pack","builder":"/usr/local/bin/pack","docker":"/usr/local/bin/docker"}}}
{"jsonrpc":"2.0","id":2,"result":{"id":"sha256:…"}}
```

The plug-in runs `pack build web:dev --path <directory>` and then asks the docker CLI for the image
ID. sbx looks that ID up on the engine of the run. It starts the workload only when the engine
holds exactly that ID.

`resolve` only looks an existing image up. It never pulls and never builds.

## Limits

- The builder and the docker CLI run with a small environment: `PATH=/usr/bin:/bin`, a private
  `HOME`, and `DOCKER_HOST` or `BUILDKIT_HOST` only when settings give them. A builder that needs
  more, such as registry credentials, needs a wrapper script that the machine owns.
- The builder must put the image on the same engine that the run uses.
- This README is part of the plug-in directory, so it is part of the SHA-256 that a grant pins.
