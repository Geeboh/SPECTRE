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

- [ ] Every candidate: verify stable/prerelease SemVer selection, draft exclusion, channel persistence, no downgrade, prior-launcher update, changed-provisioning handoff, read-only check, lock tamper rejection, rollback/data retention, and no-Node/npm/OMP bootstrap. Publish bootstrap URL only after owner authorization.
- [ ] Release build: create a private stage with `RELEASE_STAGE="$(mktemp -d)"`, then run `SPECTRE_RELEASE_STAGE="$RELEASE_STAGE" npm run render:bootstrap`. Verify the baked tag, matching archive and sidecar, and bootstrap-script checksum; keep absolute local paths and credentials out of release manifests.
- [ ] Before public bootstrap use, publish and verify complete script/checksum assets; test clean install without Node/npm/OMP and both OMP/standalone selection on the released artifact.
- [x] Linux x86-64 RC2 candidate: clean install and first real Chromium use.
- [x] Linux x86-64 RC2 candidate: repeat install without duplicate SPECTRE registration.
- [x] Linux x86-64 RC2 candidate: migrate from v2.0.3 and read back settings and history.
- [x] Linux x86-64 RC2 candidate: inject failure after registration and launcher activation; restore v2.0.3 and read back settings/history.
- [x] Linux x86-64 RC2 candidate: ordinary uninstall retains settings, history, and an unknown-path sentinel.

These are local candidate results for the exact archive linked from the published RC2 prerelease page below. They are not claims about any other published or supported target. No supported OS matrix is declared.

## RC2 candidate evidence (2026-12-17)

The Linux x86-64 archive is `.runtime/diagnostics/20261218-spectre-rc2-launcher/spectre-3.0.0-rc.2-linux-x64.tar.gz`, SHA-256 `67fee7066a9fd8889374d11499f778c01d688180f72a2a46d55e8574a42f1335`. Its sidecar verified. The original RC1 archive remains unchanged.

The exact artifact passed clean install, public version, selftest S0/S1, a real Chromium test, repeat install, v2.0.3 migration, injected pre-manifest rollback, and data-preserving uninstall in disposable HOME/XDG/OMP-profile roots. Public doctor exited 0 with S0 passed; S2 was `blocked_by_host`, while S1/S3 were `not_run`. Repeat install kept one RC2 OMP registration. Migration preserved `timeout: 17321`, Chromium project selection, and a unique history marker. Rollback restored v2.0.3 without manual repair. Uninstall retained project settings/history and an unknown-path sentinel byte-for-byte.

The verified upgrade action is migration from v2.0.3 using the `install --authorize-legacy-path` command below. `spectre update --source PATH` is the in-place update route, but it was not exercised because no newer RC2 artifact exists. Rollback after an RC activation or SPECTRE database migration remains unverified.

## RC2 installation instructions

Use these commands only with the extracted Linux x86-64 RC2 bundle. Before extraction, verify the downloaded archive against the published SHA-256 sidecar:

```bash
sha256sum -c spectre-3.0.0-rc.2-linux-x64.tar.gz.sha256
```

The archive and sidecar must be in the current directory. A successful result names the archive and reports `OK`. Do not install if verification fails.

- INSTALL: `node /absolute/path/to/spectre-3.0.0-rc.2/bin/spectre.mjs install --source /absolute/path/to/spectre-3.0.0-rc.2`
- UPGRADE from v2.0.3: `node /absolute/path/to/spectre-3.0.0-rc.2/bin/spectre.mjs install --source /absolute/path/to/spectre-3.0.0-rc.2 --authorize-legacy-path /absolute/path/to/omp-playwright-fast-v2.0.3`
- UNINSTALL and retain user data: `spectre uninstall`

The Linux x86-64 archive was tested with Node.js 24.23.0 and OMP 19.7.0. The commands need write access to the user's home and OMP profile. They do not need root. npm and Chromium dependencies were cached during testing.

The public launcher, repeat install, migration from v2.0.3, rollback before RC2 manifest commit, first Chromium use, and data-preserving uninstall passed on the exact archive. The `spectre update --source PATH` path was not exercised.

The archive's `./install.sh --plugin` instructions, public bootstrap acquisition, and managed Node download are unverified. Use the commands above instead. Network and offline behavior are unverified. No supported OS matrix is declared; other targets are not claimed.

Uninstall retained settings, history, and an unknown-path sentinel. The default `state.db` did not exist before the clean uninstall, so database-content retention remains unverified. No separate uninstall preview exists.

## Candidate source provenance

The archive was built from the uncommitted RC1 package-tree snapshot at `/tmp/spectre-release-candidate/rc2-build.hdfkyL/source/spectre-3.0.0-rc.1`. The snapshot already had `omp-spectre@3.0.0-rc.2` metadata. Its 49 packaged files match the archive; the source-only launcher regression test is excluded. Commit `5d2c9f7f155fe48319aa97f9f2e8918574683f6b` reconciles the source after the archive was built. The archive was not built from that commit.

## RC2 release page

Published GitHub prerelease: https://github.com/Geeboh/SPECTRE/releases/tag/v3.0.0-rc.2. Tag `v3.0.0-rc.2` resolves to source commit `5d2c9f7f155fe48319aa97f9f2e8918574683f6b`. The Linux x86-64 archive and checksum sidecar are linked on the release page.

## Current commands and limits

The repository's historical v3 preview installer linked the source checkout into OMP. RC2 replaces that package identity and lifecycle. Do not use the preview's `./install.sh --plugin` or the bundled RC2 installer as a verified route.

The tested candidate route used an already installed Node.js 24.23.0, OMP 19.7.0, and cached npm and Chromium dependencies. First-use dependency downloads, public bootstrap acquisition, and managed Node provisioning remain unverified.

No macOS or Windows artifact was tested. The project declares no broader supported platform matrix.


## Evidence recorded on 2026-12-17

The checkout contains tags `v2.0.0` and `v2.0.3`. The repository release list contains those two releases and no `3.0.0-preview.1` asset. Version 2.0.3 is the latest available predecessor artifact. Its GitHub asset metadata reports 31,436 bytes and no published digest. The downloaded artifact's local SHA-256 is `43669a3d967e671ad0be6ccde4dc0c1aa657adf6596afa16ea092d1bceff7ede`. No independent digest or signature was available for comparison.

An isolated Linux x86_64 probe used Node.js 24.23.0, OMP 19.7.0, and the actual version 2.0.3 ZIP. Install and repeat install both succeeded. OMP listed exactly one plugin at version 2.0.3 after the repeat. The OMP native uninstall preview and action removed that registration. A test data-file sentinel, an unknown-path sentinel, and the extracted source directory remained. The data sentinel was not a SPECTRE database. The preview named the plugin and source but did not show its resolved filesystem path. This predecessor probe does not pass any version 3 lifecycle gate.

The RC2 local-candidate results above supersede the earlier statement that no version 3 artifact evidence existed. Public bootstrap acquisition and managed Node download remain unverified. No supported OS matrix is declared, and no other target is claimed.

The source commit was created after the archive build from the uncommitted package snapshot. The archive remains byte-for-byte unchanged at SHA-256 `67fee7066a9fd8889374d11499f778c01d688180f72a2a46d55e8574a42f1335`. The published checksum sidecar uses the archive's relative filename and verifies with `sha256sum -c`. The release branch is `release/spectre-3.0.0-rc.2`; upstream `main` remains unchanged. Public bootstrap and managed Node download remain unverified.

## Later development-source verification (2026-12-21)

The archive-specific results above remain historical and apply only to the published RC2 archive. Commits `b29b31c`, `7fe5bbc` and `b199ac7` changed the development source after publication; the archive hash and tag were not changed. Source-checkout `npm test` passed 192/193 tests (one skipped), and `npm run live-lab:test` passed 3/3. These results do not retroactively qualify the published artifact.

Private source-profile tests exercised v2.0.3-to-RC2 migration, repeat install, a same-version package update with a different source hash, injected failed-update rollback, and keep-data uninstall. The failed update restored the prior manifest and OMP registration. These were development-source package tests, not a newer versioned release-artifact upgrade or rollback.

Doctor/selftest S0 passed; selftest S1 passed. S2 remained `blocked_by_host` because model-independent OMP introspection is unqualified; S3 was not run. No new release artifact or tag was published.

## RC3 local candidate qualification (2026-12-21)

- [x] Linux x86-64 final artifact: clean install with system Node/npm absent; pinned managed Node 26.15.0 acquired and integrity-checked.
- [x] Linux x86-64 final artifact: repeat install keeps one generation and one OMP registration.
- [x] Linux x86-64 final artifact: actual published RC2 archive upgrades to RC3 with dashboard configuration and SQLite state read back.
- [x] Linux x86-64 final artifact: injected activation failure restores the RC2 launcher and OMP registration; configuration and state hashes remain unchanged.
- [x] Linux x86-64 final artifact: subsequent RC3 upgrade, installed doctor/selftest S0/S1/S2, and data-preserving uninstall.
- [x] Actual v2.0.3 plugin migrates through the RC3 bootstrap installer; prior actual settings/history migration evidence remains in the reconciliation ledger.

Final local archive: `/tmp/spectre-qualification-20261221/spectre-3.0.0-rc.3-linux-x64.tar.gz`, 153496 bytes, SHA-256 `cb8848827949817f331643af105b915c0dee7a0ec5553c236f8b9770a9637ad2`. Its adjacent sidecar uses the relative archive filename and verifies with `sha256sum -c`.

Source verification: `npm test` 194 total, 193 passed, 0 failed, 1 skipped; `npm run live-lab:test` 3/3 passed. OMP 19.8.6 plugin doctor and `render-system` confirmed `spectre_manage` and `spectre_lab`. S0/S1/S2 passed; S3 was not run. No model-backed S3 test is required by the existing lifecycle contract.

Only Linux x86-64 is qualified. Other platforms and cross-device LAN behavior remain unqualified. The artifact and `v3.0.0-rc.3` tag remain unpublished.

## GA source qualification before publication (2026-12-24)

The stable candidate is still unpublished. This section records source-level evidence, not public GA artifact qualification.

- `npm test` passed: 240 tests, 240 passed, zero failed, zero skipped. The run enabled the real RC3 acquisition and managed-Node bootstrap cases with `SPECTRE_REAL_RELEASE_EVIDENCE_DIR` and `SPECTRE_TEST_NODE_BOOTSTRAP=1`.
- `npm run live-lab:test` passed: 3 Chromium tests.
- The release updater acquired the actual public RC3 archive and verified SHA-256 `cb8848827949817f331643af105b915c0dee7a0ec5553c236f8b9770a9637ad2`.
- The end-to-end lifecycle regression exercised automatic release selection/download, staged dependency provisioning, interrupted-journal recovery, activation rollback, explicit `spectre rollback`, configuration/SQLite preservation, repeat install and data-preserving uninstall.
- An independent review found an unsafe journal generation-path check. Recovery now validates owned generation IDs; the regression confirms an unowned generation directory remains untouched.
- Installed public RC4 reports no compatible higher stable release. Actual RC4-to-GA public acquisition, activation, rollback and post-publication verification remain pending.

Public artifact identities, merged source identity, actual GA bootstrap, and actual RC4-to-GA evidence belong in the post-publication release record.
