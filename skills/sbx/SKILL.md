---
name: sbx
description: Discover runtime inputs from repository files, draft and validate sandbox.yaml overlays, review trust capabilities, and manage disposable local development instances (up, status, check, logs, down, gc) across Docker, Podman, Kubernetes, and native processes using the sbx CLI.
---

# sbx — Disposable Local Development Sandboxes

`sbx` discovers runtime inputs from a local checkout (Compose files, manifests, frameworks, databases, and overlays), compiles a deterministic sandbox plan, verifies operator capability grants, and runs isolated disposable development instances with dedicated loopback listeners, journals, and bounded health checks.

## Preflight: Automatic `sbx` Binary Provisioning

The `sbx` plugin automatically runs `scripts/ensure-sbx.mjs` during `SessionStart` to ensure the matching `sbx` release is installed at `~/.local/bin/sbx` (`0755`) and `~/.local/bin` is surfaced on `PATH`.

**Before running any `sbx` command**, verify `sbx` is reachable in the current shell and invoke the idempotent bootstrap script automatically if `sbx` is missing:

```bash
export PATH="$HOME/.local/bin:$PATH"
if ! command -v sbx >/dev/null 2>&1; then
  PLUGIN_DIR="${CLAUDE_PLUGIN_ROOT:-${ANTIGRAVITY_PLUGIN_ROOT:-${CODEX_PLUGIN_ROOT:-$(cd "$(dirname "<path-to-this-SKILL.md>")/../.." && pwd)}}}"
  node "$PLUGIN_DIR/scripts/ensure-sbx.mjs"
fi
sbx --version
```

- Replace `<path-to-this-SKILL.md>` with the exact absolute path of this `SKILL.md` file when plugin root environment variables are unset.
- You can also invoke `node "$PLUGIN_DIR/scripts/sbx-launch.mjs" <args...>` directly, which runs `ensure-sbx.mjs` first and forwards all arguments to the verified `sbx` executable.
- Never install unverified binaries manually; `scripts/ensure-sbx.mjs` verifies SHA-256 checksums (and release signatures when configured) before atomically installing `~/.local/bin/sbx`.

## Core Workflow

Always pass `--tree <directory>` when operating from outside the target checkout, and pass `--json` when parsing structured output programmatically.

1. **Discover & Draft Overlay**
   - Inspect static repository facts without side effects:
     ```bash
     sbx detect --tree <directory> --json
     sbx inventory --tree <directory> --json
     ```
   - Draft or write a `sandbox.yaml` overlay from detected facts:
     ```bash
     sbx init --detect --tree <directory>
     sbx init --detect --write --tree <directory>
     ```

2. **Check Prerequisites & Compile Plan**
   - Check local container engine / runtime prerequisites:
     ```bash
     sbx doctor --tree <directory> --json
     ```
   - Validate configuration and inspect every plan decision:
     ```bash
     sbx validate --tree <directory> --json
     sbx plan --explain --tree <directory> --json
     ```

3. **Trust Review & Enrollment**
   - `sbx up` requires an enrolled capability grant covering the checkout family (including linked Git worktrees when `--linked-root ~/.worktrees` is supplied):
     ```bash
     sbx trust review --tree <directory> --linked-root "$HOME/.worktrees"
     ```
   - Enrollment is an explicit operator trust decision (`sbx trust enroll`); review capability changes with the user rather than bypassing trust checks. Check active grant validity with:
     ```bash
     sbx trust check --tree <directory> --json
     ```

4. **Run, Inspect, Verify & Tear Down**
   - Start a disposable sandbox instance:
     ```bash
     sbx up --tree <directory> --json
     ```
   - List active runs, inspect status/endpoints, run bounded checks, and read workload logs:
     ```bash
     sbx ls --tree <directory> --json
     sbx status --tree <directory> --json
     sbx check --tree <directory> --json
     sbx logs <run-id> --tree <directory> --json
     ```
   - Stop the run cleanly and reconcile stale resources:
     ```bash
     sbx down --tree <directory> --json
     sbx gc --tree <directory> --json
     ```

5. **Harness SPI Integration**
   - Inspect active Harness SPI port bindings (`harness-discovery@1`, `secret-provider@0.1`, `dlp-sanitizer@0.1`, `policy-guard@1`, `context-provider@1`):
     ```bash
     sbx spi status --tree <directory> --json
     ```
