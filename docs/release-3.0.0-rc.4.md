# SPECTRE 3.0.0-rc.4

SPECTRE 3.0.0-rc.4 is a Linux x86-64 prerelease. It is not stable 3.0.0. Install it with the version-pinned, checksum-verifying bootstrap in the README; the GitHub `latest` endpoint is not used for prereleases.

## Changes

- Native `spectre_lab` can open, retrieve, inspect and close browser sessions owned by the authenticated main OMP agent.
- Live Lab workflows use those dashboard-owned Chromium sessions and their baseline revisions. Candidate CSS refinement, preview, review, acceptance and cancellation stay behind the authenticated dashboard bridge and existing agent-role checks.
- Candidate operations validate revisions and origins, bound their requests and responses, and clean up browser grants and resources after cancellation or shutdown.
- Missing workflow identifiers and revisions now fail validation with actionable errors before session lookup.

## Upgrade and removal

Use the RC4 incoming installer (`./install.sh --plugin`) for the RC3-to-RC4 transition. It preserves SPECTRE configuration and SQLite state. Provider-backed model inference is not required for migration or plugin-registration qualification.

The supported lifecycle commands remain `spectre update`, read-only `spectre update --check`, and data-preserving `spectre uninstall`. Only Linux x86-64 is qualified for this prerelease.

## Qualification evidence

- Focused source regression passed: `node --test --test-concurrency=1 tests/native-live-lab.test.mjs tests/exploratory-qa.test.mjs tests/integration.test.mjs tests/spectre-lifecycle.test.mjs tests/bootstrap-spectre.test.mjs`.
- Native SPECTRE-managed Mode A and Mode B Chromium QA passed on a disposable fixture at desktop and mobile viewports. Captured screenshots and bounded diagnostics; no consumer project files were changed.
- Native Live Lab opened a dashboard-owned Chromium session, inspected baseline CSS, forked and refined a candidate, verified undo/redo/reset, reviewed a 1280×720 PNG preview, and accepted the candidate. Preview SHA-256: `1383a45d21e094d59b4a2fe444d79dd61d6f5465adfe95fe2f876b7832b21df5`. Owned browser, guardian, fixture, dashboard and session cleanup verified.
- A clean RC4 install provisioned managed Node.js `v26.15.0`, Playwright `1.65.2`, and Chromium `159.0.8154.6`; `spectre selftest --json` passed with zero inference requests. Repeat installation kept one OMP registration.
- Failure-injected RC3-to-RC4 activation restored the RC3 version and preserved state/configuration. A normal RC3-to-RC4 migration and data-preserving uninstall passed in isolated profiles. Manual rollback to the checksum-verified RC3 package retained state/configuration.
- Plugin registration and native tool invocation passed. Structured model-free OMP tool-registry introspection is unsupported by this host; doctor reports S2 as `blocked_by_host`. S3 inference was not run and is not required.
- Final artifact identity, archive checksum, and public-download verification are recorded in the release manifest and publication-verification asset.

See the README for pinned bootstrap, prerelease update, status/diagnostics, rollback, and data-preserving removal commands.

