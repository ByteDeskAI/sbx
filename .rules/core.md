---
description: "Core disposable sandbox mission, plan-trust-journal lifecycle invariants, and hard non-goal scope boundaries for sbx"
mode: always
priority: 10
---

# SBX Mission, Architecture & Scope Guardrails

## Core Identity (What `sbx` Is)
`sbx` is strictly a **Disposable Application Instance Planner, Trust-Gated Sandbox Runner, Loopback Gateway, and Journaled Resource Reconciler** across Docker, Podman, Kubernetes, and Native engines.

Preserve these non-negotiable architectural seams on every change:
- **Deterministic Plan -> Trust -> Journaled Run -> Reconcile/GC lifecycle**: Inspect existing project runtime files and overlays (`sandbox/v1alpha2`, Compose, recipes, CUE/Jsonnet/Pkl), compile an explainable plan, execute only after explicit trust approval, isolate per-run loopback ports/state/lifetimes, and tear down deterministically from the run journal (`down`, `gc`).
- **Specification & contract fidelity**: Keep CLI/engine behavior faithful to `SPEC.md`, and expose active sandbox state to AI coding harnesses strictly through Harness SPI (`context-provider@1`) without coupling `sbx` internals to specific agent vendors.

## Hard Scope Boundaries (What `sbx` Must Not Become)
Keep `sbx` on course by rejecting out-of-scope domain creep and routing those concerns to dedicated external tools:
1. **Not a production PaaS, cloud deployer, or fleet provisioner**: Run disposable local/ephemeral development and verification instances—never mutate production cloud infrastructure, DNS, or release pipelines.
2. **Not an inter-agent messaging bus or room coordinator**: Never embed agent chat, NATS pub/sub, or protocol barriers inside `sbx` (`agent-bus`).
3. **Not a roadmap planner, ticket manager, or tri-agent brainstorming swarm**: Keep issue, milestone, and trajectory steering outside `sbx` (`northstar`).
4. **Not a Contract IDL compiler, general IoC container, or TCK runner**: Integrate via standard Harness SPI descriptors (`context-provider@1`, `secret-provider@0.1`) rather than duplicating contract registry or polyglot codegen tooling (`harness-spi`).
5. **Not a cross-harness Markdown rule or `execpolicy` compiler**: Never generate or manage harness instruction projections (`rulebook`).

## Trajectory Litmus Test & Verification
- **Litmus test before adding code**: Ask *"Does this discover, validate, plan, trust-gate, isolate, route loopback traffic for, or garbage-collect a disposable app instance?"* If it coordinates agents, tracks work, or compiles cross-plugin schemas, build it outside `sbx`.
- **Verification**: Run `npm test` and `node .rules/sync.mjs --check` before opening or merging any PR.
