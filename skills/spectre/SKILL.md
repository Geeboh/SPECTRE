---
name: spectre
description: Use SPECTRE for Playwright QA, live browser design experiments, candidate review, and verified source promotion.
---

# SPECTRE

SPECTRE provides browser QA and Live Lab through one OMP plugin.

## Browser QA

- Use `/spectre doctor` to inspect the project and runtime.
- Use `/spectre plan --profile affected` before a costly run.
- Use `/spectre test --profile affected --browser chromium` for focused verification.
- Use `/spectre setup --browser chromium` when project Playwright dependencies or browsers are missing. `--with-deps` can change OS packages and needs explicit approval.
- Use `/spectre test --profile matrix` for configured browser projects. Confirm the project config includes Chromium, Firefox, and WebKit.
- Use `/spectre debug --lines 80` to inspect captured console output.
- Prefer `spectre` CLI equivalents for repeatable shell workflows. Report skipped tests, selected scope, failures, and evidence paths accurately.

## Live Lab

- Use `/spectre lab <goal>` and `spectre_lab` for an explicit live design workflow.
- Inspect rendered DOM, computed CSS, and element geometry in the persistent managed browser session.
- Apply typed, temporary CSS edits in the session. Use undo, redo, and reset; do not change application source during experiments.
- For a small refinement, use one qualified, low-cost agent and quick verification. Do not start a multi-agent tournament.
- For subjective or complex refinements, freeze the baseline, viewport, and page state. Use OMP `task` to assign up to three isolated candidates distinct hypotheses, each with its own browser context, storage, and CSS scratchpad. Compare candidates against the frozen baseline, then assign an independent reviewer. Run deterministic checks before review and allow at most two targeted repair rounds.
- Candidate agents may edit only their own CSS scratchpads. They must not edit shared application source. Use bounded sequential work when OMP `task` is unavailable. Only the integrator may promote accepted changes to source.
- Promote only reviewed candidate CSS through the SPECTRE source-promotion flow. A fresh browser without injected styles must verify the resulting source.
- Dashboard page pixels are authenticated, session-scoped data. Do not make them public or expose raw CDP access.

## Verification

- Test the actual application in a real browser, not only mocked services.
- Check desktop, tablet, mobile, keyboard/accessibility behavior, reduced motion, errors, and visual regressions when affected.
- Keep browser use bounded. Stop cancelled work, close managed sessions, and report stale or disconnected previews.
