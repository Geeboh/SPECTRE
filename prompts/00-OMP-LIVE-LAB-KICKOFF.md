# OMP kickoff — SPECTRE 3.0 Live Lab + canonical interface cutover

Use this as the authoritative implementation handoff for SPECTRE. **This handoff and the RFC are proposals; no feature implementation is claimed.**

## Start here

1. Work in `Geeboh/SPECTRE`, on an isolated new implementation worktree/branch based on the latest reviewed base. **Do not overwrite another agent's active worktree.**
2. Read all three permanent contracts: `docs/rfcs/SPECTRE-LIVE-LAB.md`, `docs/rfcs/SPECTRE-ZERO-FRICTION-LIFECYCLE.md`, and `docs/rfcs/SPECTRE-MODEL-INDEPENDENT-SELFTEST.md` completely, then inspect current repository `AGENTS*`, source, tests, package/OMP registration, dashboards, browser service, install/update logic and current Git status.
3. Verify the installed OMP version, API/plugin contract, Playwright versions, browser binaries and any `workflowz` runtime before selecting implementation adapters. Do not assume capabilities from documentation or package names. Use existing SPECTRE managed browser sessions and dashboard primitives.
4. Prepare a short, testable implementation plan for M0–M7, LAB-01–LAB-12, LIFE-01–LIFE-14, and SELF-01–SELF-10, with a frozen contract, file ownership, dependencies and concrete acceptance test commands. One director owns integration.
5. Build a running, real-browser demonstration early and maintain progress/evidence. The goal is a **watchable** LLM design playground, not static screenshots or a renamed test runner.

## Permanent model-independent qualification invariant

SPECTRE's deterministic `spectre doctor --json`, `spectre selftest`, `spectre selftest --json` and `spectre selftest --full` must work without an LLM, model provider, API key, OMP profile or paid inference. Ship a self-contained fixture and test real local browser/service/dashboard startup, CSS inspection, screenshots and owned-process cleanup. S0 static, S1 real local runtime, S2 genuine OMP host plugin loading (if host permits model-free introspection) and S3 authorized model-backed tool invocation are **separate** test results. Do not claim a fake OMP fixture or static inspection satisfies actual OMP integration. Where OMP exits before command dispatch with `No default model selected`, classify S2/S3 as blocked and continue S0/S1 without repeated retries. Implement SELF-01–SELF-10 as permanent GA release gates; add to existing T1 acceptance tracking without resetting E182.

## Product invariants

**Browser experimentation**

- Agent launches the app/browser once and repeatedly inspects rendered layout, computed CSS and element geometry.
- Agent applies temporary CSS changes and sees results within the persistent session without modifying the user's application source. Multiple edits / undo / reset must work predictably.
- Dashboard authenticated operator sees the **real** browser change live (or sufficiently fresh bounded screenshot frames in MVP), with selected-element outline, revision, agent identity, concise action stream and LIVE/stale/disconnected status.
- Watcher can switch between agent candidate views and compare baseline/candidates. Maintain correct privacy boundaries; dashboard metadata access must NOT imply access to authenticated page pixels.
- Only one integrator makes final source changes. Verify that the final page matches accepted experiment in a fresh, injection-free browser. Do not count temporary injection as a source fix.

**Adaptive multi-agent review**

- For small changes, use one inexpensive qualified agent and quick verification; do not launch a 3-agent tournament automatically.
- For subjective/complex refinements, freeze baseline/viewport/state; fork up to three isolated candidate browser contexts; fan out distinct hypotheses; run deterministic gates; use an independent reviewer; request at most two targeted improvement rounds by default.
- Each candidate agent may mutate only its own CSS scratchpad and must not edit shared source. Separate storage/accounts/fixtures where needed; avoid race conditions from shared backend data.
- Use workflowz (if actually installed and supported) or an equivalent verified native OMP orchestration pattern; use a bounded sequential fallback otherwise. Parallelize independent candidate experiments, screenshot/measurement gathering and reviews, not shared source edits.
- Keep agent tool outputs short and relevant; preserve evidence files/revision IDs for audit, RATCHET and performance comparison if useful.

**Security and runtime**

- Start with loopback-only managed Chromium; preserve origin allowlists, URL protection, revision/idempotency guards, operator authorization and bounded response sizes.
- Do not expose public Chrome debugging/CDP ports or unrestricted remote JavaScript execution. New CSS-edit endpoints must take typed, validated style declarations.
- Live preview is explicit opt-in, authenticated and scoped per session; enable secure TLS on any LAN preview. Limit FPS/bandwidth/memory, provide backpressure and cleanup on cancel/reconnect.
- Record actual timings and avoid unsupported performance or quality claims. Real app testing is required, not only unit mocks.

## The SPECTRE identity decision — mandatory M6 release gate

**This is the milestone that finishes the Playwright Fast → SPECTRE transition.** Design all new M1–M5 interfaces using SPECTRE names from day one, then remove deprecated aliases in M6 once full replacement is verified. SPECTRE 3.0 GA must expose **one** public command identity:

- OMP command: `/spectre` with `doctor`, `plan`, `test`, `lab` and other supported actions.
- Canonical CLI: `spectre`, backed by `bin/spectre.mjs`.
- Model tools: `spectre_manage` for QA/administration and `spectre_lab` for live design/refinement.
- Native skill: `spectre`.

Remove from the GA package and tool registration:
`/pw-fast`, `playwright_fast`, `omp-pw-fast`, `bin/pw-smart.mjs`, `pw-fast.sh`, and the `playwright-fast` skill and guidance, once their functionality is accessible through SPECTRE. Do **not** keep invisible aliases as a shortcut. Review all manifests, package bin mappings, install/update/uninstall, commands, README, examples and tests.

**No functionality regression:** port and test the legacy Playwright Fast functionality (doctor, plan, setup, test profiles, affected-test selection, concurrency, console/evidence logging, failure propagation, browser matrix, cancellation). The current `bin/spectre.mjs` forwards test commands to `pw-smart.mjs`; refactor that engine under an internal SPECTRE-owned module before removing the deprecated executable.

**Migration:** provide a v2→v3 CLI/OMP mapping, explicit breaking-change warnings, diagnostic tooling to locate stale global/project plugins, extensions, skills and AGENTS references, and verified update/uninstall. Do not silently remove user-managed installations or force-rewrite unrelated config. A fresh OMP process must load exactly one SPECTRE plugin, and an old `/pw-fast` must not be registered by the new GA package. Older separately installed versions should be *detected* and explicitly reported, not conflated with a bug in current SPECTRE.

**Mandatory lifecycle UX:** Complete the separate zero-friction lifecycle contract. Normal supported Linux experience at GA must be one verified release-bootstrap command to install, `spectre update` to upgrade, `spectre uninstall` to remove while preserving data, and `spectre uninstall --purge` for explicitly confirmed data deletion. The planned bootstrap asset URL in the lifecycle RFC is **not yet published**. Do not invent working release links. Installer automatically provisions safe user-local Node 24+ if necessary, pinned dependencies, Chromium, persistent application location, local dashboard, active OMP plugin and SPECTRE-only tool registrations. It detects and safely migrates owned legacy installations; preserves config/state/backups; checks readiness. Updates stage, snapshot, verify, activate and automatically roll back failed migrations. Uninstall removes only owned components. No manual npm/browser/OMP linking/AGENTS editing should remain on the standard happy path. Focused approval only for required privileged, unowned, privacy-sensitive or destructive changes.

**Current known gap:** main's `install.sh` currently requires OMP/npm/Node, links from its extracted working directory and does not automatically install browser binaries; `spectre-lifecycle.mjs` currently needs explicit update source/target paths and does not unregister the OMP plugin on uninstall. These preview behaviors MUST be replaced for GA; don't label them completed.

**Versioning:** v3.0.0-preview.1 is the verified initial baseline; GA is a release target, not a claimed current build. Do not publish releases or merge the default branch without authorized release procedure.

## Milestone order and gates

- **M0:** implementation architecture, typed contracts, security model and real fixture; record existing capabilities and tests.
- **M1:** actual Live Lab dashboard browser view and action feed; operator can watch real changes.
- **M2:** live CSS scratchpad, computed-style inspection, undo/redo/reset, responsive viewport and isolated persisted experiment history.
- **M3:** candidate context isolation, fair A/B/C snapshots and visual comparison in dashboard.
- **M4:** adaptive multi-agent design/review/repair loop with workflowz integration where qualified.
- **M5:** source-promotion protocol and clean-browser verification with impacted Playwright testing.
- **M6:** SPECTRE command/tool/CLI/skill cutover, legacy interface **removal**, migration/compatibility tests.
- **M7:** genuinely one-command Linux install/update/uninstall; automatic runtime/Chromium/OMP setup, old-plugin migration, transactional updates/rollback, default data-preserving uninstall and LIFE-01–LIFE-14 gates, plus end-to-end security/privacy/observability/performance and documented GA readiness.

After every milestone, record actual tested behaviors, screenshots or measurement IDs, failures and unresolved defects. Continue until specified gates pass or a precise genuine blocker remains, without claiming an asynchronous future completion. Preserve existing working code and unrelated worktrees.

## Minimum end-to-end demo

On an authorized local test page:
1. Run `/spectre lab` and open the operator dashboard.
2. Show an actual browser element, inspect its computed width, margin and color.
3. Change its width, opacity and color **five times**, each shown on the live dashboard; no source edits, no browser restarts.
4. Undo/reset, confirm initial computed style and geometry.
5. Launch isolated alternate candidates for geometry, mask and animation; watch their separate browser streams; independently review.
6. Accept a candidate; sole integrator writes a minimal source patch.
7. Verify in a clean browser with NO injected styles, on desktop/mobile and reduced-motion as applicable; run impacted tests.
8. Demonstrate cancel/reconnect/stale frame behavior and cleanup; show dashboard progress and candidate history.
9. Run SPECTRE GA naming tests: `spectre`, `/spectre`, `spectre_manage`, `spectre_lab`, and `spectre` skill exist; legacy `/pw-fast`, `playwright_fast` and old binaries/skills are **not** registered or shipped. Browser QA behavior remains intact.
10. Demonstrate the entire lifecycle from outside the checkout: release bootstrap installs working CLI/browser/dashboard/OMP without manual dependency commands; `spectre update` handles safe migration and rolls back a simulated failure; `spectre uninstall` removes owned installations and leaves user data intact. Include privileged-dependency/unmanaged-copy safety cases. Pass LIFE-01–LIFE-14.
11. Provide accurate test results, source/commit references, code coverage where available, performance facts and migration/rollback instructions.

## Operator-facing example goal

```text
Use SPECTRE Live Lab to improve the LIMEN heading above the reception desk.
I want to WATCH in the SPECTRE dashboard while you refine it.
Make the welcome sign readable and keep the eerie LIMEN character.
Inspect the actual live CSS, experiment several times without editing source,
and use isolated parallel agents plus independent review if they add value.
Once the result passes mobile, accessibility and visual review, apply the winning
changes to source once and verify in a clean browser without CSS injection.

Make SPECTRE the sole public CLI/OMP tool identity at the SPECTRE 3.0 GA gate:
remove deprecated /pw-fast / playwright_fast / pw-smart entry points only after
SPECTRE replacements pass end-to-end, and document the breaking upgrade.
```
