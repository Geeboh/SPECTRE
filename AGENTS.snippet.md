When implementing, repairing, or reviewing browser-facing functionality, use the `spectre_manage` tool or `/spectre` command to plan and run browser QA. Browser verification is required for interaction changes, responsive design, forms, navigation, and visual regressions. Skip browser work for documentation-only changes and design discussions. For routine work, run `plan` then `test` with `profile=affected` or `quick` on Chromium. For complex UI refinements, use Live Lab to inspect the rendered page, experiment in isolated browser sessions, and request independent review. Promote accepted CSS once, then verify the source in a fresh browser without injected styles. Do not claim success for skipped runs.

Before browser QA, run the project-local model-independent `node bin/spectre.mjs doctor --json`. For an authorized OMP browser request, use `spectre_manage` or `/spectre`; do not claim success for skipped runs.

## Project workspace and release invariants

- Use the owner-designated canonical checkout. From its root, start or resume normal OMP work with plain `omp`; never direct users to generated worktrees. Do not create clones or worktrees by default.
- Preserve the approved release scope and existing work. Do not add features or change release artifacts without authorization.
- Keep install, upgrade and removal simple and project-owned; automate routine dependencies and migrations through those commands. Verify a staged update before activation; restore the previous working version and compatible state on failure. Preserve user configuration and data by default.
- Diagnose failures before changing runtime behavior. Use bounded checks and private, redacted diagnostics under `.runtime/diagnostics/`; retain command, exit status and relevant evidence.
- Keep generated tooling state out of Git. `.codegraph/` is ignored generated state; never commit it.