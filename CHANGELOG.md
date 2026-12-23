# SPECTRE 3.0.0-rc.4 candidate — unpublished

- Adds shared JavaScript stable/prerelease release discovery and read-only `spectre update --check`. Prerelease tracking scans up to ten 100-entry pages, excludes drafts, uses SemVer ordering, and can move to a newer stable; build metadata is unsupported. A thin shell bootstrap is rendered from `package.json`, pinned to its release tag, and delegates install and RC3 migration to the existing installer lifecycle.
- Keeps `spectre update --source PATH` for local candidate updates. RC3 remains immutable and requires a one-time install from a verified corrected RC4 package.
- Intended stable and tag-specific bootstrap URLs are documented in `README.md`; they are not operational until owner-authorized publication and verified release assets.
- Source regression passed on Linux x86-64 (`npm test`: 234 passed, 2 skipped; Live Lab: 3 passed). The updater acquired the published RC3 archive with SHA-256 `cb8848827949817f331643af105b915c0dee7a0ec5553c236f8b9770a9637ad2`. No higher compatible public SPECTRE 3 release exists; native model-backed OMP invocation remains unverified. This candidate is not a public release.

# SPECTRE 3.0.0-rc.3 release candidate
- Integrates main audit fixes with recovered RC2 implementation; preserves all 16 audited regression cases.
- Verifies pinned managed Node 26.15.0 while system Node/npm are absent from installer PATH.
- Verifies actual OMP registration, tool discovery, and model-independent S2; model-backed S3 remains unrun.
- Qualifies the exact Linux x86-64 RC3 artifact locally; it remains unpublished.
- No tag or GitHub release exists; archive checksum and qualification evidence are in `docs/release-3.0.0-rc.3.md`.

# SPECTRE 3.0.0-rc.2 release candidate

- Fix public `spectre` launcher creation and verification during legacy migration; recover uncommitted activation without removing modified paths.
- Verify repeat installation preserves a working public launcher.
- The candidate remains unpublished; see the RC1 entry for unchanged platform and product limitations.

# SPECTRE 3.0.0-rc.1 release candidate

- The candidate packages the SPECTRE CLI, OMP command, tools, skill, Live Lab fixture, and model-independent self-test for Linux x86-64.
- Final local regression passed with `npm test` (268 passed, 0 failed, 1 skipped) and `npm run live-lab:test` (3 passed) on Linux x86-64.
- Built and installed the exact Linux x86-64 RC bundle in isolated HOME/XDG roots. Installed `doctor --json` and `selftest --json` passed applicable local levels; repeat install and data-preserving uninstall passed. The artifact remains unpublished.
- Actual model-backed OMP tool invocation, cross-device LAN behavior, and a published bootstrap remain unverified. This is not a GA release.

# v3.0.0-preview.1 — SPECTRE core preview
- Keep existing v2 Playwright workflows available through `pw-smart` and `/pw-fast`; identify the plugin as v3.0.0-preview.1 and its runner as v2.0.3.
- Link installation provisions pinned plugin dependencies with `npm ci --ignore-scripts` when absent, without installing OS packages or browser binaries.


- Require Node.js 24+ for the v3.0.0-preview.1 OMP extension; the v2.0.3 runner remains directly usable with Node 20 and 22.
- Add the v3 core-preview dashboard launcher through `node bin/spectre.mjs dashboard` and `node bin/spectre-dashboard.mjs`, with `--lan`, `--tls-cert PATH`, `--tls-key PATH`, `--host`, `--port`, `--config`, and `--data`. Loopback remains the default; non-loopback binds require TLS, and plaintext LAN mode is not supported. The first start prints one administrator token, and hashed config credentials bind roles on the server.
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
