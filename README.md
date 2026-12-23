  # SPECTRE 3.0.0-rc.3 — OMP browser QA and Live Lab

> RC3 is published as a Linux x86-64 GitHub prerelease, not a stable 3.0.0 release. Release-artifact qualification and scope: `docs/release-3.0.0-rc.3.md`.

SPECTRE is an OMP plugin, local browser QA engine and Live Lab. It requires Node.js 24 or later. The current user CLI is `bin/spectre.mjs`; the QA engine is `src/spectre-qa.mjs`.

## Start and verify SPECTRE

From the canonical SPECTRE project root, run plain `omp` to start or resume work. The current extension requires Node.js 24 or later; set `OMP_PLAYWRIGHT_NODE` only when a suitable Node executable is not on `PATH`.

For direct checks, run `node bin/spectre.mjs version`, `node bin/spectre.mjs doctor --json` and `node bin/spectre.mjs selftest --json`. Inside OMP, use `spectre_manage` for QA or `/spectre` to delegate QA and Live Lab workflows. Restart long-running OMP processes after changing plugin registration.

If tools are missing, verify the active OMP profile and `omp plugin list --scope user`; use only supported SPECTRE commands and skill guidance.

## Regression tests

From the project root, run `npm test` for unit, service, lifecycle, real-Chromium and integration checks. Run `npm run live-lab:test` for the recovered local Live Lab suite. These source-checkout results are not release-artifact qualification. Model-backed inference is not part of either command.

## Browser QA modes

SPECTRE owns its pinned Playwright dependency and managed browser. Unconfigured consumers do not need a `package.json`, npm install, `node_modules`, Playwright config, or test files for exploratory QA.

- **Mode A (default):** `spectre explore --url URL` uses SPECTRE's managed browser for DOM, computed CSS/geometry, accessibility/control summaries, desktop/mobile screenshots, and bounded redacted console/network findings. Up to five `--click ACCESSIBLE_NAME` steps use unique discovered controls; arbitrary JavaScript and keyboard actions are not exposed.
- **Mode B (managed consumer test):** `spectre test --mode managed --url URL` runs a fixed SPECTRE-owned set of desktop/mobile content, geometry, and network checks in private per-run XDG state. It does not create consumer config or test files, or generate arbitrary suites. `selftest` remains internal SPECTRE infrastructure diagnosis.
- **Mode C (project-native):** `spectre test`/`plan` detect and preserve an existing project Playwright suite and config. `spectre setup` is an explicit opt-in for this mode only; it may install project test dependencies when requested.

`spectre doctor` reports managed exploratory readiness separately from optional project-native readiness. No native suite is not a failure for Mode A or B.
Mode A and managed Mode B accept up to five `--click ACCESSIBLE_NAME` steps, each resolving to one visible, enabled, uniquely named control. Mode A report fields and caps are listed in [`skills/spectre/references/OPERATIONS.md`](skills/spectre/references/OPERATIONS.md#mode-a-report).

## Live Lab dashboard first startup

`spectre_lab` requires initialized dashboard authentication. If it reports missing auth, check `spectre status` first. Use `spectre dashboard` for first-start initialization only when there is no existing or ambiguous SPECTRE service. If config, data, or service ownership is present or unclear, preserve it and do not start or repair a service. First startup creates SPECTRE-owned dashboard state and may print an operator token; treat it as a secret.

## Install and update

### Planned public bootstrap — not operational

Stable and tag-specific bootstrap URLs and checksum sidecars below are intended examples only. They are not operational or verified until owner-authorized publication. Do not run them yet. Bootstrap targets Linux x86-64; other platforms are not qualified.

```bash
set -euo pipefail
umask 077
tmp=$(mktemp -d "${TMPDIR:-/tmp}/spectre-bootstrap.XXXXXX")
cleanup() { rm -rf -- "$tmp"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

# Choose one intended bootstrap URL after publication.
bootstrap_url='https://github.com/Geeboh/SPECTRE/releases/latest/download/bootstrap-spectre.sh'
bootstrap_args=(--plugin)
# For RC4, select the tag-specific bootstrap asset; that URL pins the exact version.
# bootstrap_url='https://github.com/Geeboh/SPECTRE/releases/download/v3.0.0-rc.4/bootstrap-spectre.sh'
# bootstrap_args=(--plugin --channel prerelease)

curl -fL --max-time 20 -o "$tmp/bootstrap-spectre.sh" "$bootstrap_url"
curl -fL --max-time 20 -o "$tmp/bootstrap-spectre.sh.sha256" "$bootstrap_url.sha256"
(cd "$tmp" && sha256sum -c bootstrap-spectre.sh.sha256)
bash "$tmp/bootstrap-spectre.sh" "${bootstrap_args[@]}"
```

The release build renders and stages the script plus SHA-256 sidecar from `package.json`'s version: create a private stage with `RELEASE_STAGE="$(mktemp -d)"`, then run `SPECTRE_RELEASE_STAGE="$RELEASE_STAGE" npm run render:bootstrap`. The tag-specific bootstrap asset downloads and verifies only its matching archive and sidecar, then safely extracts and calls the existing installer. The installer runs the packaged Node bootstrap and lifecycle transaction. Release manifests must contain release-relative artifact names and metadata only, no local paths or credentials. Bootstrap URLs and script sidecar remain unpublished and unverified. Bootstrap supports Linux x86-64 only.

### Existing RC3 migration

RC3 is immutable and cannot use the corrected forward updater. For the one-time RC3-to-RC4 transition, use a checksum-verified corrected RC4 package and run `./install.sh --plugin` from that package. Then use the installed `spectre` launcher for ongoing updates. The published RC3 archive SHA-256 is `cb8848827949817f331643af105b915c0dee7a0ec5553c236f8b9770a9637ad2`.

For a local or offline candidate, use `spectre update --source /absolute/path/to/verified-candidate`. This avoids GitHub release discovery; dependency or browser provisioning may still need network access or existing caches. Full offline behavior is unverified.

### Ongoing updates and removal

`spectre update` checks stable releases by default. `spectre update --check` is read-only. `--channel prerelease` tracks the highest non-draft supported SemVer release and can move to a newer stable release; `--channel stable` returns to stable-only tracking. Updates never downgrade. The bootstrap script's release URL pins its exact version. Supported tags use `vMAJOR.MINOR.PATCH[-identifiers]`; build metadata is rejected. No compatible higher SPECTRE 3 release is public yet, so real newer-release acquisition remains unverified.

Run `spectre uninstall` to remove SPECTRE-owned components and retain user data. Purge requires separate confirmation; see `spectre uninstall --help`.

Only Linux x86-64 is qualified. Actual model-backed native OMP tool invocation and a published bootstrap remain unverified. This candidate is not a public release.

## Automatic adoption

`AGENTS.snippet.md` contains project workspace, release-scope, diagnostic, data-preservation and browser-QA guidance. OMP integration exposes `spectre_manage` for QA and `spectre_lab` for typed Live Lab workflows; these tools do not run on every file write.

## Direct CLI examples

```
node bin/spectre.mjs version
node bin/spectre.mjs doctor
node bin/spectre.mjs setup --browser chromium
node bin/spectre.mjs plan --profile affected --browser chromium
node bin/spectre.mjs test --profile affected --browser chromium
node bin/spectre.mjs setup --browser all
node bin/spectre.mjs debug --lines 80
```

OMP offers `spectre_manage` for QA and `spectre_lab` for Live Lab workflows. Browser verification is required for browser-facing behavior; only claim success for runs that actually pass.

## SPECTRE 3.0 RC2 core

RC2 includes a dashboard launcher and loopback service. Check current options or start the dashboard:

```bash
node bin/spectre.mjs dashboard --help
node bin/spectre-dashboard.mjs --help
node bin/spectre.mjs dashboard
node bin/spectre.mjs dashboard --lan --host 192.168.1.20 --port 4173 --tls-cert ./dashboard-cert.pem --tls-key ./dashboard-key.pem
```

The dashboard help lists `--lan`, `--tls-cert PATH`, `--tls-key PATH`, `--rotate-token`, `--provision-operator`, `--recover-stale-promotion-socket`, `--host`, `--port`, `--config` and `--data`. There is no plaintext LAN mode.
The dashboard binds to `127.0.0.1` by default. A non-loopback bind requires `--lan` and both TLS files.
Readiness JSON reports whether HTTPS is active; it does not advertise an insecure-LAN mode.
For an empty receipt with a device mismatch, check `spectre status`, confirm no lifecycle transaction or SPECTRE service is active, and check the dashboard port. Then run `spectre service-registry recover-empty --json` before `spectre dashboard`. Recovery preserves a byte-identical private backup and quarantines only that receipt. It refuses extra registry contents, active services or transactions, malformed receipts, and occupied ports; it does not replace dashboard credentials or the state database.
Use `--rotate-token` to replace the administrator token in an existing config. The new token prints after the server listens.
For native Live Lab on an existing config, run `spectre dashboard --provision-operator`. It atomically adds a hashed operator credential, preserves existing credentials, prints no token, and refuses an existing operator. Restart the owned dashboard to load the added role.
If dashboard startup finds an existing promotion socket, run `spectre dashboard --recover-stale-promotion-socket` (add `--config PATH` for a non-default config). It quarantines only a same-user private socket that refuses a local connection, preserves its metadata, and refuses active or ambiguous sockets.
The dashboard and loopback-only service share a private SQLite state database. The first start prints one administrator token after the server listens.
Save the token securely. The config stores token hashes and server-bound roles. Client-supplied role headers do not set permissions.
The dashboard does not open a browser debug port.

The loopback API supports metadata sessions and explicit Chromium sessions opened with `POST /v1/sessions` and `{"browser_engine":"chromium","browser_open":{"url":"http://127.0.0.1:3000"}}`. Every write requires `Authorization: Bearer $SPECTRE_OPERATOR_TOKEN`; `spectre-service` refuses to start without that environment variable. Dashboard’s private service keeps writes disabled, and dashboard actions remain metadata-only.

Back up the SQLite state database with `node bin/spectre.mjs backup --data PATH --out PATH`. The backup uses SQLite's backup API and refuses to overwrite an existing destination.
Restore into a new path with `node bin/spectre.mjs restore --data PATH --from BACKUP`. Replacing an existing database requires a new non-overwriting `--backup PATH`.

Capture a local benchmark baseline with:

```bash
node bin/spectre.mjs benchmark --iterations 20 --out ./artifacts/spectre-benchmark.json
```

The report records package, commit, browser, cache, and fixture facts, cold and warm trials, CPU and RSS observations, failures, retries, and the output artifact hash. Token counts are marked unavailable. This command reports a baseline only and makes no speedup claim.

The RC2 migration note is historical; the current SPECTRE CLI and browser-session workflow use only SPECTRE-owned public entrypoints. Dashboard writes remain authenticated and LAN access requires TLS. This remains a prerelease, not GA.

## Direct CLI from project root

```bash
node bin/spectre.mjs version
node bin/spectre.mjs doctor
node bin/spectre.mjs setup --browser chromium
node bin/spectre.mjs plan --profile affected
node bin/spectre.mjs test --profile affected
node bin/spectre.mjs setup --browser all
node bin/spectre.mjs debug --lines 80
node bin/spectre.mjs selftest --json
```

**Read-only install diagnostics:** `node scripts/diagnose-install.mjs --project <PROJECT_ROOT>` reports project/global plugin-copy paths and likely duplicates; it does not modify them. `./install.sh --diagnose --project <PROJECT_ROOT>` is equivalent.

**Browser setup:** from the SPECTRE project root, run `node bin/spectre.mjs setup --browser all` to provision the configured Playwright engines through the project CLI.

`--dry-run` works with setup and test; `plan` is inherently non-executing. `--with-deps` permits Playwright to install Linux system packages and is never the default. `--workers N` caps concurrency at 32. Existing Playwright configuration is respected; the recovered `playwright.config.mjs` targets the local Live Lab suite.

## Impact safety

`affected` detects Git changes and changed `.spec.*` files. It selects known directly importing tests. For opaque changes, changed config, uncovered files, missing Git comparison, or uncertain imports it deliberately falls back to **all tests for the selected browser**. This is a safe initial impact-selection design, not a complete dependency graph. Quick is all tests in one engine; smoke selects `@smoke`. Matrix/full runs all projects configured in Playwright config, **not necessarily three engines** if you have changed the config. No tests means no proof of quality.

## Execution history and evidence

`.playwright-fast/last-run.json` contains timings, exit code, samples, the console artifact path and Playwright's JSON summary (when produced). `.playwright-fast/last-run.console.log` retains labeled stdout/stderr from the latest run; inspect its bounded tail with `debug --lines N`. `.playwright-fast/history.json` retains the most recent 100 parseable runs, and removes run directories no longer referenced by that history. Service sessions and jobs retain terminal records for 30 days by default; active records stay available. Dashboard’s retention setting updates that window.

## Important operational constraints

- Playwright browser binaries require an internet connection for first-time download; Linux shared libraries may need `--with-deps`.

SPECTRE browser sessions use the pinned `playwright` dependency. Install Chromium through the project-local Playwright CLI when browser binaries are not already provisioned:

```bash
./node_modules/.bin/playwright install chromium
```
- No automatic dev-server discovery or startup beyond your existing `playwright.config.*` `webServer` setting.
- Tests must avoid sharing mutable accounts/data across parallel workers; prefer deterministic fixtures, per-worker resources and API setup.
- A malicious or untrusted plugin executes in the OMP host process. Audit before enabling. Tool permission is `exec`; commands are explicit.
- Browser engine equality is not guaranteed on every OS; Chromium, Firefox and WebKit checks depend on host support.
- Native plugin packaging and manifest syntax were based on OMP documentation; local OMP-host integration still requires verification.

## Compatibility

The current extension and CLI are `src/main.ts` and `bin/spectre.mjs`; use `/spectre`, `spectre_manage` and `spectre_lab`. The old v1/v2 runner paths are not part of the current package contract.
