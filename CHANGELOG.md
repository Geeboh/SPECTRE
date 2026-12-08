# v3.0.0-preview.1 — SPECTRE core preview
- Keep existing v2 Playwright workflows available through `pw-smart` and `/pw-fast`; identify the plugin as v3.0.0-preview.1 and its runner as v2.0.3.
- Link installation provisions pinned plugin dependencies with `npm ci --ignore-scripts` when absent, without installing OS packages or browser binaries.


- Require Node.js 24+ for the v3.0.0-preview.1 OMP extension; the v2.0.3 runner remains directly usable with Node 20 and 22.
- Add the v3 core-preview dashboard launcher through `node bin/spectre.mjs dashboard` and `node bin/spectre-dashboard.mjs`, with `--lan`, `--insecure-lan`, `--tls-cert PATH`, `--tls-key PATH`, `--host`, `--port`, `--config`, and `--data`. Loopback remains the default; `--lan` is required for a private LAN bind. Supplied certificate and key paths enable HTTPS LAN access; `--insecure-lan` explicitly opts into non-loopback HTTP and cannot be combined with TLS. The first start prints one administrator token, and hashed config credentials bind roles on the server.
- Add loopback metadata sessions and explicit Chromium sessions through `browser_open`. Main-document control discovery is bounded and read-only. Browser clicks and actions are not supported; the LAN dashboard shares a private SQLite database with a loopback-only service and opens no browser debug port.
- Document SQLite backup and restore with `spectre backup --data PATH --out PATH` and `spectre restore --data PATH --from PATH`. Backup and replacement restore use SQLite's backup API, refuse overwrite, and require a new `--backup PATH` when replacing existing data. v2 `pw-smart` and `/pw-fast` commands remain available. Cross-device LAN access needs manual testing per network; optional M5/M6 adapters are not included. This remains a preview, not a GA claim.
- Add the local `spectre benchmark --iterations N --out PATH` baseline harness with package, commit, browser, cache, fixture, cold/warm, CPU, RSS, failure, retry, and artifact hash evidence. It reports no speedup claim.


# v2.0.3 — Debug console inspection

- Add `debug --lines N` to inspect the latest Playwright stdout/stderr capture.

# v2.0.2 — Loaded-version and setup diagnostics

- Add `/pw-fast version` (in-process, no model/tool subprocess) and `playwright_fast({action:'version'})` with extension path and Node command.
- Include v2.0.2 version marker in all successful tool outputs and JSON CLI plans/doctor.
- Add read-only `scripts/diagnose-install.mjs` to detect project/global stale plugin links and duplicate native extensions.
- Explicitly document full OMP process restart for extension updates and project-scoped plugin shadowing.
- Add regression test for `setup --browser all` through both runner and extension, and tests for diagnostics.
- Allow `doctor` and `version` without project `package.json` (setup/run still require a project).

# Changelog

## v2.0.1 — runtime hotfix

- **Fix:** extension launches Playwright CLI via `node`, not OMP/Bun `process.execPath`.
- **Fix:** non-zero child exits reject the tool call rather than appearing successful.
- **Fix:** spawned-process errors are reported without crashing the runner.
- **Test:** add offline CLI and extension integration regression coverage.
- **Docs:** reliable upgrade instructions and Task Plan semantic-validation guidance.
- **Compatibility:** plugin directory name, commands, flags, and runner format unchanged.

## v2.0.0

- Plugin-first Playwright skill, automatic routing instructions, conservative affected selection, and CI-friendly runner.
