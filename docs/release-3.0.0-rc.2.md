# SPECTRE 3.0.0-rc.2

Linux x86-64 release candidate. Not a GA release. The archive was built from an uncommitted RC1 package-tree snapshot. Source reconciliation followed in commit `5d2c9f7f155fe48319aa97f9f2e8918574683f6b`; the archive was not rebuilt or modified.

## Download

- [Linux x86-64 archive](https://github.com/Geeboh/SPECTRE/releases/download/v3.0.0-rc.2/spectre-3.0.0-rc.2-linux-x64.tar.gz)
- [SHA-256 sidecar](https://github.com/Geeboh/SPECTRE/releases/download/v3.0.0-rc.2/spectre-3.0.0-rc.2-linux-x64.tar.gz.sha256?cachebust=rc2-portable)
- SHA-256: `67fee7066a9fd8889374d11499f778c01d688180f72a2a46d55e8574a42f1335`

## Install

Download and extract the archive. Replace both example paths with the extracted bundle path.

```bash
node /absolute/path/to/spectre-3.0.0-rc.2/bin/spectre.mjs install --source /absolute/path/to/spectre-3.0.0-rc.2
```

This route was tested with the exact archive. It created a working public `spectre` command, registered one OMP plugin, passed repeat installation, and completed a real Chromium test.

## Update from v2.0.3

Download and extract RC2. Authorize only the exact installed v2.0.3 path.

```bash
node /absolute/path/to/spectre-3.0.0-rc.2/bin/spectre.mjs install --source /absolute/path/to/spectre-3.0.0-rc.2 --authorize-legacy-path /absolute/path/to/omp-playwright-fast-v2.0.3
```

The isolated migration preserved `timeout: 17321`, Chromium project selection, and a unique history marker. Injected failure after RC2 registration and launcher creation, before lifecycle manifest commit, restored v2.0.3 automatically. The old version started and read the original settings and history without manual repair. This does not prove rollback after RC2 activation or a SPECTRE database migration. No newer RC artifact exists, so `spectre update --source PATH` was not tested.

## Uninstall

Run this command to remove verified SPECTRE-owned files and retain user data:

```bash
spectre uninstall
```

The isolated removal preserved settings, history, and an unknown-path sentinel. The default `state.db` did not exist before that clean uninstall, so database-content retention is unverified. This candidate has no separate removal preview.

## Requirements and limits

The artifact was tested on Linux x86-64 with Node.js 24.23.0 and OMP 19.7.0. Installation needs write access to the user's home and OMP profile. It does not need root. npm and Chromium dependencies were cached during testing. Network and offline behavior are unverified.

The bundled `./install.sh --plugin` path, public bootstrap acquisition, and managed Node download are unverified. Do not use that script as the verified install route. No broader OS support matrix is declared. Other targets are untested and unclaimed.

Doctor S0 passed. S2 was blocked by the host's model-independent OMP introspection qualification. S1 and S3 did not run. Self-test S0/S1 and the real Chromium test passed. The release remains a prerelease.