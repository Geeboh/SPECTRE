# SPECTRE 3.0.0 — stable release

**Release:** `v3.0.0`, stable GitHub release.

**Supported target:** Linux x86-64 with Chromium. Other platforms and browser engines are not qualified.

## Installation and lifecycle

README contains the tested latest-stable and version-pinned bootstrap commands. Both verify the bootstrap sidecar and invoke the incoming installer. The installer owns the managed Node.js, Playwright and Chromium runtime and can register the OMP plugin or run standalone.

Use `spectre update` for the default stable channel, `spectre update --version 3.0.0` to select the exact GA, and `spectre update --check` for a read-only check. `spectre rollback` restores the previous verified generation when its package and state remain compatible. `spectre uninstall` removes only SPECTRE-owned components and retains user data; purge requires explicit confirmation.

RC4-to-GA uses the installed RC4 launcher's automatic stable update. RC3 cannot use that updater; the version-pinned GA bootstrap delegates to the incoming GA lifecycle for the documented one-time migration.

## Scope and evidence

SPECTRE owns its runtime and browser cache. Managed QA does not require consumer-project Playwright setup. Project-native Playwright remains opt-in and supported. Dashboard and Live Lab operations require authenticated ownership; lifecycle activation defers while an owned browser session or workflow is active.

Exact merged source/tree, release archive identity, checksums, regression results, native acceptance, public bootstrap, public update, rollback and data-preservation evidence are in `release-manifest.json`, `qualification-evidence.md`, and `publication-verification.md` on the GitHub release page.

S3 model-backed inference and additional browser engines are outside the GA release contract. See the RFCs in `docs/rfcs/` for design and acceptance boundaries.
