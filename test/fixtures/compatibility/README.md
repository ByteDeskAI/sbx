# CLI compatibility fixtures

Captured from Helms-AI/sbx at 64b4f02 with Node 24 in an empty temporary home.
The plan contains one retained and one disposable mount. The grants fixture
contains only the public review capability rows, with the canonical checkout
root replaced by `<tree>`. Keep provider versions, inode numbers, review hashes
and executable paths out of these fixtures.

Run `node --test test/compatibility.test.mts` to compare the CLI with these
files. The test independently constructs a pre-volume run and version 1 volume
records. Timing diagnostics include process startup and have no absolute
pass threshold. Compare repeated runs on the same machine and Node version.
Review intentional contract changes against SPEC.md before updating fixtures.

The following existing tests cover the other migration boundaries.

- `test/package.test.mts` checks the installed archive, offline launch and identity.
- `test/settings-upgrade.test.mts` compares packaged settings and optionally
  exercises the historical alpha.0 to alpha.1 upgrade using SBX_TEST_RELEASE_DIR.
- `test/plugins.test.mts` checks the reader transcript and faulty provider responses.
- `test/persistent-trust.test.mts` checks approval across binding and profile changes.
- `test/jetstream.test.mts` and `test/zero-port.test.mts` exercise an isolated
  Docker engine with preloaded images. See the recovery instructions in README.md.
