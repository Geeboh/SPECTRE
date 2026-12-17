# SPECTRE 3.0 release candidate

SPECTRE combines browser QA, a local dashboard, and Live Lab design workflows in one OMP plugin. Version `3.0.0-rc.2` is a release candidate, not a GA release.

## Breaking identity change

SPECTRE 3.0 replaces the v2 Playwright Fast public names. Use these interfaces:

| v2 interface | SPECTRE 3 interface |
| --- | --- |
| `/pw-fast doctor` | `/spectre doctor` |
| `/pw-fast plan` | `/spectre plan` |
| `/pw-fast run` | `/spectre test` |
| `playwright_fast` | `spectre_manage` |
| `pw-smart` executable | `spectre` CLI |
| `playwright-fast` skill | `spectre` skill |

This change removes the old interfaces from the package. It does not remove separately installed plugins, skills, project instructions, or user data. Run `node scripts/diagnose-install.mjs --project PATH` to locate stale installations before removing any copy. The diagnostic only reports paths and never edits user files.

## Install this release candidate

The Linux x86-64 release bundle uses Node.js 24 or later. The installer provisions pinned Node.js v26.15.0 in your XDG data directory when needed and checks its SHA-256 before extraction.

```bash
./install.sh --plugin
```

The installer stages a package generation, installs its locked dependencies, checks Chromium, and creates an owned `~/.local/bin/spectre` launcher if no unowned command occupies that path. With OMP available, it registers the plugin. Without OMP, it installs standalone mode; OMP commands and tools remain unavailable until you install OMP and rerun the installer. The launcher resolves the active generation and selected Node runtime. Uninstall removes the verified launcher and only a verified SPECTRE-managed Node runtime. `spectre update` requires `--source PATH`. If OMP lists an `omp-playwright-fast` plugin, `spectre install --source PATH` reports its exact path and preserves it. Pass `--authorize-legacy-path PATH` to back it up and replace that exact registration. This explicit authorization does not prove historical ownership. The release-bootstrap URL remains unpublished.

To install the bundled skill without linking the plugin, use `./install.sh --global-skill` or `./install.sh --project-skill PATH`. Do not overwrite a user-managed skill copy without reviewing it.

## Run browser QA

OMP commands route QA requests through `spectre_manage` and Live Lab requests through `spectre_lab`.

```text
/spectre doctor
/spectre plan --profile affected --browser chromium
/spectre test --profile affected --browser chromium
/spectre setup --browser all
/spectre test --profile matrix
/spectre debug --lines 80
```

The installed CLI uses the same commands:

```bash
spectre doctor
spectre plan --profile affected --browser chromium
spectre test --profile affected --browser chromium
spectre setup --browser chromium
```

For checkout development, use `node bin/spectre.mjs <command>`.

`setup` installs the Playwright package only when the project lacks it, then installs the selected browsers. Add `--with-deps` only when you approve system package changes. SPECTRE preserves the project's existing Playwright config.

Supported profiles are `quick`, `smoke`, `affected`, `failed`, `matrix`, and `full`. `matrix` and `full` run the projects declared in the project's Playwright config. They do not guarantee that all three browser engines are configured. `affected` uses conservative fallback-to-all when the changed-test relationship is uncertain. The default worker count is capped by CPU and available memory; `--workers N` sets an explicit limit from 1 to 32.

SPECTRE writes QA reports and console evidence under `.playwright-fast/`. Existing run history stays in place. The new package does not rename or delete that user data.

## Use Live Lab

Start an agent workflow with `/spectre lab <goal>`. Start the local operator dashboard from a shell with:

```bash
node bin/spectre.mjs lab
```

The dashboard binds to loopback by default. It uses an authenticated operator token and does not expose a browser debugging port. LAN access requires explicit configuration and TLS. Dashboard metadata access does not grant access to authenticated page pixels.

Live Lab keeps temporary typed CSS edits in a managed browser session. Inspect DOM, computed styles, and element geometry. Undo, redo, or reset edits without changing application source. Fork isolated candidate sessions for subjective work, compare them against the same viewport and baseline, and use an independent review. Only promote an accepted candidate through the source-promotion flow. Verify promoted source in a fresh browser without injected styles.

## Run the local acceptance fixture

The repository includes a deterministic responsive test application. The fixture server binds to a dynamically allocated loopback port. Playwright starts and stops it for the test run.

```bash
npm run lab
npm run live-lab:test
```

The fixture exercises CSS mutation and history, desktop/tablet/mobile layouts, isolated sessions, dashboard observation, source promotion, accessibility, errors, and visual checks. It is the authorized target for foundational acceptance. Real-application integration remains an additional release check.

## Start the dashboard and manage data

Run `node bin/spectre.mjs dashboard --help` to inspect supported options. The dashboard binds to `127.0.0.1` by default. A non-loopback bind requires explicit LAN mode; use TLS for LAN access. The dashboard does not open a browser debug port.

Back up state to a new path:

```bash
node bin/spectre.mjs backup --data PATH --out PATH
```

Restore into a new path:

```bash
node bin/spectre.mjs restore --data PATH --from BACKUP
```

Replacing an existing database requires a separate, non-overwriting `--backup PATH`.

## Verify this checkout

```bash
npm test
npm run live-lab:test
```

The fixture tests launch real Chromium. The Node integration tests cover CLI, service, dashboard, cancellation, candidate isolation, promotion, and extension adapters. A passing repository test run does not prove compatibility with every OMP host or real application.

This release candidate supports local-source transactional updates with `spectre update --source PATH`. `spectre uninstall` preserves application data; `spectre uninstall --purge --confirm "PURGE SPECTRE DATA"` explicitly removes the default SPECTRE state database. Exact-path `omp-playwright-fast` migration is opt-in and keeps a verified backup. OMP model-backed invocation and cross-device LAN behavior remain unverified. The public release bootstrap is not published, and no GA claim is made.

## Install from the local release bundle

Extract the Linux x86-64 bundle, then run the installer from its package directory:

```bash
tar -xzf spectre-3.0.0-rc.2-linux-x64.tar.gz
cd spectre-3.0.0-rc.2
./install.sh --plugin
spectre doctor --json
```

To update from a newer local bundle, run `spectre update --source /path/to/spectre-3.0.0-rc.2`. Run `spectre uninstall` to remove owned components and preserve data. Run `spectre uninstall --purge --confirm "PURGE SPECTRE DATA"` only when you intend to delete SPECTRE state.
