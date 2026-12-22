# SPECTRE QA operations

## Test profiles

- `quick` runs all tests on the selected browser.
- `smoke` selects tests tagged `@smoke`.
- `affected` selects known directly importing tests. It falls back to all selected-browser tests when changes, config, or imports make impact uncertain.
- `failed` uses the project's native last-failed selection on Chromium.
- `matrix` runs projects configured in Playwright.
- `full` runs all configured projects and tests.

A project config may name browser projects differently. Check the config before requesting a matrix. A matrix run does not prove support for browsers absent from that config.

## Managed and project-native modes

Mode A `explore --url` uses SPECTRE-owned Playwright/Chromium and `BrowserSessionManager`, with bounded accessibility/control summaries and redacted console/network findings. Optional `--click ACCESSIBLE_NAME` steps are capped at five and match a unique discovered control; no arbitrary JavaScript or keyboard action is exposed. Mode B `test --mode managed --url` runs the fixed SPECTRE-owned desktop/mobile content, geometry, and network checks in private per-run XDG state; it does not generate arbitrary suites. Neither mode requires or writes consumer package/config/test files. `selftest` is SPECTRE infrastructure diagnosis, not consumer Mode B.

Mode C uses an existing project-native Playwright suite and config. SPECTRE does not overwrite either. `setup` is an explicit Mode C opt-in: it uses the project's existing lockfile manager and may add project dependencies only after the user requests setup. It does not create or replace a Playwright config.

`doctor` reports managed SPECTRE browser readiness separately from optional native suite readiness. Missing native dependencies/config do not block Modes A/B.

## Mode A report

`accessibility` contains `role_counts`, control counts (`count`, `visible`, `enabled`, `unnamed`, `kind_counts`), and `truncated`; labels are not returned. Control discovery is capped at 64.

`console` contains `counts`, `error_count`, up to 10 redacted `errors` capped at 512 characters each, and `truncated`. `network` contains `request_count`, `response_status_counts`, `http_error_count`, up to 10 status-only `http_errors`, `request_failure_count`, up to 10 `request_failures` (`method`, `resource_type`, redacted `reason`, capped at 512 characters), and `truncated`.

`interactions` contains up to five `{step, action, status, title, body_text}` results. Titles and post-click text are redacted and capped at 512 characters; failures include a bounded `reason` and `message`. Input supports only `{action: "click", accessible_name: ...}` and requires exactly one visible, enabled match. No arbitrary JavaScript or keyboard operation is accepted.
Managed `explore` and `test --mode managed` forward SIGINT/SIGTERM to the owned runner. They return a cancelled report and exit 130/143 after cleanup; unverified cleanup reports failed and exits 1.

## Dashboard first startup

Live Lab requires dashboard authentication. If it is missing, check `spectre status`. Use `spectre dashboard` only for first startup when no existing or ambiguous SPECTRE service is present. Do not repair or replace existing config, data, credentials, or an unverified service registry. First startup can print an operator token; keep it private.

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
