# SPECTRE 3.0.0-rc.3 — local release candidate

**Status:** Qualified locally for Linux x86-64. Not published; `v3.0.0-rc.3` tag does not exist.

## Release notes

- Integrates current main audit safeguards with the recovered RC2 implementation and its 16 audit regression behaviors.
- Aligns package, CLI, service, extension, diagnostics, and benchmark version metadata on `3.0.0-rc.3`.
- Adds model-independent OMP registration and tool discovery to S2; this uses OMP's read-only plugin doctor and rendered tool registry.
- Uses the existing managed-runtime bootstrap, staged dependency installation, selftest, registration, rollback, and data-preserving uninstall paths.

## Artifacts

- Archive: `/tmp/spectre-qualification-20261221/spectre-3.0.0-rc.3-linux-x64.tar.gz`
- Size: 151434 bytes
- SHA-256: `14bc76458a992ccb1e1cde016a8b77833332233ad1c6c660234a46bc81aa9d69`
- Checksum sidecar: `/tmp/spectre-qualification-20261221/spectre-3.0.0-rc.3-linux-x64.tar.gz.sha256`
- External manifest: `/tmp/spectre-qualification-20261221/release-manifest.json`
- External qualification evidence: `/tmp/spectre-qualification-20261221/qualification-evidence.md`

Verify before extraction:

```bash
sha256sum -c spectre-3.0.0-rc.3-linux-x64.tar.gz.sha256
```

## Install, update, and uninstall

Extract the archive and run one install command from its directory:

```bash
./install.sh --plugin
```

The installer acquires pinned Node when system Node/npm are unavailable, installs Playwright and Chromium dependencies, registers SPECTRE with OMP, and verifies staged S0/S1 before activation.

Update an installed copy with the extracted candidate directory:

```bash
spectre update --source /absolute/path/to/spectre-3.0.0-rc.3
```

The update stages and verifies the candidate before activation. Failed activation restores the previous working generation and compatible state.

For an existing v2.0.3 installation, authorize only its exact legacy directory:

```bash
./install.sh --authorize-legacy-path /absolute/path/to/omp-playwright-fast-v2.0.3
```

Remove SPECTRE while preserving user data:

```bash
spectre uninstall
```

Purge requires the separate confirmation shown by `spectre uninstall --help`.

## Qualification evidence

Source commit `9af09be587177d17514cd62661b12dce3dab128c`, tree `34c69866a7ef3215e6448e5f6fc7516963f8f831`. Integration merge commit `bfd39b1c4bc668c831626a626f26ae85dadff94f` has parents recovery `821f05ffa17a72ff095f1291b8c9b09626aab473` and main `f491f26b9624882c453a456484e1e480897945a0`.

- `npm test`: 194 tests; 193 passed, 0 failed, 1 skipped.
- `npm run live-lab:test`: 3/3 passed.
- Actual candidate clean install ran with system Node/npm absent from the installer's PATH. Pinned managed Node `v26.15.0` installed and reported its verified SHA-256 `8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6`.
- Repeat install retained one SPECTRE generation and one OMP registration.
- Actual OMP 19.8.6 plugin doctor and `render-system` found `omp-spectre@3.0.0-rc.3`, `spectre_manage`, and `spectre_lab` without inference.
- Installed doctor: S0/S2 passed. Installed selftest: S0/S1/S2 passed; S3 not run; zero inference requests.
- Actual published RC2 archive upgraded to RC3. Dashboard config readback retained bind `127.0.0.1:43129` and administrator role. SPECTRE SQLite state readback retained marker `rc3-final-upgrade-20261221` and payload `[3,1,4]`.
- Injected `SPECTRE_TEST_FAIL_ACTIVATION=1` exited 1 with `activation failed by test request`. Rollback restored RC2 version and OMP registration; configuration and state hashes were unchanged. A subsequent upgrade to RC3 passed.
- Ordinary uninstall removed the launcher and OMP registration. The config, SQLite marker, and unrelated sentinel remained byte-identical and readable.
- Actual v2.0.3 plugin migration through the RC3 installer authorization flag succeeded and created a legacy backup. Existing v2.0.3-to-RC2 settings/history migration evidence remains in `.runtime/diagnostics/reconcile-20261221T150936-258126/` and `/root/spectre-ledger.pZYcfV/ledger.txt`.

### Audit regression dispositions

All 16 passed in the integrated source suite:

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

Only Linux x86-64 is qualified. No macOS, Windows, or ARM64 artifact is qualified. Cross-device LAN behavior is untested. S3 model-backed inference was not run because the private profile had no model configuration; the existing release contract requires S0/S1 and does not require S3. Browser installation reused the verified `/root/.cache/ms-playwright` cache; an empty-cache network download was not separately tested.

In a named private OMP profile, the installer inventory emitted a conventional-path warning even though `omp plugin list`, plugin doctor, and tool discovery confirmed registration. The warning did not affect installation or operation.

The candidate is local only. No release tag or GitHub release was created.
