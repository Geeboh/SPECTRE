# Resume T1 from E182 — permanent model-free qualification architecture

This is the replacement for the previously suggested model-authorization prompt. **Do not run both.** Preserve the existing T1 checkpoint, 182 evidence records, frozen prior LIFE/LAB contracts and currently active work.

## Source of truth

Read these documents on `feature/live-design-lab-rfc` without resetting or switching a busy worktree:

- `docs/rfcs/SPECTRE-LIVE-LAB.md`
- `docs/rfcs/SPECTRE-ZERO-FRICTION-LIFECYCLE.md`
- `docs/rfcs/SPECTRE-MODEL-INDEPENDENT-SELFTEST.md` (permanent new architecture)
- `prompts/00-OMP-LIVE-LAB-KICKOFF.md`

If the files are absent in your implementation checkout, fetch `origin feature/live-design-lab-rfc` and inspect the exact paths using `git show FETCH_HEAD:<path>` or another safely verified fetch; do not merge PR #2 or alter the branch solely to read the documents.

## Required changes

1. Reconcile SELF-01–SELF-10 as **permanent mandatory SPECTRE release gates**, together with existing LIFE/LAB gates. Do not mark completed until real implementations and matching evidence exist.
2. Implement a genuinely **model-independent** `spectre doctor --json` (read-only), `spectre selftest`, `spectre selftest --json`, `spectre selftest --full` and accurate `spectre status` reporting. None may require a model/provider/API key, OMP prompt session, paid inference or an operator-supplied target application.
3. Ship and use a disposable deterministic web fixture, local browser, capture, inspect, dashboard auth checks, and owned descendant-process cleanup. All evidence must be real, privacy-safe and diagnostic.
4. Distinguish S0 static package/schema inspection, S1 executable local SPECTRE/browser checks, S2 **actual** OMP host plugin loading via a documented model-free supported interface if available, and S3 separately authorized model-backed invocation. Never relabel a fake OMP test or static source inspection as S2/S3.
5. E182 proves OMP exited before command dispatch with `No default model selected`. Do not repeat unproductive keyless-provider searches or startup retries. If this exact installed OMP host has no supported model-free runtime inspection, record S2 blocked_by_host and S3 no_authorized_model; continue S0/S1.
6. Integrate bounded S0/S1 qualification automatically into one-command installation/upgrades; report truthful status in dashboard System view, with a model-free diagnostics export and precise CLI exit codes.
7. Preserve all prior authorization and ownership rules. Never touch foreign processes, production OMP credentials/profiles, other sessions or unpublished release artifacts without authorization.
8. Use targeted regression tests, capture exact evidence and failures, then continue other executable requirements autonomously. Do not spin or relax GA predicates.

## Done means

SELF-01–SELF-10 have real tests/evidence; successful self-tests operate in clean isolated HOME/XDG with no provider configuration and **zero inference calls**. S2 and S3 stay independently qualified/blocked. Report exactly which gates pass, fail, are blocked or cannot be tested. Preserve a resumable checkpoint.

## First action

Read the new self-test RFC and compare the current `spectre` CLI, doctor, browser manager, dashboard and installer against its gates. Implement the smallest actual running model-free self-test path first. Run it in isolation, then extend coverage incrementally while preserving E182 and T1.
