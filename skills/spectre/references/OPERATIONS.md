# SPECTRE QA operations

## Test profiles

- `quick` runs all tests on the selected browser.
- `smoke` selects tests tagged `@smoke`.
- `affected` selects known directly importing tests. It falls back to all selected-browser tests when changes, config, or imports make impact uncertain.
- `failed` uses the project's native last-failed selection on Chromium.
- `matrix` runs projects configured in Playwright.
- `full` runs all configured projects and tests.

A project config may name browser projects differently. Check the config before requesting a matrix. A matrix run does not prove support for browsers absent from that config.

## Install project test dependencies

`setup` uses the existing lockfile manager. When multiple lockfiles exist, SPECTRE selects pnpm, then yarn, then bun, then npm. Resolve conflicting lockfiles in the project before setup.

SPECTRE installs the Playwright package only when it is missing. Browser binaries share Playwright's operating-system cache. Install only the browsers required by the project. `--with-deps` may install privileged Linux packages and requires explicit approval.

SPECTRE preserves the project's existing Playwright config. Add `webServer` there when tests need SPECTRE or another process to start the application. SPECTRE does not discover arbitrary application servers.

## Bound test concurrency

The default worker count uses CPU and available memory and is capped at four. Pass `--workers N` to set a value from 1 through 32. Reduce workers when the application, database, or host cannot handle parallel requests.

Keep mutable accounts and fixtures separate across workers. Use unique per-test data. Share read-only account state only when the application permits it.

## Read failure evidence

SPECTRE stores the latest run report, console output, and bounded history under `.playwright-fast/`. Use `spectre debug --lines N` to read the latest console output. Reports retain the selected test scope, exit status, timings, and failure samples.

Keep model output concise. Report the browser project, test path, exact failure, and evidence path. Use screenshots or traces only when the project config produced them.

## Keep visual and accessibility checks meaningful

Pin viewport, fonts, locale, timezone, and other state that affects screenshots. Mask only values that are genuinely dynamic. Never auto-accept changed baselines.

Use accessible names and roles for interaction tests. Add a dedicated accessibility audit for relevant changes. A smoke test does not prove full WCAG conformance.

Use real browser tests for critical journeys. Mocks can make deterministic unit-level checks, but they do not replace application integration.

## Know the limits

`affected` is conservative test selection, not a complete application dependency graph. It falls back to all tests when uncertain.

`matrix` and `full` use only projects configured in the application. Playwright's Firefox and WebKit builds do not replace device-specific production checks.

SPECTRE does not install non-Playwright project dependencies, provision application credentials, or change application source during temporary Live Lab experiments. Source promotion requires a separate accepted-candidate step.
