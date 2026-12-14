# Extending sbx

Start with the [port table](README.md#ports-and-providers) to see which implementations a user can select. A change to a port must preserve the same path through planning, approval, journaled execution and cleanup. The core owns those decisions.

## Choose an extension boundary

| I want to add… | Start here | What proves the integration |
| --- | --- | --- |
| A CLI command | [Command registry](src/commands/registry.ts), [built-in commands](src/commands/index.ts) and [result policy](src/commands/result.ts) | [Dispatch tests](test/commands.test.mts) verify help, argument rejection, streaming and exit status. |
| An input format or detection rule | [Source readers](src/sources/index.ts), [detectors](src/detect) and [plan compiler](src/plan/compiler.ts) | Check the inventory, selected profile, source locations, deterministic report and trust review. |
| A built-in provider | [Generic registry](src/providers/registry.ts), [wiring](src/wiring/index.ts) and the contract beside the chosen port | Register the provider in its [conformance suite](test/conformance/README.md) and exercise selection through settings where supported. |
| A third-party executable | [Manifest](src/plugins/manifest.ts), [method contracts](src/plugins/methods.ts) and [host](src/plugins/host.ts) | Install and run the plug-in tests against the exact files selected for use. [Adapter tests](test/plugin-kinds.test.mts) cover each kind. |
| A harness integration | [SPI bindings](src/spi/bindings.ts), [descriptors](src/spi/registration.ts) and [wire decoder](src/spi/wire.ts) | Exercise the declared feature, unsupported versions, unavailable providers and malformed responses in the [transport tests](test/spi-transports.test.mts). |
| A run observer | [Run events](src/run/events.ts) and [managed runtime](src/run/runtime.ts) | Verify subscription lifetime, bounded payloads and continued execution when a listener fails. |

### Replace a provider for one operation

1. Implement the chosen contract and give the provider a stable type. Keep configuration and per-run state in the instance opened by its factory.
2. Use a registry snapshot for local overrides. Supply the replacement through the operation's dependency input. The original catalog must still resolve its original provider after the operation. See [registry tests](test/providers.test.mts) and [wiring tests](test/wiring.test.mts).
3. Test selection, execution and reopening separately. A changed machine default cannot redirect cleanup of an existing run. A grant covers the reviewed implementation, configuration and inputs. A changed identity requires a new review.
4. For a new capability, update [requirement derivation](src/run/capabilities.ts) and inspect the [plan visitor](src/plan/walk.ts). Verify a provider missing the capability is rejected before allocation. Keep enforcement in preflight and at the effect boundary.

This is the Strategy pattern at the port and Factory Method at instance creation. The registry resolves by type. The Adapter at each external boundary translates the wire representation to the local contract. The compiler and trust review share the Visitor traversal so a new kind of plan value can be audited in one place.

## Keep protocols distinct

The sbx plug-in protocol supports reader, recipe-pack, seeder, runtime, image, evidence and check executables. The host verifies the selected files and validates operation-specific requests and replies. Existing clients keep their v1 protocol. A new executable that implements an existing kind should need no change in the planner or supervisor.

Harness SPI uses provider descriptors and contract features. sbx provides read-only context through [context-provider@1](src/spi/context.ts). Its query is scoped to the workspace and omits stale endpoints. The consumer bindings cover discovery, catalog, invocation, messaging, voice, secrets, DLP and policy. Command and network evaluation are separate operations on the policy contract. The [pinned declarations](vendor/harness-spi/README.md) document the SDK revision and the runtime import limitation.

An exec request uses an envelope with a correlation identifier. The decoder checks the identifier and provider before the operation-specific translator consumes the reply. When adding a feature, specify its range, cardinality, selection rule and failure mode. Exercise rejection with a counter on the protected operation. Enabled policy, secret and DLP stages must fail closed when required coverage is missing. For optional agent fallback, reconstruct each candidate's allowed inputs independently.

## Preserve recovery guarantees

[Execution stages](src/run/stages) form a pipeline around a typed context. The [controller](src/run/controller.ts) records intent before the external effect. [Recovery](src/run/recovery.ts) uses observed identity and ownership marks to settle ambiguous results. A lost response can mean the effect already happened. Reconcile before attempting another effect and retain unresolved records for inspection.

Run events use local publish-subscribe delivery. Observers may miss events and must tolerate repeated observations. Their failures cannot veto a transition. Keep credentials, arguments, URLs and response bodies out of events. Use the journal for recovery decisions.

Persistent storage has separate [read, lease and journal contracts](src/run/volume-registry.ts). Preserve the v1 key fields, stamps and generation when adapting a backend. A plug-in capability string alone cannot authorize persistent retention. Teardown and applied garbage collection release eligible leases and leave retained data in place. Only explicit, confirmed volume removal may delete that data. Check the [interruption cases](test/volume-recovery.test.mts) before changing this path.

## Verify a change

Use Node 24 with both lockfiles installed. Start from the [development instructions](README.md#development) and run the repository checks from the checkout root.

```sh
npm run typecheck
npm run lint
npm run build
node .rules/sync.mjs --check
npm test
```

The checkout runs TypeScript. The staged distribution contains compiled JavaScript with its own launcher and child paths. Test both forms in isolated homes, including a clean offline install. Check the [package tests](test/package.test.mts) for executable modes, scoped context, tamper rejection and cross-process lifecycle behavior. The empty Next.js configuration in example 07 is a discovery fixture whose path and contents are checked by the build.
