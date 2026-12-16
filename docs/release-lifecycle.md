# SPECTRE release lifecycle

SPECTRE 3.0 needs one documented command or native action for each lifecycle stage. Users must reach first use after install, upgrade without losing compatible state, and remove SPECTRE without losing user data.

## Install

The documented install action must configure routine dependencies and reach a verified first use. It must verify the staged artifact before activation. It must not modify unrelated projects or shared tools.

## Upgrade

The documented upgrade action must preserve compatible settings and user data. It must verify the staged version before activation. If verification fails, it must restore the previous working version and compatible state.

## Remove

The documented removal action must remove only SPECTRE-owned components and retain user data and settings by default. Data purge requires separate explicit confirmation.

## Release evidence

Record evidence for every advertised target. Do not mark a gate complete without testing the release artifact.

- [ ] Install from a clean environment and reach first use.
- [ ] Repeat install without duplicate SPECTRE components.
- [ ] Upgrade and verify that user state remains intact.
- [ ] Inject an upgrade failure and verify rollback to the previous working version and compatible state.
- [ ] Remove SPECTRE and verify that user data and settings remain.

No release-artifact evidence is recorded in this checklist yet.
