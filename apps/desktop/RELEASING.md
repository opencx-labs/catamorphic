# Releasing the desktop app

The desktop release contract is recorded in
[ADR 0082](../../docs/decisions/0082-desktop-prerelease-distribution.md) and
[ADR 0083](../../docs/decisions/0083-desktop-updates-and-migration-backups.md),
with Stable and Preview channels defined by
[ADR 0085](../../docs/decisions/0085-desktop-stable-and-preview-channels.md)
and integrity-pinned, on-demand harness components defined by
[ADR 0091](../../docs/decisions/0091-on-demand-desktop-harness-components.md).
The downloads bucket at `https://downloads.opencx.work` is the canonical
binary source
([ADR 0393](../../docs/decisions/0393-desktop-downloads-are-served-from-our-own-bucket.md)).
The Homebrew casks install the same notarized DMG, and the public tap carries
the small metadata files packaged apps use to discover updates. Installed apps
read those feeds from
`https://raw.githubusercontent.com/opencx-labs/homebrew-tap/main/updates`,
compiled into every copy, so the feed location never moves; only the URLs
inside the feeds and casks point at the bucket.

The npm libraries use this same release and version
([ADR 0285](../../docs/decisions/0285-one-version-for-work-and-the-framework.md)).
There is no separate library release or package version bump.

## One-time setup

1. Join the Apple Developer Program and create a Developer ID Application
   certificate. Export the certificate and private key from Keychain Access as
   a password-protected P12 file.
2. Create an App Store Connect API key with access to notarization. Download
   the P8 private key and record its key id and issuer id.
3. Create the public `opencx-labs/homebrew-tap` repository with `main` as its
   default branch. The workflow maintains its `Casks` and `updates`
   directories.
4. Use the active `opencx.work` zone in the same Cloudflare account as R2.
   In R2, create the downloads bucket and connect the custom domain
   `downloads.opencx.work` to it. Leave the bucket's `r2.dev` address
   disabled. When DNS for `work.software` is active on Cloudflare, attach
   `downloads.work.software` to the same bucket and verify an existing
   download over HTTPS before changing the release origin. Keep
   `downloads.opencx.work` connected for previously published links.
5. Create an R2 API token with **Object Read & Write** permission, applied to
   that bucket only. Record its access key id and secret access key, and the
   Cloudflare account id.
6. Create a `desktop-release` GitHub environment in this repository. Require a
   reviewer and restrict deployments to the `main` branch and `desktop-v*`
   tags.
7. Configure these environment secrets:

| Secret | Value |
| --- | --- |
| `MACOS_CERTIFICATE_P12_BASE64` | Base64-encoded Developer ID Application P12 |
| `MACOS_CERTIFICATE_PASSWORD` | Password used when exporting the P12 |
| `APPLE_API_KEY_P8_BASE64` | Base64-encoded App Store Connect P8 private key |
| `APPLE_API_KEY_ID` | App Store Connect API key id |
| `APPLE_API_ISSUER` | App Store Connect API issuer id |
| `HOMEBREW_TAP_TOKEN` | Fine-grained token with Contents write access to `opencx-labs/homebrew-tap` |
| `R2_ACCOUNT_ID` | Cloudflare account id; the workflow writes through `https://<account id>.r2.cloudflarestorage.com` |
| `R2_BUCKET` | Name of the downloads bucket |
| `R2_ACCESS_KEY_ID` | Access key id of the bucket-scoped R2 token |
| `R2_SECRET_ACCESS_KEY` | Secret access key of the bucket-scoped R2 token |

On macOS, encode a credential without line wrapping like this:

```bash
base64 -i AuthKey_EXAMPLE.p8 | tr -d '\n'
```

Never commit certificates, keys, passwords, or encoded credentials.

## Dry run

Run the `Desktop release` workflow manually from the intended commit on `main`. A
manual dispatch verifies Homebrew tap write access and that the R2 credentials
can read the downloads bucket, builds, signs, notarizes, and verifies the app,
then retains the DMG, ZIP, blockmaps, update metadata, and checksum file as
workflow artifacts. It generates and validates the cask in the runner's
checkout of the tap. It writes nothing to the bucket and pushes nothing to the
Homebrew tap.

The disposable signing runner blocks UDP port 443 so Apple's ticket lookup uses
HTTPS over TCP. This works around the hosted-runner
[HTTP/3 connection failure](https://github.com/actions/runner-images/issues/14924);
notarization, Gatekeeper assessment, and stapled-ticket validation remain required.

A manual dispatch from a feature branch verifies only npm packages. Signing
remains restricted to `main` and release tags by the desktop environment.

The signing job also launches the actual packaged app on its isolated macOS
runner, with fresh and seeded legacy profiles. It requires a visible native
window, a successful embedded-server boot, and a normal quit. It verifies
old file-origin values remain separate and untouched, and a second launch keeps
newer drafts. These checks run with the distributed fuses and without a remote
debugging port. They do not replace the manual first-use checks below.

Install the DMG from the workflow artifact on a clean Apple silicon Mac user
account. Verify:

- Gatekeeper opens Work without an override.
- Applications shows the Work icon and bundle identity: the Dock and
  Finder draw the flat orange W, on macOS 26 and on an earlier macOS.
- A `work://connect` invitation opens the installed app.
- A local project can be created, reopened, and edited.
- Claude Code and Codex each perform their one-time verified component
  download, start successfully, and start again from the cached component
  while offline. The built-in API harness, terminal, and local sandbox paths
  intended for the release also start successfully.
- A remote project can sign in, sync, mirror a conversation, and continue in
  the hosted PWA.
- `LICENSE.txt`, `NOTICE.txt`, and the bundled PWA are present in the app
  resources.
- Help > Update Channel selects Stable or Preview, and Check for Updates
  reports the expected result for each published feed.

## Publish a release

1. Run `bun run release:version --version <version>`: `x.y.z` for Stable
   or `x.y.z-alpha.n` for Preview. This updates every workspace manifest and
   `bun.lock`; `apps/desktop/package.json` remains the version source. Do not
   edit just the desktop version. `bun run release:verify` and the merge gate
   reject drift. The same command renames the breaking notes collected in
   `docs/releases/next.md`, when there are any, to
   `docs/releases/<version>.md` and leaves an empty `next.md`;
   `bun run release:verify` refuses a release that leaves notes in `next.md`
   (see [docs/releases](../../docs/releases/README.md)).
2. Merge the release change to `main` and wait for CI to pass.
3. Create and push an annotated `desktop-v<version>` tag at that exact commit.

To show notes in the in-app update prompt, add them to
`apps/desktop/build/release-notes.md` in the release change. Packaging copies
that file into the channel metadata (`releaseNotes`), and the prompt shows it
as plain text; without it the prompt names only the version. The file stays
until removed, so rewrite or delete it in each release change. Notes are
public; write them for users rather than pasting pull request titles.

The tag workflow rejects unsupported prerelease names and any tag that does
not match the desktop package version. It then:

1. Builds and packs every publishable library on Linux, checks the actual archives,
   installs them into an independent consumer with their declared host peers,
   imports their JavaScript entries with Node and Bun, checks their declarations,
   and boots a new Work server from the installed packages. The exact archives
   and SHA-512 inventory are retained as `npm-packages-<version>`.
2. Builds the repository on an Apple silicon GitHub runner, with the
   runner's newest Xcode 26 selected: only its `actool` compiles the Icon
   Composer app icon (`build/icon.icon`), so packaging elsewhere needs Xcode
   26 too.
3. Signs the app with Developer ID and submits it to Apple's notary service.
4. Verifies the signature, hardened Electron fuses in the packaged framework,
   Gatekeeper assessment, stapled ticket, bundle id,
   URL scheme, the icon's asset catalog, DMG, and ZIP.
5. Rewrites generated update metadata to the version's download URLs,
   `https://downloads.opencx.work/desktop/<version>/...`.
6. Uploads the DMG, ZIP, blockmaps, update metadata, and SHA-256 checksums to
   `desktop/<version>/` in the downloads bucket, checksums last, and confirms
   each public URL serves the expected size. Then it points the channel's
   fixed-name download (`desktop/preview/Work-arm64.dmg`, and for Stable also
   `desktop/stable/Work-arm64.dmg`) at the new DMG. No GitHub release is
   created: the bucket and the workflow artifacts are the record.
7. Generates the applicable Homebrew casks from the published DMG checksum,
   validates their Ruby syntax and style, then advances the casks and channel
   feeds together in the Homebrew tap. Stable releases advance both channels
   so Preview users converge on the vetted build.
8. Publishes those verified library tarballs to npm with the access declared by each package, in
   dependency order, using GitHub OIDC. Preview versions use `alpha`; Stable
   versions use `latest`. This adds no package approval or token prompt to a
   release. The existing desktop environment review remains unchanged.

The publication steps are rerunnable, and a published version is never
replaced. Versioned objects are write-once: an object already in the bucket is
kept when its recorded SHA-256 and size match, and a difference fails the
release. A rerun rebuilds and re-signs the app, so its files differ from the
first attempt's. When the earlier attempt published the whole version (its
`SHA256SUMS.txt` is present), the rerun uploads nothing, adopts the published
checksums and update metadata, and continues with the channel download, casks
and feeds. An unchanged cask and feed produce no tap commit. Downloads are
always publicly reachable before a feed or cask points clients to them.

When an attempt failed partway through uploading, the version is incomplete
and a rerun with different files fails. No feed references an incomplete
version, so either release a new version, or have an owner delete
`desktop/<version>/` from the bucket in the Cloudflare dashboard and rerun the
tag's workflow. Never delete a version whose `SHA256SUMS.txt` is present.

Release workflow runs are serialized across tags and dry runs. A tag run checks
existing npm channels before desktop publication and again before npm writes;
an older release cannot move either managed channel backward.

For npm, every archive is checked against the source version and full package
inventory before publication. A rerun skips versions with the same SHA-512
integrity and rejects conflicting immutable versions before writing any package.
After publication, it checks every version, integrity and channel tag. If npm
publication partly succeeds, retain the published packages and recover the
workflow; never unpublish or move the release tag. A release is unfinished until
the desktop and all npm libraries have been verified.

When npm replaces a new package's `0.0.0-stage` placeholder, it can also assign
the first real alpha to `latest` despite `--tag alpha`. The publisher removes
that accidental tag only if no stable version exists. It preserves a valid
stable `latest` and refuses to guess a previous stable version.

To recover this channel-only failure on an immutable older tag, dispatch
`Desktop release` from `main` with `repair_npm_run` set to the original tag run
ID. This mode skips preparation, signing and publication. It binds the original
repository, workflow, tag commit and successful preparation/desktop jobs, then
downloads the retained original npm artifact. Every archive and all published
integrities must match before any tag is removed. Missing/expired artifacts,
newer channels and ambiguous stable versions fail without rebuilding packages.
After repair, rerun only the original failed npm job; it skips identical
published versions and verifies the complete release. Ordinary dispatch with
the input empty still only builds and tests.

The packaged app includes the audited Claude Code and Codex TypeScript
adapters but excludes their large platform packages. If either dependency is
updated, update the matching platform version, tarball URL, and SHA-512 pins in
`src/main/harness-components.ts` for every supported platform, run its focused
tests, and repeat the clean-account first-use checks above.

`electron-builder.yml` disables Electron's RunAsNode, Node environment options,
Node inspector and extra `file:` privileges. It enables cookie encryption,
embedded ASAR integrity validation and loading application code only from ASAR.
`scripts/desktop-signature.ts` reads the actual signed Electron framework's fuse
wire and rejects missing or incorrect settings, including each architecture in
a universal binary. Packaged startup also rejects Chromium remote debugging
launch flags. Development builds retain their local debugging tools. Cookie
encryption is a one-way migration; keep it enabled in later releases.

## One-time npm setup

The npm account must own or have publish access to the `@catamorphic` scope.
Use a plan that supports restricted packages. Only `@catamorphic/workflow`,
`@catamorphic/app` and `@catamorphic/parser` are public
([ADR 0394](../../docs/decisions/0394-three-npm-packages-stay-public-and-the-rest-are-restricted.md)).

Before switching existing packages, confirm each internal image build can
read the scope using a build secret. Set the read-only `NPM_READ_TOKEN`
repository secret for the preflight, publication checks and channel repair.
These jobs run outside the desktop signing environment. After merging the
access change, an npm owner sets each restricted package private with
`npm access set status=private <package>` before any release. Verify an
authenticated install of the server and an anonymous install of the three
public libraries. Preflight stops if a restricted package is still public.

### First publication of a public package

Reserve only public names with the following procedure. A new restricted
package needs an owner to arrange restricted access and a trusted publisher
before release. Never create a public placeholder for it.

Use an authenticated npm owner to reserve a new public name with [staged publishing](https://docs.npmjs.com/staged-publishing/).
Stage a minimal package at `0.0.0` with public access and record its stage id.
npm creates a public `0.0.0-stage` placeholder for a new name. Do not stage the
intended release version: staged and published versions share npm's uniqueness
constraint. The staged `0.0.0` package is never approved or released.

Register trusted publishing with `bun run release:trust`. Keep each temporary
stage pending until its first real release has published successfully using
OIDC, then reject the temporary stage by id with `npm stage reject`. Before
that first publication, rejecting the only stage removes the name reservation
and its trusted publisher configuration. Never approve the bootstrap stage.
The helper runs the pinned npm client's `npm trust github` command for all
publishable libraries; npm may request the owner's two-factor verification.
Registration does not remove or replace an existing trust configuration. For
each package, the trusted publisher is:

- Repository: `opencx-labs/catamorphic`
- Workflow filename: `desktop-prerelease.yml`
- Environment: unset (the npm job already follows the protected desktop job)
- Permissions: direct publication and **Allow npm dist-tag**

Dist-tag management is a separate trusted-publisher permission, disabled by
default. Enable **Allow npm dist-tag** for the same repository/workflow in each
package's npm settings. The pinned CLI's `release:trust` registration does not
grant it. This is one-time owner setup so routine releases and channel recovery
can use OIDC without package-by-package approval. See
[npm's dist-tag permission](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).

Verify the first OIDC publication before calling setup complete. npm requires a
new trust configuration's first successful publication within two days; an
unvalidated configuration expires. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
Routine releases publish via OIDC. Keep the read-only registry token current
for metadata checks. The root and application manifests remain private.

Publication and channel repair install the frozen Bun lockfile and invoke the
repository's verified Node runtime with its locally patched npm client. They use
the same client as package smoke tests and trust setup; a global npm installation
does not supply release tooling. See [dependency patch provenance](../../patches/README.md).

## Downloads bucket

| Object | Cache |
| --- | --- |
| `desktop/<version>/Work-<version>-arm64.dmg`, `.zip`, both `.blockmap` files, the channel metadata (`latest-mac.yml` or `alpha-mac.yml`) and `SHA256SUMS.txt` | `public, max-age=31536000, immutable`, written once |
| `desktop/stable/Work-arm64.dmg`, `desktop/preview/Work-arm64.dmg` | `public, max-age=300`, replaced by each release of the channel |

Each object records its SHA-256 as `sha256` object metadata, which the
workflow compares before writing. The fixed-name downloads keep the versioned
file name for the browser (`Content-Disposition`). The website's Download
button links to `https://downloads.opencx.work/desktop/preview/Work-arm64.dmg`
until the first Stable release, then to the Stable one.

Versions published before the bucket existed are not in it. Their blockmaps
are missing, so the first update from one of them downloads the full archive
instead of a differential update.

## Work server deployments

Releases publish `@catamorphic/work-server` with the other libraries.
Deployments pin it and build their own server and worker images (ADR 0294).
There is no stock server image publication or image release gate.

## User install and upgrade

| Channel | Version | Homebrew cask | Update feed |
| --- | --- | --- | --- |
| Stable | `x.y.z` | `opencx-labs/tap/work` | `latest-mac.yml` |
| Preview | `x.y.z-alpha.n` | `opencx-labs/tap/work@alpha` | `alpha-mac.yml` |

The DMG for each channel is also at
`https://downloads.opencx.work/desktop/<stable|preview>/Work-arm64.dmg`.

Installed builds default to Stable for stable versions and Preview for alpha
versions. The persisted machine-wide choice is available under **Help > Update
Channel**. Switching channels never installs an older version. The app checks
the selected feed shortly after launch, every six hours of wall-clock time
(sleep counts), a minute after wake, and 15 minutes after a failed check. A
check that does not answer within two minutes is abandoned. Update activity
is logged to `~/Library/Logs/Work/updates.log`. It
asks before downloading a release and again before restarting. A release
downloaded before Work last quit is verified again from its cache (or, if
the cache lost it, downloaded again) without asking, and the next prompt
offers Restart. A restart never waits on work:
working agents are handed back and continue after the relaunch, and
terminals end (ADR 0246). DMG users can still install a newer Work app over
the existing copy in Applications.

Before a packaged version first opens an existing PGlite database, it creates
a copy under `data/migration-backups` in the Work application-support
directory. Startup fails rather than migrating without a backup. The app keeps
the two newest pre-migration copies and records success only after the
embedded server has started.
