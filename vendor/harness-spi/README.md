# Harness SPI declarations

Type-only snapshot of harness-spi 0.13.0 at 3909980091ff044751376afe947d2e5d43ecd795.
The MIT license accompanies the generated declarations. These files are
development inputs only. No runtime code or sibling checkout is required.

To refresh, check the reviewed SDK revision out separately. With SDK_ROOT
pointing at that checkout and the locked build tools installed, run from sbx:

```sh
tools/node_modules/.bin/tsc --module nodenext --target es2023 --strict \
  --noUncheckedIndexedAccess --noImplicitOverride --emitDeclarationOnly \
  --declaration --allowImportingTsExtensions --outDir vendor/harness-spi \
  --typeRoots tools/node_modules/@types "$SDK_ROOT/lib/types.mts" \
  "$SDK_ROOT/lib/generated-contracts.mts"
```

Check the license, upstream revision and generated diff. Run the contract
tests, strict build, and offline package tests before upgrading the pin.
On Node 24.22.0 the upstream package exposes .mts sources under node_modules
and importing its ports fails with ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING.
Keep sbx process isolation and machine-only provider selection when evaluating
a future compiled distribution.
