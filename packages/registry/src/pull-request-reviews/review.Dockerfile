# The review Environment's image. Review machines build it once and cache it
# by digest. docker:dind supplies dockerd and the docker CLI (with compose),
# so the reviewer can start a change's services inside its own sandbox.
# Node is 24.23.0 exactly, from Node's own image: Alpine's package follows
# Node's releases, and 24.24.0 (with 22.24.0 and 26.15.0) can drop an HTTPS
# request on a fresh TLS connection through a CONNECT proxy, the only way
# out of a restricted sandbox, as "socket hang up" while its handshake is
# under way (nodejs/node#68144). Move it forward once a release fixes that.
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS node
FROM docker:29.9.3-dind@sha256:08a98015fce594af7c382883bea080ea206de74402a95da9dc52b6428c8cd121
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN apk add --no-cache bash curl git jq libatomic libstdc++ postgresql-client python3 \
  && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && npm install --global bun@1.4.4 pnpm@12.18.0
WORKDIR /workspace
