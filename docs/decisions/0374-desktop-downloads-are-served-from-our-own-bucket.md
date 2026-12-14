# 0374 — Desktop downloads are served from our own bucket

- **Status:** Accepted
- **Date:** 2026-12-06
- **Supersedes:** the canonical binary source in 0082, 0083 and 0085 (GitHub Releases)

## Context

Every desktop binary has been a GitHub Release asset on the source
repository, and the update feeds, Homebrew casks and website pointed at those
assets. The repository is becoming private. Release assets of a private
repository are not reachable anonymously, so installs, `brew install`, the
website's Download button and in-app updates would all fail.

The update feed location itself is compiled into every installed copy
(`publish.url`, the public `opencx-labs/homebrew-tap` repository's `updates`
directory). It must not move, or existing installs would never hear of a
later release.

## Decision

A Cloudflare R2 bucket, served at `https://downloads.work.software`, is the
canonical home of desktop binaries. Each version publishes
`desktop/<version>/` with the DMG, ZIP, both blockmaps, that version's channel
metadata and `SHA256SUMS.txt`. Versioned objects are write-once: an object
already present is kept when its recorded SHA-256 and size match, and any
difference fails the release instead of replacing it. They are served with
`Cache-Control: public, max-age=31536000, immutable`. The checksum file is
written last, so its presence means the version is complete. A rerun that
rebuilt the app adopts a completely published version, using its published
checksums and metadata for the casks and feeds, rather than failing or
replacing it. A partially published version is never completed with different
files.

Each channel also has a fixed-name copy of its DMG for the website,
`desktop/stable/Work-arm64.dmg` and `desktop/preview/Work-arm64.dmg`, made by
a server-side copy with a five minute cache lifetime. A Stable release moves
both, as it advances both feeds.

The tag-triggered workflow writes through R2's S3 API with a token limited to
object read and write on that bucket, stored as `desktop-release` environment
secrets. It confirms that every versioned public URL serves the expected size
before it moves the channel copies and before it advances the tap. Manual
dispatch checks the bucket credentials and writes nothing. The tag remains the
release trigger; the workflow no longer creates GitHub Releases, and the
bucket plus the retained workflow artifacts are the release record.

Feeds and casks stay in the public tap exactly as before; only the URLs inside
them move to the bucket. The update banner links to no release page: it shows
the feed's release notes when they are present, and otherwise the version.

Considered: GitHub Releases on a separate public repository. Rejected: it
would have kept everything on GitHub, but split release notes and provenance
from the private source, made every release visible on a public repository
page, and tied downloads to a host whose domain and caching we do not
control.

## Consequences

Downloads and update URLs are on a domain we own, so the host can change
again without touching installed apps. Installed builds reach the bucket only
through the tap's feeds. Until a release advances a published feed, that feed
and its cask still name GitHub Release assets, so a release from this
workflow must advance every published channel before the repository becomes
private.

Publishing needs the Cloudflare zone, bucket, custom domain and token
described in `apps/desktop/RELEASING.md`. A failure after a version was
published is recovered by rerunning the workflow, which adopts what was
published. A version left incomplete with different files needs a new
version, or an operator who removes the incomplete objects no feed
references. Differential updates from versions published only on GitHub fall
back to a full download, because their blockmaps are not in the bucket.
Release notes no longer come from pull request titles, which are private.
