# SPECTRE 3.0.0-rc.4

SPECTRE 3.0.0-rc.4 is a Linux x86-64 prerelease. It is not stable 3.0.0. Install it with the version-pinned, checksum-verifying bootstrap in the README; the GitHub `latest` endpoint is not used for prereleases.

## Changes

- Native `spectre_lab` can open, retrieve, inspect and close browser sessions owned by the authenticated main OMP agent.
- Live Lab workflows use those dashboard-owned Chromium sessions and their baseline revisions. Candidate CSS refinement, preview, review, acceptance and cancellation stay behind the authenticated dashboard bridge and existing agent-role checks.
- Candidate operations validate revisions and origins, bound their requests and responses, and clean up browser grants and resources after cancellation or shutdown.
- Missing workflow identifiers and revisions now fail validation with actionable errors before session lookup.

## Upgrade and removal

Use the RC4 incoming installer (`./install.sh --plugin`) for the RC3-to-RC4 transition. It preserves SPECTRE configuration and SQLite state. Provider-backed model inference is not required for migration or plugin-registration qualification.

The supported lifecycle commands remain `spectre update`, read-only `spectre update --check`, and data-preserving `spectre uninstall`. Only Linux x86-64 is qualified for this prerelease.
