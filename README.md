# OMP Playwright Fast v3.0.0-preview.1 — plugin-first browser QA

> **v3.0.0-preview.1 core preview:** Adds the SPECTRE dashboard launcher and loopback service. The established v2 Playwright runner remains available as `pw-smart` and `/pw-fast` (runner v2.0.3).

A reusable OMP plugin bundling a discoverable skill, slash command, model-callable browser QA tool, and smart CLI. v2 upgraded the earlier standalone v1 skill. No Python dependency. The v3 core preview adds a pinned Playwright runtime; browser binaries remain an explicit setup step.

## Upgrade and verify loaded plugin (important)

v2.0.0 accidentally called `spawn(process.execPath, ...)` from the OMP extension.
In a Bun-compiled OMP host, `process.execPath` points to `omp`, **not** Node.
The observed `unknown flag: --browser`, `No default model selected`, and misleading
`Exit: 0 / doctor failed` messages stem from launching nested OMP instead of the
Playwright runner. Removing `--browser` or configuring another model will not fix it.

**Preferred repair:** Keep the v3.0.0-preview.1 plugin in a stable directory, relink to that exact directory, then fully restart the OMP PROCESS (not merely the model session).

```bash
# Back up local edits first if you modified the plugin.
cd /path/to/omp-playwright-fast
node scripts/diagnose-install.mjs --project /code/tadaproject/The-Adaptive-Disaster-Appliance
./install.sh --plugin
# QUIT all OMP processes that can hold the old extension, then start a fresh OMP process.
# In fresh OMP: /pw-fast version
```

Relinking the same package name with `omp plugin link "$PWD"` updates its global link. Project plugin copies and native `.omp/extensions` may still shadow or duplicate it: the diagnostic identifies common locations but does not delete them. Inspect them before removing anything. If you are using named OMP profiles or unusual config roots, also inspect `omp plugin list` for the exact active profile.

The v2.0.3 runner explicitly starts `node` (never `process.execPath`) for the CLI runner,
reports failed subprocesses as failed tools, and safely formats subprocess errors.
The v3.0.0-preview.1 extension requires Node.js 24+. Node 20 and 22 users can keep using the v2.0.3 runner directly. If Node.js 24+ is installed elsewhere, set `OMP_PLAYWRIGHT_NODE=/absolute/path/to/node` **before starting OMP**.

Verification in the target web project, in a **new OMP process**:

```text
/pw-fast version   # MUST report plugin v3.0.0-preview.1 and runner v2.0.3
/pw-fast version
/pw-fast doctor
/pw-fast plan --profile affected --browser chromium
```

Direct runtime sanity check (bypasses the OMP extension):

```bash
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs version
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs doctor --browser chromium
```

If `/pw-fast version` is unrecognized or reports the wrong version, the new extension has not loaded; do not retry `setup` with fewer arguments. Verify OMP profile, plugin paths, native extensions, and fully restart the host.

The `Task Plan` semantic assessment error is independent. Write each OMP plan step
as one specific action with one measurable result; split combined multi-action
steps before retrying the plan.

## Regression tests

From the plugin root, run `npm test`. The test suite uses a fake Playwright CLI
and validates doctor, affected planning, run summaries, zero-test rejection, all-browser setup,
version identity, plugin inventory diagnostics, extension tool registration, Node launching, error propagation and cancellation. The
extension integration test requires Node 24+, matching the current extension contract. Node 20 and 22 are not advertised runtimes for this patched line. These
tests do **not** download browsers or launch a real OMP
session; a live OMP integration and all three browser engines still need
verification in the actual project.

## Install (recommended)

```bash
unzip /path/to/omp-playwright-fast-v3.0.0-preview.1.zip
cd omp-playwright-fast
./install.sh --plugin
# equivalent: omp plugin link "$PWD"
```

Plugin links target a local directory; **do not delete or move the extracted folder after linking**. The installer runs `npm ci --ignore-scripts` when plugin dependencies are absent, then links the package. This installs pinned package dependencies without running package lifecycle scripts or installing OS packages or browser binaries. Restart OMP or reload plugins after installation. Check `omp plugin list`.

Standalone fallback (does not register extension tools): `./install.sh --global-skill` or `./install.sh --project-skill /code/project`. Avoid installing both copies under the same skill name; native skill locations have higher discovery priority than plugin-bundled skills.

## Automatic adoption

Copy **AGENTS.snippet.md** into your global OMP AGENTS.md (where your OMP version looks for global agent instructions), or append it to each project's `AGENTS.md`. Global instruction placement varies by OMP profile; verify your effective agent config. Plugin exposes `playwright_fast` tool; the instruction makes the behavior explicit. Autonomous recognition is guidance, not hardwired interception of every code-edit tool. The plugin intentionally does not run browser tests on every file write.

## Usage within OMP

```
/pw-fast version
/pw-fast doctor
/pw-fast plan --profile affected
/pw-fast run --profile affected
/pw-fast run --profile quick
/pw-fast setup --browser all
/pw-fast run --profile matrix
```

You can also ask OMP to test changed browser behavior and it can choose the `playwright_fast` tool. For UI design: design with your design skill, implement, then validate in Chromium, plus the other engines for release. `/skill:playwright-fast` remains available.

## v3 core preview

The v3 core preview adds a dashboard launcher and a loopback service. Check the launcher options or start the dashboard:

```bash
node bin/spectre.mjs dashboard --help
node bin/spectre-dashboard.mjs --help
node bin/spectre.mjs dashboard
node bin/spectre.mjs dashboard --lan --host 192.168.1.20 --port 4173 --tls-cert ./dashboard-cert.pem --tls-key ./dashboard-key.pem
```

Both help commands list `--lan`, `--insecure-lan`, `--tls-cert PATH`, `--tls-key PATH`, `--rotate-token`, `--host`, `--port`, `--config`, and `--data`.
The dashboard binds to `127.0.0.1` by default. Use `--lan` to bind a private IPv4 address. A non-loopback `--host` without `--lan` is rejected.
Supply both TLS paths for an HTTPS URL and LAN access. `--insecure-lan` explicitly opts into non-loopback HTTP, is not a GA security mode, and cannot be combined with TLS.
Readiness JSON reports `https` and `insecure_lan`.
Use `--rotate-token` to replace the administrator token in an existing config. The new token prints after the server listens.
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

This preview does not replace v2 workflows. Existing `pw-smart` CLI commands and `/pw-fast` commands remain available. Dashboard actions are metadata-only, the service stays loopback-only, and cross-device LAN access needs a manual test on each network. Optional M5 and M6 adapters are not included. This is not a general-availability release.

Migration note: keep using `pw-smart` and `pw-fast` for existing Playwright workflows. Start the dashboard separately when you need the v3 preview; no existing v2 command is renamed or removed.

## Direct CLI from project root

```bash
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs version
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs doctor
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs setup --browser chromium
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs plan --profile affected
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs run --profile affected
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs setup --browser all
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs run --profile matrix
node /path/to/omp-playwright-fast-v2/bin/pw-smart.mjs debug --lines 80
```

**Read-only install diagnostics:** `node scripts/diagnose-install.mjs --project /code/tadaproject/The-Adaptive-Disaster-Appliance` reports global/project plugin copies and likely duplicate native extensions; it never deletes or updates anything. `./install.sh --diagnose --project /code/tadaproject/The-Adaptive-Disaster-Appliance` is equivalent. Note that non-default OMP profiles/custom config paths may require extra checks.

**Immediate setup bypass:** from your web project root, run `node /absolute/path/to/omp-playwright-fast-v2/bin/pw-smart.mjs setup --browser all` to install browsers without going through a potentially stale OMP extension.

`--dry-run` works with setup and run. `plan` is inherently non-executing. `--with-deps` permits Playwright to install Linux system packages (may require root); it is never the default. `--workers N` caps concurrency at 32; default clamps to 4, free memory, and available CPU. `--base REF` specifies git comparison ref (default HEAD; working-tree edits and untracked files are included). Existing Playwright config is respected. Set up your test configuration yourself if none exists, using `skills/playwright-fast/templates/playwright.config.ts` as a starting point.

## Impact safety

`affected` detects Git changes and changed `.spec.*` files. It selects known directly importing tests. For opaque changes, changed config, uncovered files, missing Git comparison, or uncertain imports it deliberately falls back to **all tests for the selected browser**. This is a safe initial impact-selection design, not a complete dependency graph. Quick is all tests in one engine; smoke selects `@smoke`. Matrix/full runs all projects configured in Playwright config, **not necessarily three engines** if you have changed the config. No tests means no proof of quality.

## Execution history and evidence

`.playwright-fast/last-run.json` contains timings, exit code, samples, the console artifact path and Playwright's JSON summary (when produced). `.playwright-fast/last-run.console.log` retains labeled stdout/stderr from the latest run; inspect its bounded tail with `debug --lines N`. `.playwright-fast/history.json` retains the most recent 100 parseable runs, and removes run directories no longer referenced by that history. Service sessions and jobs retain terminal records for 30 days by default; active records stay available. Dashboard’s retention setting updates that window.

## Important operational constraints

- Playwright browser binaries require an internet connection for first-time download; Linux shared libraries may need `--with-deps`.

The v3 managed browser session preview requires the pinned `playwright` package and an explicitly installed browser binary. Install Chromium only when authorized:

```bash
npx playwright install chromium
```
- No automatic dev-server discovery or startup beyond your existing `playwright.config.*` `webServer` setting.
- Tests must avoid sharing mutable accounts/data across parallel workers; prefer deterministic fixtures, per-worker resources and API setup.
- A malicious or untrusted plugin executes in the OMP host process. Audit before enabling. Tool permission is `exec`; commands are explicit.
- Browser engine equality is not guaranteed on every OS; Chromium, Firefox and WebKit checks depend on host support.
- Native plugin packaging and manifest syntax were based on OMP documentation; local OMP-host integration still requires verification.

## Compatibility

The `skills/playwright-fast/scripts/pw-fast.sh` v1 runner is retained for familiar commands and flags. v2 smart mode is invoked through plugin tooling or `bin/pw-smart.mjs`.
