# SPECTRE 3.0.0-rc.3 — release candidate

**Status:** Qualified locally for Linux x86-64. Not published; no `v3.0.0-rc.3` tag exists.

## Release notes

- Integrates main audit safeguards with the recovered RC2 implementation and preserves the 16 audit regression behaviors.
- Aligns package, extension, service, CLI, diagnostics, and benchmark version metadata on `3.0.0-rc.3`.
- Verifies actual OMP registration and model-independent discovery of `spectre_manage` and `spectre_lab` in S2.
- Uses the existing managed-runtime bootstrap, staged dependency installation, selftest, registration, rollback, and data-preserving uninstall paths.

The release directory supplies `release-manifest.json` and a SHA-256 sidecar beside the archive. Verify before extraction:

```bash
sha256sum -c spectre-3.0.0-rc.3-linux-x64.tar.gz.sha256
```

## Install, update, and uninstall

Extract the archive and run one install command from its directory:

```bash
./install.sh --plugin
```

The installer acquires pinned Node when system Node/npm are unavailable, installs Playwright and Chromium dependencies, registers SPECTRE with OMP, and verifies staged first use.

Update an installed copy with the extracted candidate directory:

```bash
spectre update --source /absolute/path/to/spectre-3.0.0-rc.3
```

The update stages and verifies the candidate before activation. Failed activation restores the previous working generation and compatible state.

For v2.0.3 migration, authorize only the exact installed legacy directory:

```bash
./install.sh --authorize-legacy-path /absolute/path/to/omp-playwright-fast-v2.0.3
```

Remove SPECTRE while preserving user data:

```bash
spectre uninstall
```

Purge requires the separate confirmation shown by `spectre uninstall --help`.

## Qualification evidence

- Source commit `9af09be587177d17514cd62661b12dce3dab128c`, tree `34c69866a7ef3215e6448e5f6fc7516963f8f831`.
- Integration merge commit `bfd39b1c4bc668c831626a626f26ae85dadff94f`; parents recovery `821f05ffa17a72ff095f1291b8c9b09626aab473` and main `f491f26b9624882c453a456484e1e480897945a0`.
- `npm test`: 194 total, 193 passed, 0 failed, 1 skipped. `npm run live-lab:test`: 3/3 passed.
- OMP 19.8.6 plugin doctor reported `omp-spectre@3.0.0-rc.3`; `render-system` discovered both SPECTRE tools without inference.
- Final installed doctor: S0/S2 passed. Installed selftest: S0/S1/S2 passed, S3 not run, zero inference requests.
- Actual archive clean install ran with system Node/npm absent from installer PATH. Pinned managed Node `v26.15.0` installed and integrity-checked against SHA-256 `8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6`.
- Repeat install retained one generation and one OMP registration.
- Actual published RC2 artifact upgraded to RC3. Dashboard configuration readback retained bind `127.0.0.1:43129` and administrator role. SQLite state readback retained marker `rc3-final-upgrade-20261221` and payload `[3,1,4]`.
- Injected activation failure restored the RC2 launcher and OMP registration; configuration and state hashes remained unchanged. A subsequent RC3 upgrade passed.
- Ordinary uninstall removed the launcher and OMP registration. Configuration, SQLite state, and an unrelated sentinel remained byte-identical and readable.
- Actual v2.0.3 plugin migration through the RC3 installer authorization flag succeeded and created a legacy backup. Existing v2.0.3-to-RC2 settings/history migration evidence remains in the reconciliation ledger.

All 16 audit regressions passed:

1. Dashboard launcher protected mutations — adapted.
2. Dashboard forwards service events — recovered/adapted.
3. Dead run-lock recovery — adapted in `src/spectre-qa.mjs`.
4. Abandoned recovery-claim removal — adapted.
5. Bounded-history artifact pruning — adapted.
6. Restored queued-job capacity — recovered.
7. Runtime limits and counters — recovered.
8. Finish/cancel running capacity — recovered.
9. Job retention — recovered.
10. Empty service-process operator token — repaired/adapted.
11. Settled browser-action eviction — recovered.
12. Service run/session authorization — recovered/adapted.
13. Dashboard concurrency settings — recovered.
14. Session retention — recovered.
15. Storage retention — recovered.
16. No retention timer after listen failure — recovered.

## Scope and limitations

Only Linux x86-64 is qualified. No macOS, Windows, or ARM64 artifact is qualified. Cross-device LAN behavior is untested. Model-backed S3 was not run because no model was configured in the private profile; the existing release contract does not require S3. The verified `/root/.cache/ms-playwright` cache was reused; an empty-cache browser download was not separately tested.

In a named private OMP profile, install inventory emitted a conventional-path warning even though OMP plugin list, plugin doctor, and tool discovery confirmed registration. The warning did not affect installation or operation.
