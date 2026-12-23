---
name: spectre
description: Use SPECTRE for Playwright QA, live browser design experiments, candidate review, and verified source promotion.
---

# SPECTRE

SPECTRE provides browser QA and Live Lab through one OMP plugin.
## Install and update

- Public bootstrap URLs are planned, not operational until owner-authorized publication. See README for stable and tag-specific commands; the URL pins the bootstrap tag.
- For ongoing updates, use `spectre update`; `spectre update --check` is read-only. Stable excludes prereleases. `--channel prerelease` tracks the highest non-draft supported SemVer release and can move to a newer stable release; updates never downgrade. Supported tags use `vMAJOR.MINOR.PATCH[-identifiers]`; build metadata is rejected.
- Use `spectre update --source PATH` for a local candidate. This avoids GitHub release discovery, but dependency or browser provisioning may still need network access or existing caches. Do not claim full offline support.
- RC3 is immutable. Migrate once from a checksum-verified corrected RC4 package with `./install.sh --plugin`, then use the installed `spectre` launcher. `spectre uninstall` removes owned components and retains user data unless purge is separately confirmed.
- Only Linux x86-64 is qualified. Do not claim public bootstrap availability, newer-release acquisition, or actual model-backed native OMP invocation.

## Browser QA

- Use `/spectre doctor` to distinguish SPECTRE-managed exploratory readiness from optional project-native suite readiness.
- In Mode C, use `/spectre plan --profile affected` before a costly project-native run.
- In Mode C, use `/spectre test --profile affected --browser chromium` for project-native focused verification.
- Use `/spectre setup --browser chromium` only when the user explicitly requests project-native Playwright setup. It may add dependencies to that project; never use it to enable exploratory QA.
- In Mode C, use `/spectre test --profile matrix` only for configured native browser projects. Confirm the existing project config includes required engines.
- Use `/spectre debug --lines 80` to inspect captured console output.
- Prefer `spectre` CLI equivalents for repeatable shell workflows. Report skipped tests, selected scope, failures, and evidence paths accurately.
- `affected` selection is conservative and can fall back to the full selected-browser suite; zero selected tests are not a pass.

## Browser QA modes

- **Mode A (default):** use `/spectre explore <authorized-http(s)-url>` or `spectre explore --url URL`. SPECTRE-owned Playwright/Chromium and `BrowserSessionManager` inspect DOM, computed CSS/geometry, accessibility/control summaries, desktop/mobile, and bounded redacted console/network findings. Up to five `--click ACCESSIBLE_NAME` steps click unique discovered controls; arbitrary JavaScript and keyboard actions are not exposed.
- **Mode B:** use `spectre test --mode managed --url URL` for the fixed SPECTRE-owned desktop/mobile content, geometry, and network checks. It uses private per-run XDG workspace and no consumer config/tests. It does not generate arbitrary suites; `selftest` is internal infrastructure diagnosis, not consumer Mode B.
- **Mode C:** use `spectre test` only for a detected existing project-native suite. Preserve its config and dependencies. `setup` is opt-in and never overwrites project config.
- `doctor` distinguishes managed exploratory readiness from optional project-native readiness. Missing native suite is not an error for Modes A/B.
- Typed interactions accept up to five `click` steps by unique accessible name. No arbitrary JavaScript or keyboard input. See the operations guide for report fields and caps.

## Live Lab

- Use `/spectre lab <goal>` and `spectre_lab` for an explicit live design workflow.
- Inspect rendered DOM, computed CSS, and element geometry in the persistent managed browser session.
- Apply typed, temporary CSS edits in the session. Use undo, redo, and reset; do not change application source during experiments.
- For a small refinement, use one qualified, low-cost agent and quick verification. Do not start a multi-agent tournament.
- For subjective or complex refinements, freeze the baseline, viewport, and page state. Use OMP `task` to assign up to three isolated candidates distinct hypotheses, each with its own browser context, storage, and CSS scratchpad. Compare candidates against the frozen baseline, then assign an independent reviewer. Run deterministic checks before review and allow at most two targeted repair rounds.
- Candidate agents may edit only their own CSS scratchpads. They must not edit shared application source. Use bounded sequential work when OMP `task` is unavailable. Only the integrator may promote accepted changes to source.
- Promote only reviewed candidate CSS through the SPECTRE source-promotion flow. A fresh browser without injected styles must verify the resulting source.
- Dashboard page pixels are authenticated, session-scoped data. Do not make them public or expose raw CDP access.
- When status reports an unverified service registry, use `spectre service-registry recover-empty --json` only for a receipt-only device mismatch with no active service, lifecycle transaction, or listener. Recovery preserves the receipt backup and refuses ambiguous or non-empty state. Then use `spectre dashboard`.
- If Live Lab reports missing dashboard auth, check `spectre status`. Use `spectre dashboard` only when no service is active or ambiguous; use registry recovery only when its strict receipt-only checks pass. Preserve unclear config and data. Treat any first-start operator token as a secret.
- If native Lab reports no operator credential, use `spectre dashboard --provision-operator` only with an existing valid config. It preserves administrator and other credentials, prints no token, refuses an existing operator, and requires dashboard restart to load the role.

- If dashboard startup finds an existing promotion socket, use `spectre dashboard --recover-stale-promotion-socket`. It quarantines only a private socket with no listener and refuses active or ambiguous paths.
## Verification

- Test the actual application in a real browser, not only mocked services.
- Check desktop, tablet, mobile, keyboard/accessibility behavior, reduced motion, errors, and visual regressions when affected.
- Keep browser use bounded. Stop cancelled work, close managed sessions, and report stale or disconnected previews.
