# SPECTRE — Permanent model-independent self-test contract

> **Historical requirements and current-status reference (2026-12-22).** This RFC preserves the PR #2 acceptance contract; it is not an instruction to start or repeat implementation work. Some capabilities exist in the current source and RC3 has local Linux x86-64 candidate evidence, but the complete acceptance criteria below are not established as passed. See [`../release-lifecycle.md`](../release-lifecycle.md) for current release evidence and remaining gates. Treat the RFC requirements as unmet unless that ledger records scoped evidence.


**Status:** mandatory architectural requirement for SPECTRE 3.0 GA and all later releases. This document specifies acceptance; it does not claim implementation or real-host verification.

## Governing invariant

**Installing, diagnosing, inspecting registration, qualifying local browser operation and testing SPECTRE's own infrastructure MUST NOT require an LLM, selected default model, provider account, API key, cloud inference or an active OMP conversation.** Model-backed orchestration is optional for these operations. Do not modify production OMP profiles or import credentials to bypass this rule.

The E182 failure — a disposable OMP profile terminating with `No default model selected` before dispatching `/spectre doctor` — illustrates the problem. It is evidence of a *host/model authorization boundary*, not a SPECTRE command failure.

## Four distinct verification levels

| Level | Scope | Provider needed |
| --- | --- | --- |
| S0: Static | Release manifest, lockfile/runtime checks, extension and command/tool/skill declarations, installed paths, hashes, version and ownership receipts | No |
| S1: Executable local | Genuine SPECTRE CLI/service/dashboard and real disposable Chromium, fixture, screenshot, CSS inspection, live-styling operations where implemented, safe descendant cleanup | No |
| S2: Genuine OMP host registration | Real supported OMP host actually loading SPECTRE and reporting tool/command registrations in a disposable profile, **if host provides a model-independent path** | Not if supported; otherwise report blocked by host |
| S3: Model-backed invocation | Actual authorized provider launches OMP and invokes SPECTRE tools/commands, including browser lifecycle | Yes, separately authorized |

**Never conflate these levels.** Static parsing of `registerTool` is not actual OMP registration. A fake OMP fixture is not S2. S0–S2 do not waive S3 or existing LIFE/LAB GA acceptance requirements.

## Owner architecture and evidence boundaries

SPECTRE owns its pinned Playwright package, managed runtime, and browser. Mode A explores an explicit authorized URL with `BrowserSessionManager` and writes evidence only to private SPECTRE state. Mode B is `spectre test --mode managed --url URL`, a SPECTRE-owned browser check using private per-run XDG evidence; selftest is infrastructure diagnosis, not consumer Mode B. Mode C preserves an existing project-native suite; setup remains opt-in.

`doctor` distinguishes managed exploratory readiness from optional native-suite readiness. Plugin-doctor status alone does not prove tool/command discovery. Until structured model-free discovery exists, report S2 as `blocked_by_host`/unverified, not passed.

## Required public interfaces

```sh
spectre doctor --json
spectre selftest
spectre selftest --json
spectre selftest --full
spectre status
```

`doctor` is read-only, bounded, includes actionable dependency/installation/permission diagnostics and meaningful nonzero failure/degraded status. `selftest` runs deterministic, disposable, model-free checks; `--full` increases coverage but never contacts inference providers. Keep `doctor --fix` separate and subject to safe ownership/privilege approval.

Installer/update must run S0/S1 automatically as part of their existing one-command flows. They must truthfully report plugin registration as pending if OMP is unavailable or cannot be inspected. The dashboard System view exposes the four states with last verified date, source, evidence path, and next action; it cannot infer GA from passing local self-tests.

## Internal implementation

1. Provide a stable `src/selftest` or equivalent package-level test runner using existing SPECTRE browser/session/service primitives. Ship a deterministic local web fixture; allocate an ephemeral loopback port and private HOME/XDG/test data roots automatically. No user app path, site credentials or manual npm/browser invocation.
2. Start an actual Chromium browser; inspect DOM, computed styles and bounding box; capture private screenshot; exercise real CSS experiments/undo when available; verify dashboard endpoint health and authorization. Use fresh injection-free context for source-acceptance checks.
3. Verify graceful BrowserServer close, owned descendant exit, context release, listener closure and retained-resource status, with ownership receipts. Do not infer ownership from PID/name; do not signal historical ambiguous processes.
4. Detect installed OMP and use **documented, version-qualified model-free OMP introspection** if supported. Do not invent flags, hook into undocumented internals, mock the runtime or call S2 passed merely because the extension code parses.
5. If OMP exits before registration due to a missing model, return an exact `blocked_by_host` state. Never spin retries, install a local model, or obtain credentials automatically.
6. Record full private logs, short structured outputs, resource measurements, bounded screenshots/artifact hashes, redaction, timestamps and a diagnostics export switch. Avoid logging provider secrets, page tokens or credential values.
7. All fixture processes and temporary resources have recorded ownership and guaranteed safe, idempotent cleanup; report ambiguous retained resources without deleting them.

## Machine-readable report (conceptual contract)

```json
{
  "schema_version": "1.0",
  "operation": "selftest",
  "product": "SPECTRE",
  "version": "<installed-version>",
  "run_id": "<identifier>",
  "levels": {
    "S0": {"status": "passed"},
    "S1": {"status": "passed"},
    "S2": {"status": "blocked_by_host", "reason": "no_authorized_model"},
    "S3": {"status": "not_run", "reason": "separate_authorization_required"}
  },
  "inference_requests": 0,
  "artifacts": ["<private-evidence-reference>"],
  "truncated": false
}
```

Statuses must distinguish passed, failed, unsupported, not_run, blocked_by_host, and inconclusive. Real output must be generated from measured checks; do not hardcode the illustrative example above. Preserve backward-compatible versioned JSON.

## Mandatory acceptance gates: SELF-01–SELF-10

| ID | Must prove |
| --- | --- |
| SELF-01 | `spectre doctor --json` works with no model/provider credentials and provides real diagnostic results and correct exit code. |
| SELF-02 | `spectre selftest` runs in a clean disposable HOME/XDG with provider variables absent, using zero model calls. |
| SELF-03 | Test includes a real local fixture, real Chromium launch, DOM/style/bounds inspection, screenshot and clean shutdown. |
| SELF-04 | Test verifies browser child/BrowserServer exit, resource reclamation and idempotent cleanup, not just socket closure. |
| SELF-05 | Static declaration discovery, actual OMP host registration and model-backed invocation are reported as distinct evidence levels. |
| SELF-06 | Unsupported OMP model-free registration is explicitly blocked_by_host, not a fabricated pass or a product failure. |
| SELF-07 | S1 runs with the CLI standalone when no OMP executable is installed, and reports S2/S3 as unavailable without error loops. |
| SELF-08 | Installer/update automatically invoke appropriate model-free checks, preserve one-command user experience and rollback on a genuine required health failure. |
| SELF-09 | CLI and dashboard show last verification timestamp, reason, missing dependency, diagnostic export and truthful degraded status. |
| SELF-10 | CI verifies negative cases (no default model, wrong browser binary, stale plugin, failed fixture startup, hung cleanup, unauthorized screenshot) and preserves redacted evidence. |

## Release gate and integration

Treat SELF-01–SELF-10 as **permanent release-blocking requirements** for all supported platforms. Track them alongside existing LIFE-01–LIFE-14 and LAB-01–LAB-12. Add a provenance entry in the authoritative requirement ledger and OMP kickoff, then implement incrementally without resetting T1/E182. No GA claim from this RFC alone.

The actual model-backed S3 gate remains blocked until an authorized provider exists. Keep all available S0/S1/S2 work independent. A model-independent diagnostic is not a backdoor for unsupported OMP startup or authority to copy credentials.
