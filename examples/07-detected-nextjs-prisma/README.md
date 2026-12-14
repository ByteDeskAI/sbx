# 07: A detected Next.js and Prisma repo

A repo with no Compose file. `sbx detect` reads what its files say, and `sbx init --detect` matches that to the
machine and drafts `.sbx/sandbox.yaml`. The drafted overlay is committed here, so `validate` and `plan` work.

## Files

- `package.json`, `.nvmrc`, `next.config.mjs`, `prisma/` and `.github/workflows/ci.yml` are what a real repo of
  this kind holds, cut down to the lines detection reads. There is no app code and no lockfile.
- `.env.example` holds key names only. It is read only with `--env-templates`.
- `.sbx/sandbox.yaml` is the draft: `sandbox/v1alpha2` with `source: {kind: detected}`.

## How the draft was made

The committed draft comes from the detection code with a fixed stand-in machine, not from the machine it was
written on: Docker ready, Node 20.11.1, and `postgres:16` and `redis:7` local. `test/examples.test.mts` builds
it again the same way and compares it byte for byte. `test/init-detect.test.mts` uses the same stand-in.

## Commands

These need no engine.

```sh
./bin/sbx.ts detect --tree examples/07-detected-nextjs-prisma --env-templates
./bin/sbx.ts validate --tree examples/07-detected-nextjs-prisma
./bin/sbx.ts plan --explain --tree examples/07-detected-nextjs-prisma
./bin/sbx.ts init --detect --env-templates --tree examples/07-detected-nextjs-prisma
```

`detect` exits 0 with no decisions. Its facts, shortened:

```text
workload        configured  web                               package.json:6
start-command   configured  npm run dev                       package.json:6
port            inferred    web 3000 (review)                 next.config.mjs:1
runtime-version configured  node 20                           .github/workflows/ci.yml:10, .nvmrc:1
service-need    declared    postgres 16, image postgres:16    .github/workflows/ci.yml:14
service-need    declared    redis 7, image redis:7            .github/workflows/ci.yml:20
environment-key inferred    DATABASE_URL (review)             .env.example:1
migration-job   configured  migrate: npx prisma migrate deploy  prisma/migrations/0001_init/migration.sql:1
framework       configured  next, prisma                      package.json
```

`validate` and `plan` exit 0 on the committed draft, with `"overlay": ".sbx/sandbox.yaml"`.

`init --detect` prints the proposal for your machine. The overlay lines match the committed file. The comments
differ with what your machine has. On a machine with Node 24 and no engine bound, the draft starts with:

```text
# DECISION NEEDED (DETECT_RUNTIME_VERSION): Node 24.23.0 is installed and .nvmrc asks for 20. …
# DECISION NEEDED (PROVIDER_UNBOUND): No container engine answered, so postgres, redis cannot be matched. …
# DECISION NEEDED (DETECT_ENVIRONMENT): MAILER_API_KEY (from .env.example). Choose drop, or bind to a fake.
```

`init --detect --write` here fails with `CONFIG_EXISTS`, because the draft is already in the tree. To try the
write, copy the directory without `.sbx/`.

## Running it

This example is for `detect`, `validate` and `plan`. An `up` would need a real Next.js app: `npm install`,
Node 20, and Docker with `postgres:16` and `redis:7` pulled. The draft leaves `MAILER_API_KEY` unbound. Settle
that decision in the overlay first.
