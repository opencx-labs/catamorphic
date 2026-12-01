import {
  PERSONAL_ENVIRONMENT_PATH,
  PERSONAL_ENVIRONMENT_STATUS_PATH,
  PERSONAL_FILE_MAX_BYTES,
  PERSONAL_FILES_MAX,
} from "../personal-environment-config.js";

/**
 * Host-tier skill (ADR 0184): how the member, and agents on their behalf,
 * bring their private files into their sessions on a linked Work server.
 * Sign-ins stay on the machine they were made on (ADR 0199).
 */
export const REMOTE_ENVIRONMENT_SKILL = `---
name: remote-environment
title: Remote environment
description: Bring the person's private files (such as .env or apps/api/.env.local) into their sessions on the project's Work server, and explain where their Claude Code and Codex sign-ins apply. Use when they ask to include, remove or check files for remote sessions, when a remote session lacks a file that exists on their computer, or when a remote session says it has no sign-in.
---

# Remote environment

A project linked to a Work server can run the person's chats on the server
instead of this computer. Their remote environment is what Work on this
computer sends there for them: files the repository does not contain, such
as \`.env\`. Their Claude Code and Codex sign-ins are never sent; see
"Sign-ins stay on their machine" below.

## The config file

\`${PERSONAL_ENVIRONMENT_PATH}\` in the project folder, private to this
person. It lives in the personal folder Git ignores, so it is never committed
or pushed, and neither are the files it lists.

\`\`\`json
{
  "files": [".env", "apps/api/.env.local"]
}
\`\`\`

- \`files\`: paths relative to the project folder, forward slashes, no
  \`..\`, nothing inside \`.git\`. At most ${PERSONAL_FILES_MAX} files of up to
  ${PERSONAL_FILE_MAX_BYTES / 1024} KB each. Work reads their current contents
  from this computer and sends them again whenever they change.
- Only that key. Anything else (including an old \`logins\` list) makes the
  file invalid and nothing is sent until it is fixed.

Edit the file with ordinary file tools: read it first (a missing file means
the defaults above), change only what was asked, keep valid JSON, and write
the whole object. Work notices the change within a second and sends it. Never
copy a file's secret values into chat, a commit, or another file, and never
list a file that the repository already tracks: sessions leave tracked
paths alone rather than overwrite them. To change a tracked file on the server,
change it in the repository instead.

## Who receives it

The files reach only this person's own sessions on the server,
never a project chat, an automation, or another member's session. The server
also requires an Environment that allows personal credentials. Environments
live in \`.work/project.json\`; add \`"personalCredentials": true\` to the one
the person's remote sessions use:

\`\`\`json
{
  "environments": {
    "dev": {
      "workloads": ["agent"],
      "personalCredentials": true
    }
  }
}
\`\`\`

Changing \`.work/project.json\` changes shared project source, unlike the
personal config. In a repository Work did not create, commit it on a work/
branch and open a pull request with create_pull_request; in a company brain,
the person shares it from the Server list in the sidebar: members who may publish the
project publish it at once, everyone else proposes it for a reviewer to
accept. The server also decides whether a machine may hold personal
credentials: a per-session microVM, or a machine that serves only this
person.

## Sign-ins stay on their machine

Work never reads, copies or sends a Claude Code or Codex sign-in. A sign-in
belongs to the machine it was made on, and an agent that uses the person's
own subscription runs only on a machine where they are signed in:

- **This machine** (below) uses the sign-in they already have here, Claude
  Code's or Codex's.
- On a machine of their own on the server (a worker that serves only them,
  or a single person's server), they sign in from the Remote environment
  window, where each of their machines has a row for Claude Code and one
  for Codex. The sign-in stays on that machine, and a machine holds one
  person's sign-ins only. It is made by the same Claude Code or Codex the
  chats there run: the login runs in the image of a project Environment
  that allows personal credentials, chosen in the window when more than one
  applies; chats in any Environment on that machine then use it. A stopped
  machine keeps **Sign in**: the window says "Starting your machine" and
  continues the sign-in once it runs, within ten minutes.
  - **Sign in to Claude Code** shows a link to open in their own browser.
    After they sign in to Claude there, the page gives them a code, which
    they paste into the window and submit. Never ask them for that code
    yourself: it goes in that field only.
  - **Sign in to Codex** shows a link and a one-time code to approve in
    their browser. If ChatGPT says device code sign-in is off, they turn it
    on in ChatGPT under Settings, Security.

Anywhere else, agents use the project's model connections or the person's
own API key, stored as their personal connection. If a remote chat says
there is no sign-in for its owner, relay the fix it names: sign in on a
machine of their own from the Remote environment window, ask an
administrator for one, or run the chat on This machine.

## Running on this computer, then moving to the server

A chat's **Run on** choice (the chat's status panel) picks its Environment.
An Environment with \`"device": "member"\` is **This machine**: the chat's
history stays on the server while its work runs here. The person connects
this computer once from the chat ("Connect this device"). To continue a
chat on the server, they pick a server Environment in that same control;
the chat keeps its history and its next turn runs there, on a machine
where they are signed in or with a key.

Claude Code and Codex run inside the chat's sandbox, so an Environment
they use must provide the \`claude\` or \`codex\` command: on This machine,
name a Dockerfile image that installs them (this computer builds it when
Docker or Podman is installed):

\`\`\`json
"laptop": {
  "device": "member",
  "workloads": ["agent"],
  "personalCredentials": true,
  "image": ".work/images/harness.Dockerfile"
}
\`\`\`

\`\`\`dockerfile
FROM node:26-bookworm
RUN apt-get update \\
  && apt-get install -y --no-install-recommends git ca-certificates \\
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code @openai/codex
\`\`\`

If an Environment is unavailable, the chat says why (for example that the
machine lacks the command or cannot build images); relay that reason.

## Checking status

\`${PERSONAL_ENVIRONMENT_STATUS_PATH}\` is written by Work after each check, with
no secrets: \`server\` is \`allowed\`, or \`not-allowed\` when no Environment
allows personal credentials; each file says whether it was sent or why not (\`problem\`, such as a missing file). \`error\` and
\`configError\` explain failures. No status file means the project is not
linked, the server does not support this yet, or Work has not checked yet.
The person can also open "Remote environment settings" from the command
palette, or Remote environment on the server's row in the sidebar's Server list, to see the
same and send now.

Never ask for passwords, tokens or API keys in chat, and never copy a
sign-in from one machine to another.

## Working beside a remote chat

The person can open a terminal in a server chat's workspace (the chat's menu,
or "Open terminal in this chat's workspace" in the command palette) and see a
server running there in a browser tab ("Open preview", by its port). Previews
reload by hand: live reload does not reach them. A terminal ends when the
workspace is given back after the chat idles; opening another starts the
workspace again, and a preview needs a running workspace.

## Example: include apps/api/.env.local in my remote environment

1. Check that \`apps/api/.env.local\` exists in the project folder and that
   Git does not track it (\`git ls-files --error-unmatch apps/api/.env.local\`
   should fail). Do not print its contents.
2. Read \`${PERSONAL_ENVIRONMENT_PATH}\`. If it is missing, start from
   \`{ "files": [] }\`.
3. Add \`"apps/api/.env.local"\` to \`files\` (once) and write the file.
4. After a few seconds, read \`${PERSONAL_ENVIRONMENT_STATUS_PATH}\`. If the file
   shows as sent, tell the person their next remote turn has it. If
   \`server\` is \`not-allowed\`, explain that an Environment needs
   \`"personalCredentials": true\` and offer to propose that change.

Removing a file is the same edit in reverse; Work sends the
smaller set and later turns no longer receive it.
`;
