# SPECTRE Live Lab — Live browser design, experiments and multi-agent review

> **Historical requirements and current-status reference (2026-12-22).** This RFC preserves the PR #2 acceptance contract; it is not an instruction to start or repeat implementation work. Some capabilities exist in the current source and RC3 has local Linux x86-64 candidate evidence, but the complete acceptance criteria below are not established as passed. See [`../release-lifecycle.md`](../release-lifecycle.md) for current release evidence and remaining gates. Treat the RFC requirements as unmet unless that ledger records scoped evidence.


**Status:** Historical RFC / acceptance contract. Original implementation-status statement below described the v3.0.0-preview.1 baseline, not current behavior. Current implementation: **partial**; current source includes Live Lab capabilities and the release ledger records 3/3 local live-lab tests, but full LAB and GA acceptance is not demonstrated.
**Historical repository baseline inspected:** SPECTRE main, v3.0.0-preview.1 (December 2026). The baseline bullets below describe that snapshot only.
**Owner:** SPECTRE; retire deprecated Playwright Fast command/tool/CLI identity at SPECTRE 3.0 GA. Preserve underlying QA behavior during migration, not the old public aliases.  
**Intent:** Make a running browser a live *design playground* for LLMs, and let a human watch agents experiment from the SPECTRE dashboard.

## Product goal

Replace repeated "edit source → restart/reload → inspect → edit source" loops with:

1. Start a project dev server and a managed browser session.
2. Inspect rendered DOM / CSS, select a specific problem, take a baseline screenshot and metrics.
3. Make reversible *temporary* changes to styling in the *same open browser*; watch each refinement live on the dashboard.
4. Explore alternatives in isolated candidate browser contexts, optionally in parallel with separate agents.
5. Have an independent reviewer compare alternatives against explicit acceptance criteria and request focused refinements.
6. Promote the winning experiment to actual source through one integrator.
7. Verify a **fresh, injection-free** browser rendering of that source against the accepted design. Run focused existing QA and record outcomes.

The browser remains open through normal experiment iterations; source files remain untouched until explicit promotion. Normal dev-server HMR is supported, not required for every experiment. Record concrete time / CPU / memory / token evidence, rather than asserting unmeasured speedup.

### Example

"The LIMEN homepage heading is obscuring the welcome sign on the desk. Keep LIMEN's unsettling tone, make the sign readable, and maintain mobile support." Three optional candidate agents try (A) typography/position, (B) opacity/gradient/mask, (C) subtler glitch/animation. An independent reviewer scores visible readability and motion/accessibility, selects a result or asks for a hybrid, and the integrator updates source once.

## Current owner architecture: browser QA modes

SPECTRE owns its pinned Playwright dependency, managed runtime, and browser. Exploratory QA must not install or write consumer packages, lockfiles, `node_modules`, Playwright config, tests, or source.

- **Mode A (default):** explicit authorized URL through `BrowserSessionManager`; inspect DOM, computed CSS/geometry, accessibility roles and bounded control findings; capture desktop/mobile screenshots and redacted console/network errors; verify browser and guardian exit. Optional interactions are limited to five clicks by unique discovered accessible name, with no arbitrary JS or keyboard API.
- **Mode B:** `spectre test --mode managed --url URL` runs a fixed SPECTRE-owned set of content, geometry, and network checks in private per-run XDG state; no consumer files or arbitrary generated test suites. `spectre selftest` remains internal infrastructure diagnosis, not consumer Mode B.
Mode A output reports `accessibility.role_counts`, bounded counts for discovered controls, redacted console errors and network failure/status samples, and up to five typed click results with bounded post-click DOM text. The operations guide defines exact fields and limits; arbitrary JS and keyboard input are not part of the interface.
- **Mode C:** detect and preserve existing project-native Playwright suites/config. `setup` is explicit opt-in for native dependencies; never overwrite an existing config.
Dashboard initialization is separate from Live Lab workflows. On missing auth, check `spectre status` before using `spectre dashboard`; use the first-start path only when no existing or ambiguous SPECTRE service is present. Preserve existing or unverified config, data, credentials, and service ownership records. Treat any generated operator token as secret.

Doctor reports SPECTRE-managed exploratory readiness separately from optional native-suite readiness. Missing native files do not block A/B.

## Current verified baseline

- `src/browser-session.mjs` has Playwright-managed browser contexts with origin restrictions. Its `inspect(..., 'css', { selector })` already returns a bounding box and a small computed-style subset; it is currently **read-only**.
- `src/session-manager.mjs` has explicit state transitions and revision checks.
- `src/service.mjs` has a loopback-only HTTP service, operator-token gated writes, allowed origins and managed Chromium session opening/clicks; don't open an unauthenticated port.
- `src/dashboard.mjs` and `src/dashboard-ui.mjs` have an authenticated dashboard and metadata-only event updates. Browser content is **not** presently streamed.
- `src/evidence.mjs` provides redacted exports; `src/main.ts` registers OMP tools.
- The package pins Playwright; browser binaries are installed as a separate opt-in step.
- The current plugin and dashboard are v3.0.0-preview.1. The legacy v2 Playwright runner remains available *in the preview*. Its public commands/tool identities are to be removed by SPECTRE 3.0 GA, after the canonical replacements are verified.
- No verified live mutation/undo, visual A/B candidate lab, screenshot viewer, agent action feed, source-promotion validator or integrated multi-agent design tournament exists.

The new subsystem must extend these capabilities, not fork another browser automation stack. Playwright controls first; optional Chromium CDP only where needed. Do not open public Chrome remote-debugging endpoints.

## 1. Dashboard: **watch the agents actually work**

Add a permissioned **Live Lab** navigation view, distinguishable from the existing metadata-only Sessions and Runs views. The main screen should show:

- **Live browser viewport:** responsive real view of the running page, including scrolling, animations, clicks and CSS changes. It must label frame age and connection state; never pretend a stale image is live.
- **Inspect overlay:** highlight the element currently being examined, display its selector, box model and dimensions. An optional picker in the viewer lets the operator nominate a target element for the agent; it must not silently click the underlying web application.
- **Change ticker:** concise stream of semantic agent actions, e.g. `header.hero opacity 1 → .63`, `max-width 980px → 860px`, with agent identity and experiment revision. Avoid dumping chain-of-thought or model internals.
- **Active agents:** show each agent's candidate name, state (investigating / experimenting / reviewing / integrating / validating), last operation and error/blocked indicators. Human observer can follow one stream or switch views.
- **Candidate compare:** optionally show up to three isolated live views or thumbnail strips and a locked baseline; support before/after swipe, side-by-side and image difference/overlay.
- **Decision trail:** objective + acceptance criteria + reviewer verdict, with concrete pass/fail measurements, revision numbers, and requests for another bounded design round.
- **Scratchpad inspector:** operator-accessible computed styles, layout metrics and validated transient CSS property/value experiments, undo/redo/reset, snapshot capture and candidate fork. Support a safe viewer-only role separate from mutating roles.
- **Source integration:** show suggested source diff/affected files and **separate** "Implement winner" and "Verify clean source" statuses. Do not label source implementation complete merely because the injected result looks good.
- **Timeline:** record experiment iterations, screenshots/metrics, rejected candidates, winning result, tests, timing, and cleanup.

**Viewer modes:** Follow director, Follow agent A/B/C, Side-by-side, Review, and Final verification. Default Follow director. Support 1–3 candidate streams without overwhelming smaller screens. Mobile dashboard shows one preview and a candidate selector; do not render three illegible thumbnails as the only option.

**Near-live delivery:** Reuse the authenticated event stream for action/state changes. MVP can use targeted, on-change screenshot frames with bounded refresh; later offer Chromium CDP screencast if a **measured** advantage justifies complexity. Offer idle-low, action-responsive frame rates; target 2–4 useful frames/s in MVP with low latency on changes, and permit a higher-rate mode only when stable. Drop obsolete frames with backpressure. Never queue unbounded frames or store continuous video by default. Full-page/region snapshots are captured independently for evidence.

**Important architectural gap:** dashboard and browser service can run as distinct processes. Implement an explicit, narrow local bridge (authenticated loopback/IPC or shared server adaptation) between the managed browser session and the authorized dashboard viewer. An event sourced only from SQLite metadata is **not** a live preview. Authenticate **every** screenshot/frame request and prevent path traversal, caching, cross-origin access, script injection and role escalation. No operator/service secrets in dashboard JS.

**Operator controls:** Pausing live preview does not stop the worker; stopping/canceling an experiment does. Any user takeover or click that affects the target site requires explicit approval and a single-writer coordination protocol, not blind concurrent control. Provide graceful reconnect, clear offline/stale labels, and opt-in per-session image retention.

## 2. Core Lab contract

Prefer a new typed `spectre_lab` OMP tool plus explicit local endpoints and `spectre lab ...` CLI entry point. Implement `/spectre` as the canonical OMP command with `/spectre lab`, `/spectre test`, `/spectre doctor` and appropriate subcommands; verify actual registration and parameters against the installed OMP version. Suggested operations:

- `start`: bind authorized project, dev-server URL, origin allowlist, browser engine, viewport and baseline hash; open/reuse managed session.
- `inspect`: target by stable selector/element reference; return match count, DOM neighborhood, accessible name, box model, computed styles, CSS variables, overflow, text visibility/occlusion evidence, focus and console errors. Bound all returns. Report whether selector is ambiguous.
- `patch`: apply a *typed, validated* CSS rule set to one named candidate, returning revision, computed-style changes and layout measurements. Source files stay byte-for-byte unchanged.
- `undo` / `redo` / `reset` / `history`: reversible candidate-specific experiments with optimistic concurrency revision guards.
- `viewport`: change viewport, DPR, reduced-motion mode and optional emulated device safely, preserving or reapplying only valid candidate experiments.
- `capture`: private screenshot or cropped-region evidence ref, viewport, dimensions, relevant console/network findings, confidence/staleness status and content hash.
- `fork`: create isolated context(s) from the *same* deterministic baseline and known data fixtures. Warn when authentication, live backend state or animation nondeterminism compromises comparability.
- `compare`: compare candidate metrics and screenshots at identical viewport, state and timing; record non-comparable trials honestly.
- `export`: generate proposed CSS/source diff with selector provenance and uncertainty, never claim an injected style is automatically authoritative source.
- `verify-source`: reload in a **clean** context without any SPECTRE injection, run affected Playwright checks and compare against the accepted candidate.
- `close`: close contexts, dispose browser handles, clear active streams and release resources.

All API schemas must define errors, idempotency keys, document generations, session revision guards, limits, timeouts and cancellation. Preserve current browser-click authorization. For the first implementation, do not add a generic remote JS-eval endpoint; expose narrow structured operations. An agent can measure CSS via controlled browser-internal functions, with selectors and returned fields validated.

## 3. Style injection semantics

- A named candidate owns its own isolated Playwright browser context, DOM and temporary stylesheet.
- Apply structured declarations (selector, media condition, CSS property, value) into a managed, replaceable stylesheet; do not create ever-growing override stacks.
- Validate CSS strictly. Initially permit a documented set of presentation properties; disallow `@import`, external `url()`, network resources, `expression()`, hidden executable content and arbitrary script injection. Expand permissions only with audited design and explicit authority.
- Prefer stable element selectors, classes and CSS variables over long generated selectors; resolve shadow DOM explicitly or mark unsupported.
- Persist patch manifests / history separately from runtime browser objects. Handle SPA navigation, full reload and HMR by replaying active experiments only in allowlisted targets after document readiness; give clear indication if a target no longer matches.
- Undo/reset removes only SPECTRE-owned rules and restores original visible behavior. Never mutate original site CSS files when running experiments.
- A crash may restore experiment *manifest* into a new browser; never misrepresent a restarted browser as the original live session.
- CSS pseudo-state experimentation (hover/focus) is a later capability where appropriate. Mouse and keyboard behaviors still require real functional checks.

## 4. Adaptive multi-agent design/review loop

Use workflowz or OMP's installed workflow orchestration when **verified present**; avoid hardcoding an unverified workflow API. One director owns scope and decision gates. Source changes are performed by one integrator only.

```text
START: director freezes target URL, source commit/hash, baseline image,
       viewport states, acceptance checks, candidate/iteration/token budgets
                     |
       complexity / value decision
                     |
    simple --> single live designer --> fast independent check if needed
    complex -> A geometry --> isolated context A ---+
               B colour/masking -> context B --------+--> measured gates
               C animation -> context C (optional) --+       |
                                                  independent reviewer
                                                        |
                                        ACCEPT / TARGETED REVISION / STOP
                                                        |
                                                  single integrator
                                                        |
                                    fresh no-injection browser + QA checks
                                                        |
                                          evidence + reported verdict
```

- Avoid speculative parallelism when one agent can refine a property faster.
- Candidate agents may edit **only their own ephemeral browser candidate** until the integration stage. They must not share a mutable page, origin storage/account fixture or source working tree.
- Reviewer receives a short frozen brief, screenshot pairs, metrics and candidate manifests; reviewer is distinct from the author when available. Reviewer must give actionable focused feedback rather than aesthetic unsupported assertions.
- The director can request a second round on a narrow issue, with a default limit of 2 repair rounds and explicit total time/tool/token ceilings. Stop on verified acceptance, no measurable improvement, deadline or genuine blocker.
- Parallelize captures, independent visual critique and separate candidate experiments whenever safe. Serialize shared source changes.
- New candidate agents inherit *the same* initial source revision and state and must not secretly see or mutate a different baseline.
- Distinguish deterministic objective checks (overflow, clipped text, contrast estimate, broken controls) from subjective visual judgment (mood, legibility over a photographic image).
- Use concise event/metric deltas and cropped screenshots for agent prompts; preserve rich evidence locally only when required.
- Include a policy to verify independent reviewers before source promotion and an optional user-approval gate for high-stakes design decisions.

## 5. Correctness, security and privacy

1. **Separation:** existing dashboard metadata access must not imply permission to view page pixels or perform style mutations. Live preview is off by default. Dedicated least-privilege per-session viewer grants; editor/operator grants separately.
2. **Origins:** default target local authorized development origins. Explicit allowlist controls remote targets; no wildcard hosts. Preserve DNS/rebinding and cross-origin navigation protections. Production-site styling is opt-in and non-persistent.
3. **Screenshots:** may contain authenticated or private page data. Stream privately over authorized channels; no persistent capture / cross-device sharing unless explicitly enabled. Clear frames on close; redact or exclude sensitive surfaces when configured. Use TLS for LAN viewers.
4. **Mutations:** CSS only at first; no unrestricted JavaScript, shell execution, arbitrary file writes, login submission, payment/other destructive actions.
5. **Auditability:** record run IDs, candidate IDs, revision checks, the chosen hypothesis, exactly what style was applied, source version and output artifact hashes. Securely redact private evidence exports.
6. **Lifecycle:** handle viewer disconnect, service crash, timeout, canceled workers, stale references and failed reloads without leaking contexts or falsely retaining "LIVE" status.
7. **Performance:** bound browser contexts, screenshots/frame bytes, streaming bandwidth, FPS, context CPU and memory, queue depth, token-output sizes and test concurrency. Profile the dashboard as well as the target app.
8. **No quality shortcut:** injection results are prototypes. A clean browser without injected CSS must verify the integrated source; include mobile, keyboard, reduced motion and relevant states.

## 6. SPECTRE 3.0 GA: one name, one public interface

This **Live Lab milestone is the cutover point** from the historical *OMP Playwright Fast* product identity to **SPECTRE**. No long-lived aliases, dual command trees, or parallel legacy skills should ship in SPECTRE 3.0 GA. Keep the test engine and verified functionality; delete the deprecated public entry points only after the SPECTRE equivalents work end-to-end.

Canonical public API at GA:

| Deprecated preview/v2 interface | SPECTRE GA replacement | Requirement |
| --- | --- | --- |
| `/pw-fast` | `/spectre` (`/spectre test`, `/spectre plan`, `/spectre doctor`, `/spectre lab`) | One discoverable OMP command with complete usage/help |
| `playwright_fast` | `spectre_manage` for QA/administration and `spectre_lab` for live browser work | Typed model-callable tools; ensure full former run/setup/plan/doctor/matrix functionality is available, via explicit SPECTRE operations |
| `omp-pw-fast` and `bin/pw-smart.mjs` | `spectre` (canonical bin) and `bin/spectre.mjs` | Port existing CLI runner implementation behind the new identity; no old executable name in the GA package |
| `skills/playwright-fast`, `/skill:playwright-fast` | `skills/spectre`, `/skill:spectre` | Rename skill metadata, templates, skill discovery hints, install/uninstall, and agent guidance |
| `pw-fast.sh` and related legacy scripts | Supported `spectre` CLI equivalents, or remove when unneeded | No dead wrappers or hidden command aliases |
| `AGENTS.snippet.md` and README instructions referencing Playwright Fast | SPECTRE-only guidance | No stale training instructions causing the model to invoke removed tools |

Implementation policy:

1. **Introduce** the canonical SPECTRE commands/tools and use them for all new Live Lab milestones from the beginning; do not create new `pw-*` endpoints.
2. **Feature parity before removal:** map all supported legacy test actions and options to the canonical `spectre` CLI and `spectre_manage`, preserving test selection, screenshots, reports, logs, impact analysis, worker limits, cancellation and failure propagation. Existing `bin/spectre.mjs` is currently a compatibility adapter to `pw-smart.mjs`; move the engine under a SPECTRE-named internal module before removing that runner.
3. **GA cutover:** explicitly delete/deregister `/pw-fast`, `playwright_fast`, old plugin executable `omp-pw-fast`, old skill paths and `pw-smart.mjs` **from the GA distribution** after the new paths pass real host tests. Do not silently preserve compatibility aliases that could be shadowed by an older install.
4. **Safe upgrades:** document breaking-change notice and exact old→new invocation examples. Installation/update doctor must *detect* old plugin links, duplicate extensions, native skill copies and `AGENTS.md` references, show their paths and guided remediation, but must not delete user-managed files or modify foreign checkouts without explicit authority. Restart OMP after extension replacement; test actual loaded version.
5. **Single source of truth:** manifest, CLI help, plugin tool names, dashboard branding, docs, changelog and tests identify SPECTRE consistently. Accept historical *Playwright* only as the underlying browser automation technology and in migration notes; not as a command brand.
6. **Release gates:** the v3 GA check confirms the SPECTRE command/tool/skill registrations exist and work, the deprecated registrations/aliases are absent, migration instructions work on a v2→v3 fixture, and runtime tests still exercise Chromium/Firefox/WebKit where supported. Never report GA while compatibility fragments remain unintentionally available.
7. **Version and authority:** this is an intentionally breaking API change targeted at **SPECTRE 3.0 GA**. Preview builds may retain old commands until the release gate passes. The RFC itself does not authorize uninstalling a running user's old copy, publishing a release, or merging protected branches.

### Mandatory one-command lifecycle

**SPECTRE 3.0 GA must also make installation, upgrade and uninstall automatic for ordinary users.** The authoritative implementation/acceptance contract is [SPECTRE-ZERO-FRICTION-LIFECYCLE.md](SPECTRE-ZERO-FRICTION-LIFECYCLE.md). Its planned release interface is one bootstrap command followed by `spectre update` and `spectre uninstall` (data preserved by default); the bootstrap release URL is not published yet. Installer must automatically manage safe prerequisites, private Node runtime if needed, pinned Playwright/Chromium, OMP integration, legacy alias migration, config/SQLite backup, secure dashboard startup, health verification, rollback and owned-file cleanup. Never leave the user manually relinking plugins, installing browsers, copying AGENTS snippets, or troubleshooting stale versions. Only genuine privileged, non-owned, privacy-sensitive or destructive steps may require focused confirmation. Preserve active agents/work and prefer user-local installation.

Independent lifecycle gates **LIFE-01 through LIFE-14** are release blockers alongside LAB-01 through LAB-12. A successful build in a developer's checkout does not prove the supported install/update/uninstall path.

## 7. Incremental implementation milestones

**M0 — Preflight/contracts.** Verify the current repository/OMP compatibility, exact sessions/dashboard architecture and browser capabilities. Freeze schemas, permission boundary, baseline performance, LAB-01–LAB-12 and LIFE-01–LIFE-14 acceptance tests; audit existing install.sh and spectre-lifecycle.mjs early so release packaging does not become an afterthought. Do not overwrite existing work or silently reconfigure the host.

**M1 — Real Live Viewer (must be first visible deliverable).** Add a dashboard Live Lab view; connect an authorized managed Chromium session; display genuine screenshots that update on agent actions and are visibly marked LIVE/stale. Show action/event ticker and inspector target highlight. Verify there is no mock video, leaked bearer token, open CDP port or unreadable mobile layout.

**M2 — Scratchpad refinement.** Add read-only expanded CSS inspection, validated live style patch, replace, undo, reset, viewport control and persistent experiment manifest. Demonstrate repeated CSS refinement without touching source.

**M3 — Candidate branches and visual compare.** Add context isolation, fork, screenshots, dashboard 2/3-up comparisons, reproducibility checks, screenshot diff and review evidence.

**M4 — Focused multi-agent review workflow.** Adaptive one/two/three-agent routing and independent review, bounded iteration, structured verdicts, orchestration adapter where supported, safe serial integration.

**M5 — Source promotion and clean verification.** Trace accepted declarations to source, produce proposal, change code via sole integrator, remove injections and run clean-browser Playwright QA. Record mismatches and rollback.

**M6 — SPECTRE consolidation and breaking-name cutover.** Remove the deprecated /pw-fast, playwright_fast, omp-pw-fast, pw-smart and playwright-fast skill interfaces from the GA package, after establishing full parity in /spectre, spectre_manage, spectre_lab and the canonical spectre CLI. Ensure no old labels remain in active command/help/discovery surfaces; retain only explicit migration notes. The automatic installer/updater must identify, back up and migrate owned legacy instances; report ambiguous foreign conflicts with focused permission rather than requiring manual surgery. Verify absence of legacy registrations, no loss of QA functionality, and actual loaded OMP plugin identity.

**M7 — One-command lifecycle, hardening and SPECTRE 3.0 GA readiness.** Implement the complete zero-friction lifecycle contract: build and verify versioned release bootstrap asset, one-command install, automatic safe prerequisites and Chromium, owned OMP integration/migration, one-command update with transactional backup/health rollback, and one-command uninstall with default data preservation. Run LIFE-01–LIFE-14 on clean and upgrade fixtures, plus auth/LAN/TLS, origin redirects, cancellation, frame backpressure, resource leaks, package parity, documentation and responsive QA. No GA claim until M6 cutover, real live browser demo **and** automatic lifecycle gates are proven. Keep incomplete features explicitly labelled preview.

### Acceptance tests (minimum)

- **LAB-01:** Agent can adjust an element's width/opacity/colour at least 5 times in one running Chromium session; watcher sees every change; no application source byte changes before promotion.
- **LAB-02:** Dashboard displays *actual current page frames* and action metadata; labels disconnected or stale views correctly; a viewer can switch between candidates and inspect highlighted element geometry.
- **LAB-03:** Undo/reset restores baseline styling. Active experimental CSS replays after documented reloads; invalid selectors are reported rather than assumed applied.
- **LAB-04:** 3 concurrent candidate contexts at same source baseline show no CSS, cookie, localStorage, fixture, or browser-event leakage. Agents cannot modify each other's candidate.
- **LAB-05:** Reviewer compares identical viewports and includes concrete pass/fail evidence, including unresolved problems; a targeted repair iteration produces a new revision and a documented verdict.
- **LAB-06:** Human operator can see agent A/B/C, the review transition, source integration, final clean verification, failure and cancellation on the dashboard.
- **LAB-07:** Source integration is not accepted if it matches only while injection is enabled or if the underlying source hash changed unexpectedly.
- **LAB-08:** Mobile desktop layouts, reduced motion, keyboard focus, CSS overflow and console/network sanity are checked where relevant.
- **LAB-09:** Unauthorized watcher cannot obtain frames; viewer role cannot mutate, public/LAN exposure does not grant operator authority, no content escapes via evidence export.
- **LAB-10:** High-rate sessions remain within configurable frame bandwidth/memory and backpressure budgets; all browser contexts and handles close upon cancellation/shutdown.
- **LAB-11:** Existing browser QA features (impact selection, runner, evidence, cancellation, browser matrix) remain functional through the **SPECTRE** interfaces; all canonical tool/CLI/skill/command registrations pass in the actual OMP host. Deprecated /pw-fast, playwright_fast, pw-smart/omp-pw-fast and legacy skill registrations are *absent* in the GA distribution; a migration diagnostic identifies stale user-installed versions.
- **LAB-12:** A real app demonstrator proves initial render → repeated live experimentation → review → source patch → clean verification; retain evidence and timestamped metrics.

**Lifecycle acceptance:** Run LIFE-01–LIFE-14 from the linked lifecycle contract, including installed-from-outside-repo, Node runtime bootstrap, Chromium installation, running OMP migration, update failure rollback, and uninstall-with-data-retained.

**Measurement:** Record wall-clock time from first change to verified source, number of source edits/browser launches, browser CPU/memory, agent tokens if obtainable, screenshots/frame rate, retry count, and operator interactions. Compare against a scripted traditional edit/rebuild workflow, using the same task and environment; publish facts, not invented savings.

## 8. Recommended end-state UX

Typical OMP instruction:

```text
Use SPECTRE Live Lab to refine the LIMEN heading over the desk.
Keep the welcome sign readable, preserve the atmosphere, and work on mobile.
Let me watch it live on the SPECTRE dashboard.
Use an independent reviewer; only parallelize competing design ideas when helpful.
Experiment in browser memory first, then integrate and verify source without injection.
```

The dashboard should initially show:
```text
SPECTRE / Live Lab                                      ● LIVE
Project: LIMEN       Page: OBS-0005       Browser: Chromium
Watching: [Director] [A: Geometry] [B: Mask] [C: Motion] [Compare]
┌──────────────────────────────────────┬──────────────────────┐
│       ACTUAL LIVE BROWSER            │ INSPECT              │
│    [selected element outline]        │ .observation-title   │
│                                      │ width   920 → 800px  │
│                                      │ opacity 1 → .72      │
├──────────────────────────────────────┤----------------------┤
│ Candidate A    Candidate B     C     │ Agent action stream  │
│ Preview/live   Preview/live   Preview│ Reviewer verdict     │
└──────────────────────────────────────┴──────────────────────┘
[baseline] [undo] [redo] [compare] [export candidate] [verify clean]
```

The viewer is not a fake static mockup: implementation must render real frames from authorized SPECTRE browser sessions, with revision-aware overlays and meaningful live status.

## 9. Explicit exclusions in first release

Do not implement a general remote desktop, general-purpose arbitrary DevTools script injection, public proxy, remote browser cloud, autonomous purchase/login workflow, desktop screen capture, persistent video recording by default, cross-account browser collaboration or automatic push/merge. Broader browser engine support may follow qualification; Chromium is enough for the first live playground. Use existing GitHub permissions/policies for any future publication.

## Permanent architecture cross-reference

SPECTRE Live Lab depends on the mandatory, model-independent SPECTRE health and self-test contract in `docs/rfcs/SPECTRE-MODEL-INDEPENDENT-SELFTEST.md` (SELF-01–SELF-10). A test host without authorized LLM inference must still qualify the local browser and dashboard with a shipped deterministic fixture; real OMP registration and model-backed invocation remain separate evidence levels. This is a release gate, not an optional later enhancement.

## Definition of done

The visible dashboard and agent tool both work in a clean SPECTRE installation, not merely in unit mocks. A person can **watch the live browser update repeatedly**, inspect the CSS experiments, compare independent candidates, see a real reviewer decision, and see the final source-render match without any injected style. All tests and honest limitations documented; preserve original browser test behavior behind **SPECTRE-only** public interfaces, with the GA migration gate and deprecated-command removal verified.
