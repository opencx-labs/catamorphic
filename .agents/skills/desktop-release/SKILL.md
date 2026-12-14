---
name: desktop-release
description: "Use when preparing, dry-running, publishing, repairing, or verifying a synchronized Work Stable or Preview release: the macOS desktop, Homebrew casks and update feeds, public and restricted Catamorphic npm libraries. Not for ordinary desktop development."
---

# Desktop release

Publish the signed, notarized macOS app and npm libraries from one
immutable tag and version, keeping the downloads bucket
(`https://downloads.opencx.work`), npm and the Homebrew Stable and Preview
channels in step.

## Read first

Read these completely before changing or publishing anything:

- [apps/desktop/RELEASING.md](../../../apps/desktop/RELEASING.md): setup, secrets,
  dry run, publication steps, channels, and clean-account checks.
- [.github/workflows/desktop-prerelease.yml](../../../.github/workflows/desktop-prerelease.yml)
  (workflow name "Desktop release"): tag pushes publish; default manual dispatch
  only builds and verifies. The explicit main-only bootstrap channel repair
  changes only already-published npm metadata, as described in RELEASING.md.
- [scripts/desktop-release.ts](../../../scripts/desktop-release.ts): tag, version,
  cask and feed rules.
- [scripts/release-packages.ts](../../../scripts/release-packages.ts): workspace
  version synchronization, tarballs, standalone installs and npm publication.
- [docs/releases/README.md](../../../docs/releases/README.md): the breaking
  notes a release carries for operators and embedders.
- `apps/desktop/package.json`: the version being released.

When changing distribution, updates or harness packaging, also read ADRs
[0082](../../../docs/decisions/0082-desktop-prerelease-distribution.md),
[0083](../../../docs/decisions/0083-desktop-updates-and-migration-backups.md),
[0085](../../../docs/decisions/0085-desktop-stable-and-preview-channels.md),
[0091](../../../docs/decisions/0091-on-demand-desktop-harness-components.md),
[0146](../../../docs/decisions/0146-work-application-identity.md) and
[0393](../../../docs/decisions/0393-desktop-downloads-are-served-from-our-own-bucket.md). When the release
carries new migrations, use the `database-conventions` skill and read them; packaged
apps back up the database before migrating (ADR 0083).

Supported today: Apple silicon macOS only. Stable is `x.y.z`, Preview is
`x.y.z-alpha.n`. Another prerelease name, a nightly, Intel or another platform
needs a product decision and release work first; never weaken the guards to get one.

## Authority

A direct request to publish a release authorizes the release preparation change
and PR, the dry run, pushing the annotated tag, and monitoring and verifying the
result. It does not authorize bypassing required reviewers, moving or force-pushing
a public tag, weakening repository or environment protections, installing the app
on the user's Mac, or reading secret values.

If the user did not name a version and channel, look at the package version,
the `desktop-v*` tags and the tap's feeds, propose the next version, and wait for
confirmation. "Release" alone does not mean Stable.

## Stop before tagging if

- the release commit is not on `main`, or CI for that exact commit did not pass;
- the dry run for that exact commit did not succeed;
- the `desktop-release` environment lacks one of the ten secret names in
  RELEASING.md or its reviewer and branch/tag protection;
- the tag already exists, or `https://downloads.opencx.work/desktop/<version>/SHA256SUMS.txt`
  already answers;
- `docs/releases/next.md` on the release commit still has notes
  (`bun run release:verify` refuses it);
- the tap, the downloads bucket or their credentials are not ready (the dry run
  checks tap write access and bucket read access).
- the repository secret `NPM_READ_TOKEN` is missing or internal builds lack
  read access to restricted packages (ADR 0394);
- npm scope ownership and each library's trusted publisher are not ready.
  First publication needs one-time authenticated bootstrap; see RELEASING.md.

## 1. Prepare

1. Work in a dedicated worktree. Fetch `origin` with tags. Record the `origin/main`
   SHA, the latest `desktop-v*` tag, and the intended version.
2. Check environment and ruleset metadata with `gh` (for example
   `gh secret list --env desktop-release` lists names only). Never print values.
3. If the version needs a bump, run
   `bun run release:version --version <version>` on the release branch. This
   updates every library and private app plus `bun.lock`; do not edit just the
   desktop manifest. It also renames a non-empty `docs/releases/next.md` to
   `docs/releases/<version>.md` and leaves `next.md` empty. Read that note:
   each entry says what breaks and what to do, and every breaking pull
   request since the last release has one. Run `bun run release:verify`
   (it refuses notes left in `next.md`). Check the pair:
   `bun scripts/desktop-release.ts verify --tag desktop-v<version> --package-version <version>`
   and `bun run test:file scripts/desktop-release.test.ts`.
4. If Claude Code or Codex dependencies changed, update
   `apps/desktop/src/main/harness-components.ts` together: platform package
   version, tarball URL and SHA-512 integrity for every supported platform. Run
   its tests. Never ship a floating version or a missing integrity pin.
   `bun scripts/harness-bump.ts <claude-code|codex> [version]` moves a
   harness's SDK, CLI version and every integrity together (ADR 0196); the
   scheduled harness bump workflow opens those pull requests daily.
5. Run `bun run check`, push, open the PR, wait for checks and the required human
   review. Never merge by bypass.
6. After merge, fetch again and confirm `main` has the intended version and green
   CI. If `main` moved since, repeat the exact-commit checks on the new SHA.

If `main` already carries the intended version, skip the PR.

## 2. Dry run the exact commit

```sh
gh workflow run desktop-prerelease.yml --ref main
gh run list --workflow desktop-prerelease.yml --limit 1 --json databaseId,headSha,status
```

Confirm the run's `headSha` is the recorded SHA and watch it to completion
(`gh run watch <id>`). The environment requires reviewer approval, so the run
waits for a person. A dispatch signs, notarizes, verifies and uploads the DMG,
ZIP, blockmaps, feed and `SHA256SUMS.txt` as workflow artifacts. It never writes
to the bucket or the tap. It also packs and tests every npm library without
publishing. Work server deployments build their own images from the pinned
libraries (ADR 0294).

For a signing-credential change or a material packaging change, pause for the
clean-account install checks in RELEASING.md. Never claim Gatekeeper, URL-handler,
harness first-use or update checks you did not perform.

## 3. Publish with an immutable tag

Right before tagging, recheck that `origin/main` is still the validated SHA, that
the tag and the version's downloads do not exist, and rerun the verifier. Then:

```sh
git tag -a desktop-v<version> <sha> -m "Work <version>"
git push origin refs/tags/desktop-v<version>
```

The tag workflow is the only publisher. It writes `desktop/<version>/` to the
downloads bucket and confirms it is public, then Preview moves
`desktop/preview/Work-arm64.dmg` and advances `Casks/work@alpha.rb` and
`updates/alpha-mac.yml`. Stable also moves `desktop/stable/Work-arm64.dmg` and
advances both casks and both feeds (`latest-mac.yml`, `alpha-mac.yml`) so
Preview users converge on it. There is no GitHub release.

Watch the tag run to completion. Diagnose a failure before rerunning. Rerunning
the same tag's workflow is safe once the cause was transient or external: a
completely published version is adopted, never replaced, and unchanged tap files
make no commit. A partly uploaded version with different files fails the rerun;
follow RELEASING.md and ask the user before anything is deleted from the bucket. If the tagged code is wrong, keep the tag as history, fix it in a new
PR, and release a new version. Never move, delete or reuse a published tag. If
publication partly succeeded, leave the partial state and report it exactly.

For npm's accidental first-alpha `latest` tag, use the exceptional
`repair_npm_run` dispatch documented in
[RELEASING.md](../../../apps/desktop/RELEASING.md). It verifies the original
immutable run, tag and retained package inventory before changing channels;
it never rebuilds or publishes packages. The same trusted publisher needs the
separate **Allow npm dist-tag** permission. Preserve validated publisher IDs
when enabling this permission. Ordinary dry runs remain read-only.

## 4. Verify the public release

Use a temporary directory for downloads and a tap clone. Confirm, with anonymous
requests to `https://downloads.opencx.work`:

- the DMG, ZIP, both blockmaps, the channel feed and `SHA256SUMS.txt` exist under
  `desktop/<version>/`, downloaded files match the checksums, and they are served
  with `Cache-Control: public, max-age=31536000, immutable`;
- the channel's fixed-name DMG (`desktop/preview/Work-arm64.dmg`, and for Stable
  also `desktop/stable/Work-arm64.dmg`) has the version's DMG checksum;
- the tap files for the channel (above) all advanced in one commit made after the
  tag run published the downloads, each cask names the version and DMG checksum,
  and each feed points only at `https://downloads.opencx.work/desktop/<version>/`;
- only `@catamorphic/workflow`, `@catamorphic/app` and `@catamorphic/parser`
  install anonymously. Verify the remaining libraries with organization access;
- every library has the same npm version and its published integrity
  matches the retained tarball; Preview advances `alpha` without changing
  `latest`, and Stable advances `latest`;
- the workflow run URL and the version's download URLs are recorded for the user.

Do not run `brew install`, replace `/Applications/Work.app`, or run an updater
against the user's copy without explicit permission. List the manual checks that
remain: clean-account install, harness first-use download and offline restart, and
on the next release of each channel, in-app update and `brew upgrade` from the
previous public version.
