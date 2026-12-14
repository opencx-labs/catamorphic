# Existing or custom host

Preserve the application's working architecture unless the user asks to
change it. Catamorphic is mounted as libraries in the host process.

The libraries a host installs (`@catamorphic/server-sdk`,
`@catamorphic/fastify-plugin` and the rest) are restricted to the
`catamorphic` npm organization; only workflow, app and parser are public
(ADR 0376). The host's CI and image builds need a read-only granular token for
the organization, supplied as a build secret and never committed or written
into an image.

## Map the visible host

| Host concern | Catamorphic boundary |
| --- | --- |
| Verified session | `identity` resolver on `catamorphicPlugin` |
| Organization or workspace id | `tenantId` |
| Stable host user id | `externalUserId` |
| Host entitlements | scoped identity (`scope` plus `projectPermissions`), or committed roles plus grants resolved by core |
| Postgres/PGlite | explicit `database` passed to `createCatamorphic` |
| Project files | explicit filesystem or remote storage backend |
| Execution | explicit sandbox/environment provider |
| UI session | host cookies or authorization transport on the API client |

Inspect the actual session verification function and membership lookup. The
identity resolver must use verified server-side values, never tenant or user
ids supplied by a browser request body or header.

Choose each dependency axis independently. A SaaS may use Postgres, object
storage, and cloud sandboxes. A trusted single-tenant internal app may use
PGlite, filesystem storage, and local processes. Do not infer the entire stack
from one axis.

For multiple instances, also read
[Managed machines and clusters](cluster-deployment.md). Keep the existing host
identity, but verify shared storage and execution coordination in addition to
the database connection. A stock deployment recipe is not a replacement for
the host's own lifecycle.

Read `INTEGRATION.md` for current construction and mounting examples,
`packages/server-sdk/README.md` for the SDK surface, and
`packages/fastify-plugin/README.md` for request identity. The desktop boot at
`apps/desktop/src/main/server/boot.ts` is the reference embedded host.

Verify signed-out rejection, cross-tenant isolation, revoked membership,
schema migration, storage persistence, and the selected execution provider.
Add UI only if it is in scope and use the host's existing session transport
and design system.
