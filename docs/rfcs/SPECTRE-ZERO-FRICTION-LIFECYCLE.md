# SPECTRE Zero-Friction Lifecycle — Install / Update / Uninstall

> **Historical requirements and current-status reference (2026-12-22).** This RFC preserves the PR #2 acceptance contract; it is not an instruction to start or repeat implementation work. Some capabilities exist in the current source and RC3 has local Linux x86-64 candidate evidence, but the complete acceptance criteria below are not established as passed. See [`../release-lifecycle.md`](../release-lifecycle.md) for current release evidence and remaining gates. Treat the RFC requirements as unmet unless that ledger records scoped evidence.


**Status:** Historical PR #2 GA lifecycle contract; implementation is partial. RC3 is a published Linux x86-64 prerelease; full GA lifecycle gates remain unproven. See `../release-lifecycle.md` for scoped artifact evidence.
**Applies to:** SPECTRE Live Lab + SPECTRE-only command migration, with the existing Playwright QA capability retained.
**User requirement:** Install, update and uninstall must be **one easy command each**, automatically completing all safe, routine setup and migration work. No manual file copying, `npm ci`, browser downloads, OMP plugin relinking, awkward SSH or scattered commands.
**Current ownership boundary:** SPECTRE owns its pinned Playwright/runtime/browser. Mode A explores an explicit authorized URL with no consumer writes. Mode B `spectre test --mode managed --url URL` runs SPECTRE-owned content/geometry/network checks in private per-run XDG state; `selftest` is infrastructure diagnosis, not consumer Mode B. Mode C preserves an existing native suite; project-native `setup` is explicit opt-in.
SPECTRE owns its pinned Playwright package, managed runtime, and browser binaries/cache. Consumer-local provisioning is opt-in Mode C only; Modes A/B never write consumer packages, lockfiles, `node_modules`, Playwright config, tests, or source. Install/update/uninstall preserve consumer files and existing managed/user state by default; purge remains a separate explicit action.

## 1. Historical bootstrap proposal (not current install instructions)

The bootstrap asset below was a future proposal, not the current RC3 install flow. See `../release-lifecycle.md` for published prerelease instructions and scoped artifact evidence.

```sh
# First install (historical proposal; not a current release asset)
curl -fsSL https://github.com/Geeboh/SPECTRE/releases/latest/download/spectre-install.sh | sh -s -- install

# Every subsequent upgrade
spectre update

# Standard uninstall; keeps settings, project data, saved experiment metadata/evidence
spectre uninstall
```

Other supported entry points should be `spectre doctor`, `spectre status`, `spectre dashboard`, `spectre rollback` and `spectre uninstall --purge`. On first successful install print the local dashboard URL and a clear, secure first-use authentication path. Normal users must not need to know where Node, npm, Playwright, browser binaries, plugin links, service configs, or state files live.

The exact public asset name and `latest` pointer must be established **only after signed/checksummed release packaging and verified end-to-end installation**. Do not publish documentation that presents a nonexistent release asset as presently usable. Allow explicit `--version X.Y.Z` pins and safe offline bundle install; avoid unexpected preview/GA channel crossing.

For a system with no `curl` or no network, offer a single downloadable release bundle with its included bootstrap. A Windows implementation may use a separate PowerShell bootstrap; do not imply unsupported host compatibility. Linux first, other platforms after direct testing.

## 2. Installer responsibilities — do the work, not describe it

The installer acts as a transaction manager:

1. **Preflight** supported OS/architecture, current user authority, disk/memory, network only if needed, Node.js runtime and version (currently the preview requires Node >=24), `npm` availability, OMP host and its actual plugin profile(s), conflicting SPECTRE/Playwright Fast installations, local listening ports and required services. Print concise actionable findings.
2. **Acquire trusted release** using HTTPS, exact versioned manifest and checksums/signatures where supplied. Download to a fresh staging directory; verify hashes/manifest and expected package metadata before executing or activating. No direct execution from unverified archive paths. Record provenance.
3. **Resolve dependencies automatically**: use a compatible installed Node if possible; otherwise provision a supported **user-local, version-pinned** runtime in SPECTRE's own managed location without replacing system Node. Install SPECTRE's pinned npm dependencies and a functioning **Chromium** binary by default. Detect required Linux shared libraries. Where system package installation or privileged changes are genuinely unavoidable, explain the exact scope and obtain approval via one prompt; never silently sudo or alter global OS/runtime versions. Optional Firefox/WebKit engines can be set up via a single `spectre browsers install --all` (or a documented supported equivalent).
4. **Install into a stable owned location** separate from the caller's working directory and project checkout. Recommend per-user versioned directories, with an atomic `current` pointer and a stable CLI shim on PATH; avoid relying on an extracted ZIP left in an arbitrary folder. Honor user-specified prefixes/data roots and supported XDG dirs. Never write into other projects unless explicitly requested.
5. **Integrate OMP automatically** when present: register/link the verified SPECTRE plugin in the *active* user/profile scope, publish the `spectre` skill and `/spectre` command, and verify it is discoverable. Do not require users to paste AGENTS snippets or manually reload plugin registrations. If OMP cannot be restarted safely because an agent/session is active, preserve the running task and show exactly one clear "restart OMP to activate" notice. If OMP is absent, a working standalone SPECTRE CLI/dashboard remains installable; identify the optional integration status instead of faking complete OMP installation.
6. **Migrate existing v1/v2/v3-preview Playwright Fast / SPECTRE installs**: find known plugin links and installed duplicate native extensions/skills, old CLI shims, obsolete labels and stale AGENTS snippets. Auto-replace or disable only installer-owned or otherwise authoritatively identified components; **back up every old owned component and prior config before changes**. For ambiguous foreign/user-managed files, show exact paths and ask for a single focused decision rather than deleting them without permission. Old `/pw-fast`, `playwright_fast`, `pw-smart` and old skill must not remain registered from the GA package itself.
7. **Initialize/upgrade state**: use private, persistent paths for SQLite, experiment manifests, permissions and encrypted/permissioned secrets; never store mutable state inside the versioned program dir. Preserve allowed origins, dashboard preferences, sessions metadata and existing evidence. Snapshot prior SQLite database with a consistent SQLite backup before schema migrations and use backward-compatible, tested migrations.
8. **Configure secure defaults**: loopback-only dashboard, private operator token, no public CDP port, managed browser binary/cache, reasonable resource/retention defaults, and no cloud account. If the user elects LAN, offer one guided option to detect LAN IP and provision/configure TLS; do not silently expose browser screenshots on the network. Browser trust of a self-signed certificate may require an explicit step; don't claim it is trusted automatically.
9. **Start/enable services if appropriate**: reuse an existing owned user service when safe; otherwise manage a user-scope dashboard/service launcher without sudo. Never terminate unrelated active OMP sessions or site servers. Print the dashboard URL after successful startup, and provide one `spectre dashboard` fallback command where persistent user services are unavailable.
10. **Self-test before declaring success**: confirm `spectre version`, Node runtime selection, active installed plugin metadata, `spectre doctor`, browser startup, local dashboard auth/readiness, a disposable browser screenshot, required filesystem access and schema integrity. Test newly installed commands in a fresh OMP host context when possible. Distinguish "filesystem installed, restart required" from "fully active and verified".
11. **Commit install transaction**: write an installation receipt/manifest recording all paths owned, package version, asset hashes, runtime/browser versions, previous version and backup locations, plugin identity, service ownership, config/data roots, and health evidence. Remove only temporary staging files. On failure, revert activated files, plugin pointer and owned service changes; restore previous working version and report the precise blocker and any non-rollbackable OS changes.

**Quiet by default; verbose when it fails:** concise progress milestones, a final verified summary and paths for logs/diagnostics. Support `--dry-run`, `--json`, `--yes` for unprivileged preauthorized steps, `--non-interactive` for automation, and exit codes usable by CI. `--yes` does not authorize permanent deletion of data, unsafe network exposure, or elevated OS changes.

## 3. Upgrade — `spectre update`

Routine update must be a **single** operation; no manual download, unzip, npm commands, browser reinstallation, migration scripts, DB backup or OMP plugin relinking.

- Check installed channel and release manifest; do not automatically switch from stable to preview.
- Download and verify into an isolated immutable staging version, resolve pinned dependencies, install any missing compatible browser binaries, then run tests/smoke/health checks **before activation**.
- Snapshot configuration and SQLite state; run tested schema migrations in a reversible procedure. Do not assume old binaries can read migrated schema without rollback handling.
- Atomically move the *managed* program pointer and plugin link to the version being activated; move/replace the owned service only if health checks pass. Keep a last-known-good version and backup.
- Confirm active `spectre` CLI, dashboard, browser launch and OMP registration. If OMP holds the old extension in memory, leave it undisturbed and show restart-required; never claim the new model tool is loaded until a fresh host confirms it.
- On failed download, migration, compatibility, browser launch or health check, automatically restore the last-known-good **binary + matching state** and leave a clear failure report. No half-installed release.
- If a live SPECTRE Lab experiment is active, do not silently kill it: defer activation or request one decision to finish/stop it. Active work must never be overwritten by upgrade.
- Preserve operator token, secure local settings, themes, projects, saved experiment manifests, evidence and browser caches where compatible. Never reset auth silently.
- `spectre rollback` should restore the previous installed version and appropriate state backup, with explicit warnings about revisions created after upgrade.
- `spectre update --check` is read-only and reports version/compatibility. `spectre update` applies after safe preflight.

## 4. Uninstall — `spectre uninstall`

- Default **keep data**: detach only installer-owned SPECTRE command shim, OMP plugin registration, background service and package/runtime files not shared with other applications. Stop managed browser/lab sessions safely (warn if active); do not touch project source files, OMP itself, system Node, other plugins or unrelated system packages.
- Read the installed receipt and remove only files explicitly owned by that install. Do not remove arbitrary paths just because the name resembles `playwright` or `spectre`. Report unmanaged/foreign legacy copies without deleting them.
- Preserve config, SQLite data, credentials (subject to local security policy), backups and experiment/evidence records by default, with output explaining where they remain and how to restore them.
- `spectre uninstall --purge` is a separate explicit destructive choice with scoped confirmation of exactly which **SPECTRE-owned** data/backups are removed. This must not be implied by `--yes`.
- Standard uninstall is idempotent. Partial failures are reported precisely; safe retries resume using the receipt. After uninstall, `/spectre` must not be discoverable from the owned plugin instance, and stale global/project conflicts must be flagged.
- A copied/standalone SPECTRE installation outside the owned manifest must remain untouched.

## 5. GA UI and CLI integration

- The dashboard should offer a simple **System** page with current version, browser readiness, plugin/OMP state, update available, last successful health check, backup and rollback status. "Update" may initiate a locally authorized update workflow but must not make silent privileged host modifications from a web page.
- `spectre status` summarizes runtime, dashboard URL, health, optional OMP integration, browser binaries, conflicts, pending restart, update state and last failure.
- `spectre doctor --fix` can safely resolve **owned** repairable issues and install missing user-local runtime/browser dependencies with approval rules unchanged; plain `doctor` remains read-only.
- Printed dashboard URL and sign-in flow should be the natural post-install result, not instructions to manually configure tokens or services.
- No forced signup or cloud connection; LAN optional with TLS and existing permission boundaries.

## 6. Required automated acceptance gates (LIFE-01..LIFE-14)

| ID | Demonstrated property |
| --- | --- |
| LIFE-01 | One supported Linux bootstrap install command on a clean standard host yields a working SPECTRE CLI, actual Chromium browser and local dashboard, without subsequent manual npm/Playwright commands. |
| LIFE-02 | Without system Node 24+, install uses an isolated compatible runtime and does not alter unrelated Node programs. |
| LIFE-03 | Installer finds OMP when present and configures exactly one SPECTRE plugin; command/tool/skill registrations verified in a newly started OMP process. |
| LIFE-04 | Upgrade of a real v2/v3-preview installation detects and migrates owned legacy links without leaving old GA registrations; unrelated files and running agents are not destroyed. |
| LIFE-05 | Re-running installer or update produces an idempotent working state, with no duplicate services, plugins or database migrations. |
| LIFE-06 | Source versions, lockfile dependencies and downloads are pinned/verified against the exact release manifest; corrupted or untrusted assets fail closed. |
| LIFE-07 | Upgrade downloads, stages, backs up and health-checks itself, and automatically rolls back binary/state on injected failure. |
| LIFE-08 | A genuine SPECTRE Lab browser session cannot be silently terminated or replaced mid-update; user sees a safe deferred activation state. |
| LIFE-09 | `spectre uninstall` removes owned plugin/service/CLI/program pieces, leaves all user data intact and reports preserved paths. |
| LIFE-10 | `spectre uninstall --purge` requires explicit scope and confirmation, deletes only owned SPECTRE data, and never removes user project files or unrelated dependencies. |
| LIFE-11 | The dashboard works on local loopback by default; installing does not open LAN or CDP. Opt-in LAN setup requires TLS and authorization and is verified from a second device. |
| LIFE-12 | Unsupported OS/privileged dependency/offline failure yields one actionable error and no half-installed system. No unauthorized sudo. |
| LIFE-13 | Install/upgrade/uninstall all work from outside the repository and from a different working directory, without requiring source checkout or copying snippets into AGENTS.md. |
| LIFE-14 | The final `spectre status` and dashboard System view accurately distinguish installed, verified, active, restart-required, degraded and rolled-back states, showing a human-friendly next step only when genuinely needed. |

## Model-independent self-test (permanent cross-cutting requirement)

The installer and updater must run deterministic SPECTRE diagnostics and self-test **without an LLM, model choice, API key, OMP conversation or inference requests**. `spectre doctor --json` is read-only; `spectre selftest [--json|--full]` launches a disposable local fixture and real browser and verifies lifecycle cleanup. Reports distinguish static package checks (S0), executable local qualification (S1), actual OMP host registration when a supported model-free interface exists (S2), and separately authorized model-backed invocation (S3). If OMP cannot expose loading without model setup, record blocked_by_host rather than failing or misrepresenting local SPECTRE tests. This requirement is enforced by SELF-01–SELF-10 in `docs/rfcs/SPECTRE-MODEL-INDEPENDENT-SELFTEST.md` and applies to all future releases. Passing S0/S1 does not waive live OMP LIFE/LAB gates.

## 7. Definition of done

**A successful release must be operable by a non-developer.** The user should execute one install command, see an actual dashboard with a working browser, and immediately use `/spectre` from an available OMP host. Future changes require only `spectre update`; removal requires only `spectre uninstall`. Every safe required dependency, runtime, browser, upgrade/migration and local-service step is automatic. Only privileged, privacy-sensitive, unmanaged-file or destructive actions may require focused permission.

No GA if automatic Chromium setup, SPECTRE-only tool migration, safe backup/rollback, clean uninstall or live dashboard readiness still depends on manual instructions.
