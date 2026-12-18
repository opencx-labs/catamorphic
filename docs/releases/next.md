## Breaking changes

### Work server and embedded applications need npm access

What changes: Only `@catamorphic/workflow`, `@catamorphic/app` and
`@catamorphic/parser` remain public. Applications using the other libraries,
including `@catamorphic/work-server`, need access to the `catamorphic` npm
organization. Desktop installs and ordinary Work projects need no change.

What to do: Before rebuilding, ask an organization owner for read access.
Configure a read-only npm token on build machines. For container builds,
mount the npm configuration as a build secret and keep it out of the image.
Verify a clean install using the same identity that builds the deployment.
