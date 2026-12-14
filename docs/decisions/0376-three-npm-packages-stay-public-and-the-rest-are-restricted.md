# 0376 — Three npm packages stay public, and the rest are restricted to the catamorphic organization

- **Status:** Accepted
- **Date:** 2026-12-06
- **Amends:** 0285 (npm publication), 0059 (stock server distribution)

## Context

Every `@catamorphic/*` library has been published to npm with public access.
Most of them are the framework and the Work server: code that people embed or
run themselves, which we now want to offer only to members of the
`catamorphic` npm organization. Three of them are different: every Work
project installs them with a plain `bun install`, on a person's computer or
in a sandbox, where no npm credential exists.

## Decision

**Public:** `@catamorphic/workflow`, `@catamorphic/app` and
`@catamorphic/parser`.

- `workflow` is what every project's workflows import; projects install it
  with no credentials.
- `app` is already inlined into every built app, so its code ships to anyone
  who opens one.
- `parser` is a development dependency of projects (`check`), also installed
  with no credentials.

**Restricted:** every other publishable `@catamorphic/*` package, with
`publishConfig.access: "restricted"`.

**Rules the release enforces** (`scripts/release-packages.ts`):

- Exactly that allowlist is public; every other publishable package is
  restricted.
- A public package depends only on public packages, so an anonymous install
  of a public package never needs a credential.
- Public packages ship compiled JavaScript and type declarations only: no
  `src/`, no source maps, and every export resolves into `dist/`.
- Publication passes each package's own access on the command line. A
  restricted package is never published with public access, and a
  restricted package that npm still serves anonymously stops the release
  (preflight) rather than being switched by it: npm documents that
  `--access` (and `publishConfig.access`, which npm applies like the flag)
  changes an existing package's access the same way
  `npm access set status` would.
- Registry reads use `NPM_READ_TOKEN`, a read-only token for the
  organization, when it is set; a restricted package that answers 401 or
  404 without one fails with a message naming it. Trusted publishing (OIDC)
  stays the publishing path.

**Running or embedding requires organization access.** Running your own Work
server or embedding the framework installs restricted packages, so it needs
an npm account in the `catamorphic` organization and a read-only token,
supplied at build time as a build secret (for example
`docker build --secret id=npmrc,src=$HOME/.npmrc`) and never baked into an
image or committed to a repository.

**The switch is an owner action.** Existing packages keep their current
access until an npm owner runs `npm access set status=private <package>` for
each restricted package, after internal consumers have tokens. Only then
does a release run with this change; until then the preflight refuses.

## Consequences

- Work projects keep installing anonymously; nothing changes for people who
  build workflows and apps.
- People who self-host or embed need organization membership and a token;
  the stock server's docs and setup skill say how to supply it.
- npm generates provenance only for public packages from a public
  repository, so restricted packages publish without provenance.
- Adding a public package is a change to this ADR and to the release
  allowlist, not a manifest edit alone.
