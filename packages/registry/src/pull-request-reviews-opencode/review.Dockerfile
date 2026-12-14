# The review Environment's image, with OpenCode run by Work as an ACP agent.
# The sandbox reaches only the gateway, so OpenCode's configuration is baked
# in here and the pull request's own settings are ignored. Its plugins are
# not: OpenCode loads them from the checkout whatever these settings say, so
# the change's code runs beside it and Work does not run it apart (ADR
# 0332). It starts no language server or formatter (some resolve from the
# change's own dependencies), keeps no Git snapshots of the checkout, and
# reads none of the change's Claude Code files or external skills.
# Node is 24.23.0 exactly, from Node's own image: Alpine's package follows
# Node's releases, and 24.24.0 (with 22.24.0 and 26.15.0) can drop an HTTPS
# request on a fresh TLS connection through a CONNECT proxy, the only way
# out of a restricted sandbox, as "socket hang up" while its handshake is
# under way (nodejs/node#68144). Move it forward once a release fixes that.
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS node
FROM docker:29.9.3-dind@sha256:08a98015fce594af7c382883bea080ea206de74402a95da9dc52b6428c8cd121
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN apk add --no-cache bash curl git jq libatomic libstdc++ postgresql-client python3 ripgrep \
  && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && npm install --global bun@1.4.4 pnpm@12.18.0 opencode-ai@1.19.5
RUN mkdir -p /etc/opencode && printf '%s\n' \
  '{' \
  '  "provider": {' \
  '    "work": {' \
  '      "npm": "@ai-sdk/openai-compatible",' \
  '      "name": "Work gateway",' \
  '      "options": { "baseURL": "{env:WORK_MODEL_BASE_URL}", "apiKey": "{env:WORK_MODEL_API_KEY}" },' \
  '      "models": { "deepseek/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash" } }' \
  '    }' \
  '  },' \
  '  "model": "work/deepseek/deepseek-v4.1-flash",' \
  '  "small_model": "work/deepseek/deepseek-v4.1-flash",' \
  '  "permission": { "edit": "allow", "bash": "allow", "webfetch": "deny" },' \
  '  "lsp": false,' \
  '  "formatter": false,' \
  '  "snapshot": false,' \
  '  "autoupdate": false,' \
  '  "share": "disabled"' \
  '}' > /etc/opencode/work.json
ENV OPENCODE_CONFIG=/etc/opencode/work.json \
  OPENCODE_DISABLE_PROJECT_CONFIG=1 \
  OPENCODE_DISABLE_LSP_DOWNLOAD=1 \
  OPENCODE_DISABLE_CLAUDE_CODE=1 \
  OPENCODE_DISABLE_EXTERNAL_SKILLS=1 \
  OPENCODE_DISABLE_AUTOUPDATE=1 \
  OPENCODE_DISABLE_MODELS_FETCH=1
WORKDIR /workspace
