# 0392 - macOS CI runs the native subset on pull requests and the full suite before a release

- **Status:** Accepted (amends 0129)
- **Date:** 2026-12-06

## Context

ADR 0129 runs every desktop spec on GitHub-hosted macOS runners for every CI
run. The repository is becoming private, so its Actions minutes stop being
free: a macOS minute is listed at $0.062, ten times a Linux minute. From
Nov 13 to Dec 6 2026 (317 runs), `desktop-macos` used 30,845 minutes ($1,912,
82.5% of spend) and `module-confinement-macos` 1,413 ($88). Pull requests were
69% of spend, pushes to main 22%, manual runs 9%. Linux already runs the same
129 specs in about 26 shards, and most of them do nothing differently on
macOS.

## Decision

- **Pull requests and manual CI runs** run on macOS only the specs whose
  behavior or assertions differ there: `MACOS_NATIVE_SPECS` in
  `scripts/ci-shards.ts` (Dock, window buttons, AppKit key presses, Quartz
  pointer, the macOS text system and right-click, profile reopening, the real
  Chromium OS sandbox, ...), 17 specs on 2 shards. `scripts/ci-shards.test.ts`
  keeps the list current: a spec with platform code (a `process.platform` or
  `navigator.platform` branch, or its own `native-pointer` import) must be
  native or listed in `MACOS_ALIKE_SPECS` with the reason macOS adds nothing
  there, and an entry without such code fails as stale. Choosing Cmd or Ctrl
  for the same shortcut is not platform code. The native set must fit two
  runners; growing past that is a decision, not drift.
- **macOS confinement probes** run on a pull request only when something they
  depend on changed. The planning job derives that set from the probes'
  imports and the files they start, the workspace packages they import with
  those packages' workspace dependencies, and what runs them (lockfile,
  manifests, the workflow, the planner). Every job still reports, so the
  required `checks` keeps working.
- **Pushes to main** run no macOS jobs: a merged PR ran the native subset
  against an up-to-date base (the ruleset requires it). `checks` accepts a
  skipped macOS lane only on a push.
- **By hand**, `macos.yml` runs the full suite and the confinement probes on
  any branch, for a change that touches macOS behavior outside the native set
  or to find which commit a failed release gate points at.
- **Releases** (`desktop-prerelease.yml`) sign and publish only after the full
  suite passed on the exact commit being released.

Pull requests, releases and hand runs use one reusable workflow, `macos.yml`.
Linux coverage is unchanged.

Considered: macOS on main pushes only (still about 22% of today's spend, and
a regression is found after merge anyway); a nightly full run on main
(about $190 a month; the release gate already keeps a macOS regression from
shipping, and releases come every day or two, so a nightly run would find a
regression at most a release earlier); workflow-level `paths` filters (a
skipped workflow leaves a required check pending).

## Consequences

macOS CI spend falls from about $2,600 to about $600 a month at current
volume (about 9,600 macOS minutes): a pull request takes about 22 macOS
minutes instead of about 102, a push to main none, and each release about
106. A macOS-only regression in a spec outside the native set now reaches
main and is caught by the next release's gate, which blocks that release
until it is fixed; the commits to search are those since the previous
release. App code with a macOS branch
that only a non-native spec exercises is in the same position; when one keeps
regressing, add a platform-specific assertion to its spec so that it joins the
native set. A release takes about 25 minutes longer (the suite runs beside
npm packaging, its 13 shards sharing the account's concurrent macOS runners).
