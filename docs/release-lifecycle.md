# SPECTRE release lifecycle

SPECTRE 3.0 needs one documented command or native action for each lifecycle stage. Users must reach first use after install, upgrade without losing compatible state, and remove SPECTRE without losing user data.

## Install

The documented install action must configure routine dependencies and reach a verified first use. It must verify the staged artifact before activation. It must not modify unrelated projects or shared tools.

## Upgrade

The documented upgrade action must preserve compatible settings and user data. It must verify the staged version before activation. If verification fails, it must restore the previous working version and compatible state.

## Remove

The documented removal action must remove only SPECTRE-owned components and retain user data and settings by default. Data purge requires separate explicit confirmation.

## Release evidence

Record evidence for every advertised target. Do not mark a gate complete without testing the release artifact.

- [x] Linux x86-64 RC2 candidate: clean install and first real Chromium use.
- [x] Linux x86-64 RC2 candidate: repeat install without duplicate SPECTRE registration.
- [x] Linux x86-64 RC2 candidate: migrate from v2.0.3 and read back settings and history.
- [x] Linux x86-64 RC2 candidate: inject failure after registration and launcher activation; restore v2.0.3 and read back settings/history.
- [x] Linux x86-64 RC2 candidate: ordinary uninstall retains settings, history, and an unknown-path sentinel.

These are local candidate results, not published-target claims. No supported OS matrix is declared.

## RC2 candidate evidence (2026-12-17)

The unpublished Linux x86-64 archive is `.runtime/diagnostics/20261218-spectre-rc2-launcher/spectre-3.0.0-rc.2-linux-x64.tar.gz`, SHA-256 `67fee7066a9fd8889374d11499f778c01d688180f72a2a46d55e8574a42f1335`. Its sidecar verified. The original RC1 archive remains unchanged.

The exact artifact passed clean install, public version, selftest S0/S1, a real Chromium test, repeat install, v2.0.3 migration, injected pre-manifest rollback, and data-preserving uninstall in disposable HOME/XDG/OMP-profile roots. Public doctor exited 0 with S0 passed; S2 was `blocked_by_host`, while S1/S3 were `not_run`. Repeat install kept one RC2 OMP registration. Migration preserved `timeout: 17321`, Chromium project selection, and a unique history marker. Rollback restored v2.0.3 without manual repair. Uninstall retained project settings/history and an unknown-path sentinel byte-for-byte.

Candidate actions after obtaining and extracting the bundle:

- Install: `./install.sh --plugin`.
- Update: `spectre update --source /absolute/path/to/spectre-3.0.0-rc.2`.
- Uninstall: `spectre uninstall`.

The direct lifecycle install command was tested; `./install.sh --plugin`, public bootstrap acquisition, and managed Node download were not. Update from a newer RC artifact was not tested. The candidate test used Node.js 24.23.0 and OMP 19.7.0, non-root access, and already-cached npm/browser dependencies. Network behavior is unverified. Other OS targets are untested and unclaimed. The clean uninstall's default `state.db` was absent before removal, so database-content preservation is unverified. This migration test does not establish rollback after an RC has committed active or a SPECTRE database migration.

## Current commands and limits

The repository does not provide one complete release action for every lifecycle stage.

**Install.** `./install.sh --plugin` links the current source directory into the active OMP profile. It does not download a release, verify artifact identity, or install browser binaries. The caller must already have the checkout.

**Update.** `node bin/spectre.mjs update --apply --source "/absolute/staged-release" --target "/absolute/active-plugin"` replaces a caller-selected directory or symlink and keeps a backup. It does not verify the source version or integrity, migrate user state, or prove that the prior release can read migrated state.

**Uninstall.** `omp plugin uninstall omp-playwright-fast` removes the named OMP plugin registration in the active profile. Preview with `omp plugin uninstall omp-playwright-fast --dry-run --json`. The preview names the plugin and source but not the resolved filesystem path. The uninstall command does not remove the linked source directory or SPECTRE data. The repository command `node bin/spectre.mjs uninstall --keep-data` preserves the database but does not remove the plugin registration.

The source installer needs Bash, Node.js 24 or later, the OMP CLI, and write access to the source directory and active OMP profile. It does not request root access. If required npm packages are not cached, install may need network access. First-time Playwright browser downloads need network access. The installer does not install operating-system packages. Playwright's separate `--with-deps` option can require elevated privileges.

The project does not declare supported operating systems. The current Linux x86_64 host is a test environment, not an advertised target. Do not infer macOS or Windows support from the Node.js engine range or Bash installer.

## Evidence recorded on 2026-12-17

The checkout contains tags `v2.0.0` and `v2.0.3`. The repository release list contains those two releases and no `3.0.0-preview.1` asset. Version 2.0.3 is the latest available predecessor artifact. Its GitHub asset metadata reports 31,436 bytes and no published digest. The downloaded artifact's local SHA-256 is `43669a3d967e671ad0be6ccde4dc0c1aa657adf6596afa16ea092d1bceff7ede`. No independent digest or signature was available for comparison.

An isolated Linux x86_64 probe used Node.js 24.23.0, OMP 19.7.0, and the actual version 2.0.3 ZIP. Install and repeat install both succeeded. OMP listed exactly one plugin at version 2.0.3 after the repeat. The OMP native uninstall preview and action removed that registration. A test data-file sentinel, an unknown-path sentinel, and the extracted source directory remained. The data sentinel was not a SPECTRE database. The preview named the plugin and source but did not show its resolved filesystem path. This predecessor probe does not pass any version 3 lifecycle gate.

The RC2 local-candidate results above supersede the earlier statement that no version 3 artifact evidence existed. Public bootstrap acquisition and managed Node download remain unverified. No supported OS matrix is declared, and no other target is claimed.

## Smallest next step

Publication remains blocked. The only published GitHub releases observed are v2.0.0 and v2.0.3; no RC2 tag exists. The RC2 bundle identifies as `omp-spectre` 3.0.0-rc.2, while canonical `main` identifies as `omp-playwright-fast` 3.0.0-preview.1. The RC2 launcher fix is not represented by a canonical source commit. Current `main` is 23 commits ahead and 1 behind `origin/main`, with other agents' unstaged `.gitignore` and `README.md` changes. Do not push or tag this candidate as a source-backed release until the source identity and branch divergence are reconciled without disturbing those changes. The documented bootstrap and managed Node path also remain unverified.
