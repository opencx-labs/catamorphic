import { SESSION_PULL_REQUESTS_CONTRACT } from "@catamorphic/agent-protocol";
import { APP_PACKAGE_VERSION, APP_THEME_COLOR_TOKENS } from "@catamorphic/app";
import { PARSER_PACKAGE_VERSION } from "@catamorphic/parser";
import { WORKFLOW_PACKAGE_VERSION } from "@catamorphic/workflow";
import {
  PROJECT_APPS_DIR,
  PROJECT_CHECK_SCRIPT_PATH,
  PROJECT_CONTRACTS_DIR,
  PROJECT_GITIGNORE_PATH,
  PROJECT_PACKAGE_PATH,
  PROJECT_SKILLS_DIR,
  PROJECT_WORKFLOWS_DIR,
  PROJECT_WORKFLOWS_PACKAGE_PATH,
} from "@catamorphic/workflow/project-layout";
import { BATCH_WORKFLOWS_SKILL } from "./batch-workflows-skill.js";
import { DURABLE_WORKFLOWS_SKILL } from "./durable-workflows-skill.js";
import { PERSONAL_ENVIRONMENT_SKILL } from "./personal-environment-skill.js";
import { PROJECT_WORKSPACE_IGNORE } from "./services/project-workspace.js";
import { SESSION_ARTIFACTS_SKILL } from "./session-artifacts-skill.js";
import { SESSION_WORKFLOWS_SKILL } from "./session-workflows-skill.js";
import { WORKFLOW_LIFECYCLE_SKILL } from "./workflow-lifecycle-skill.js";
import { WRITING_WORKFLOWS_SKILL } from "./writing-workflows-skill.js";

const SHARED_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true,
    "noEmit": true
  },
  "include": ["src"]
}`;

const pkg = ({
  name,
  dependencies,
}: {
  name: string;
  dependencies?: Record<string, string>;
}) =>
  JSON.stringify(
    {
      name,
      version: "1.0.0",
      private: true,
      type: "module",
      ...(dependencies ? { dependencies } : {}),
    },
    null,
    2,
  );

const CONTRACTS_INDEX = `/**
 * Shared types between workflows and apps. This package must never contain
 * runtime code: apps bundle what they import, and a types-only package has no
 * JavaScript to pull into the browser.
 */
export {};
`;

const rootWorkspacePkg = (name: string) =>
  JSON.stringify(
    {
      name,
      version: "1.0.0",
      private: true,
      workspaces: ["contracts", "workflows", "apps/*"],
      scripts: { check: "bun scripts/check.ts" },
      // Dev-only: the parser runs the seeded check script, and the workflow
      // package gives `triggers/` its types (Bun installs workspaces
      // isolated, so only the root's own dependencies resolve there). Both
      // are stripped from sandbox installs; executions receive the host's
      // copy of the workflow package through the workflows workspace.
      devDependencies: {
        "@catamorphic/parser": PARSER_PACKAGE_VERSION,
        "@catamorphic/workflow": WORKFLOW_PACKAGE_VERSION,
      },
    },
    null,
    2,
  );

const contractsPkg = JSON.stringify(
  {
    name: "@project/contracts",
    version: "1.0.0",
    private: true,
    type: "module",
    types: "./src/index.ts",
    exports: { ".": { types: "./src/index.ts" } },
  },
  null,
  2,
);

const workflowsPkg = (dependencies?: Record<string, string>) =>
  pkg({
    name: "@project/workflows",
    dependencies: {
      "@project/contracts": "workspace:*",
      "@catamorphic/workflow": WORKFLOW_PACKAGE_VERSION,
      ...dependencies,
    },
  });

/**
 * The canonical workspace scaffold. A project is a bun workspace so one repo
 * holds backend workflows and frontend apps, with `contracts` as the only
 * package both sides depend on. Projects don't get it at creation (ADR 0043 —
 * the workspace appears on demand, installed by agents via the
 * `work-projects` seed skill, whose support files are generated from
 * these same constants).
 */
export const workspaceFiles = ({
  name,
  dependencies,
}: {
  name: string;
  dependencies?: Record<string, string>;
}): Record<string, string> => ({
  [PROJECT_PACKAGE_PATH]: rootWorkspacePkg(name),
  [PROJECT_GITIGNORE_PATH]: PROJECT_WORKSPACE_IGNORE,
  [PROJECT_CHECK_SCRIPT_PATH]: PROJECT_CHECK_SCRIPT,
  [`${PROJECT_CONTRACTS_DIR}/package.json`]: contractsPkg,
  [`${PROJECT_CONTRACTS_DIR}/tsconfig.json`]: SHARED_TSCONFIG,
  [`${PROJECT_CONTRACTS_DIR}/src/index.ts`]: CONTRACTS_INDEX,
  [PROJECT_WORKFLOWS_PACKAGE_PATH]: workflowsPkg(dependencies),
  [`${PROJECT_WORKFLOWS_DIR}/tsconfig.json`]: SHARED_TSCONFIG,
});

const appPkg = (name: string) =>
  JSON.stringify(
    {
      name,
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { build: "vite build", dev: "vite" },
      dependencies: {
        "@catamorphic/app": APP_PACKAGE_VERSION,
        react: "^19.3.1",
        "react-dom": "^19.3.1",
      },
      devDependencies: {
        "@project/contracts": "workspace:*",
        "@types/react": "^19.3.0",
        "@types/react-dom": "^19.3.0",
        "@vitejs/plugin-react": "^6.3.0",
        typescript: "^7.0.2",
        vite: "^8.3.8",
      },
    },
    null,
    2,
  );

const APP_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "esModuleInterop": true,
    "noEmit": true
  },
  "include": ["src"]
}`;

const APP_VITE_CONFIG = `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// One self-executing JS file + one CSS file: the { code, css } pair the host
// mounts in a sandboxed iframe. Lib mode with an iife output guarantees a
// single chunk; everything imported (react included) is bundled in.
export default defineConfig({
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  // Force a single React instance: a CJS dependency consuming React can be
  // double-instantiated across the CJS/ESM boundary, leaving hooks with a
  // null dispatcher.
  resolve: { dedupe: ["react", "react-dom"] },
  build: {
    lib: {
      entry: "src/main.tsx",
      formats: ["iife"],
      name: "app",
      fileName: () => "app.js",
      cssFileName: "app",
    },
    outDir: "dist",
  },
});
`;

const APP_MAIN_TSX = `import { createRoot } from "react-dom/client";
import { App } from "./app.js";

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
`;

/**
 * Scaffold for one app under `.work/apps/<name>/`. Vite builds in IIFE lib mode to
 * exactly one `dist/app.js` + one `dist/app.css`; everything imported (react
 * included) is bundled in, which is what lets the host render the bundle in a
 * credential-less sandboxed iframe.
 */
export const appScaffold = ({
  name,
}: {
  name: string;
}): Record<string, string> => ({
  [`${PROJECT_APPS_DIR}/${name}/package.json`]: appPkg(name),
  [`${PROJECT_APPS_DIR}/${name}/tsconfig.json`]: APP_TSCONFIG,
  [`${PROJECT_APPS_DIR}/${name}/vite.config.ts`]: APP_VITE_CONFIG,
  [`${PROJECT_APPS_DIR}/${name}/src/main.tsx`]: APP_MAIN_TSX,
});

export { APP_PACKAGE_VERSION };

/**
 * The seeded check script. Thin by design: everything it calls ships in
 * `@catamorphic/parser`, so projects can rewrite the script without losing
 * validation, and the script works anywhere bun runs — a laptop, CI — with
 * no Catamorphic host.
 */
export const PROJECT_CHECK_SCRIPT = `/**
 * Project check: parses this workspace, validates workflows and trigger
 * bindings, and verifies the generated app-api types are fresh.
 *
 * Seeded by Work, owned by this project: edit it freely. The heavy lifting
 * lives in the \`@catamorphic/parser\` devDependency; this script is just the
 * how-to-run-it. The \`@catamorphic/*\` packages are not yet on a public
 * registry, so \`bun install --cwd .work\` works only where one serving them
 * is configured. Where the host offers a check (the project MCP
 * \`program_check\` tool), use that instead.
 *
 * Usage:
 *   bun run --cwd .work check                # validate (exit 1 on errors), CI-friendly
 *   bun run --cwd .work check -- --write     # also (re)write generated app-api types
 *   bun run --cwd .work check -- --host URL  # validate trigger bindings against a
 *                                # running Work server or desktop (GET /api/trigger-kinds)
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkProject, type CheckTriggerKind } from "@catamorphic/parser";

const IGNORED_DIRECTORIES = new Set([".git", "node_modules", "dist", "app-data"]);

async function collectFiles(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await walk(full);
        continue;
      }
      const relative = ".work/" + path.relative(root, full).split(path.sep).join("/");
      files[relative] = await readFile(full, "utf8").catch(() => "");
    }
  }
  await walk(root);
  return files;
}

const write = process.argv.includes("--write");
const hostFlagIndex = process.argv.indexOf("--host");
const host = hostFlagIndex >= 0 ? process.argv[hostFlagIndex + 1] : undefined;

let triggerKinds: CheckTriggerKind[] | undefined;
if (host) {
  const response = await fetch(new URL("/api/trigger-kinds", host));
  if (!response.ok) {
    console.error(\`Could not fetch trigger kinds from \${host}: \${response.status}\`);
    process.exit(1);
  }
  triggerKinds = (await response.json()) as CheckTriggerKind[];
}

const files = await collectFiles(process.cwd());
const result = checkProject(files, { triggerKinds });

const written = new Set<string>();
if (write) {
  for (const [relative, content] of Object.entries(result.generated)) {
    if (files[relative] !== content) {
      const target = path.resolve(process.cwd(), "..", relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      written.add(relative);
      console.log(\`wrote \${relative}\`);
    }
  }
}

let failed = false;
for (const finding of result.findings) {
  if (finding.file && written.has(finding.file)) continue; // fixed by --write
  if (finding.level === "error") failed = true;
  const prefix = finding.level === "error" ? "error" : "warn ";
  console.log(\`\${prefix} \${finding.file ? \`\${finding.file}: \` : ""}\${finding.message}\`);
}
console.log(failed ? "check failed" : "check passed");
process.exit(failed ? 1 : 0);
`;

/** `.work/skills/<name>/SKILL.md` */
const skillPath = (name: string) => `${PROJECT_SKILLS_DIR}/${name}/SKILL.md`;

export const BATCH_WORKFLOW_SKILL_PATH = skillPath("batch-workflows");
export const DURABLE_WORKFLOW_SKILL_PATH = skillPath("durable-workflows");

const SCAFFOLD_SKILL_DIR = `${PROJECT_SKILLS_DIR}/work-projects`;
const APPS_SKILL_DIR = `${PROJECT_SKILLS_DIR}/building-apps`;

/**
 * The workspace scaffold shipped as support files of the
 * `work-projects` seed skill, so an agent can install the workspace
 * into a project that has none by copying files instead of reconstructing
 * them from memory. Generated from the same constants as `workspaceFiles` —
 * the two cannot drift.
 */
const scaffoldSupportFiles = (): Record<string, string> => ({
  [`${SCAFFOLD_SKILL_DIR}/files/package.json`]: rootWorkspacePkg("my-project"),
  [`${SCAFFOLD_SKILL_DIR}/files/check.ts`]: PROJECT_CHECK_SCRIPT,
  [`${SCAFFOLD_SKILL_DIR}/files/contracts.package.json`]: contractsPkg,
  [`${SCAFFOLD_SKILL_DIR}/files/tsconfig.json`]: SHARED_TSCONFIG,
  [`${SCAFFOLD_SKILL_DIR}/files/contracts.index.ts`]: CONTRACTS_INDEX,
  [`${SCAFFOLD_SKILL_DIR}/files/workflows.package.json`]: workflowsPkg(),
});

/**
 * The per-app scaffold shipped as support files of the `building-apps` seed
 * skill, so an agent creates `.work/apps/<name>/` by copying files instead of
 * reconstructing the vite/tsconfig contract from memory. Generated from the
 * same constants as `appScaffold` — the two cannot drift.
 */
const appSupportFiles = (): Record<string, string> => ({
  [`${APPS_SKILL_DIR}/files/package.json`]: appPkg("my-app"),
  [`${APPS_SKILL_DIR}/files/tsconfig.json`]: APP_TSCONFIG,
  [`${APPS_SKILL_DIR}/files/vite.config.ts`]: APP_VITE_CONFIG,
  [`${APPS_SKILL_DIR}/files/main.tsx`]: APP_MAIN_TSX,
});

/**
 * Per-project agent skills seeded into every project. Skills live in the
 * project repo under `.work/skills/<name>/SKILL.md` (Agent Skills spec) so
 * they are versioned with the code, scoped per project, and read by coding
 * agents from the dev sandbox checkout. The workflow skills are reference
 * material — consulted only when workflow work happens; seeding them does
 * not make a project a workflow codebase (ADR 0043).
 *
 * These are the framework DEFAULTS: an embedder replaces, extends, or removes
 * them through `CatamorphicCoreConfig.projectSeeds` (ADR 0049).
 *
 * There are no project templates: these skills (and their copyable support
 * files) are how agents build anything from a blank project (ADR 0051).
 *
 * The split matters: `building-apps` is MECHANICS (framework contracts every
 * embedder needs); `designing-apps` is DOCTRINE (how apps should look and
 * feel in the workspace) — the seed an embedder most legitimately swaps for
 * its own.
 */
export const SEED_SKILLS: Record<string, string> = {
  [`${SCAFFOLD_SKILL_DIR}/SKILL.md`]: `---
name: work-projects
description: What a Work project can hold, including documents, code, automations, apps, committed agents and roles, and the project store, and how to add the automations/apps workspace to a project that has none. Use when the user asks for their first workflow, automation, or app, asks what this project is, asks about who may see or do what (roles, members, the store, sharing), or wants to configure the project's shared sidebar or starting actions.
---

# Work projects

A Work project is a folder that can hold any kind of work — documents, notes, data, plans, code, automations (workflows), and user-facing apps, in any mix. Never assume the project is about code or automations: read what is actually there first.

All project capabilities live under \`.work/\`: its own Bun workspace, apps, workflows, trigger kinds (\`triggers/\`), contracts, scripts, agents, roles, skills, and shared settings. Leave existing project files and manifests unchanged. Opening a project or having an ordinary conversation does not create this workspace.

## Persistent project data

Use \`.work/app-data/<app-or-workflow>/\` for project-owned mutable data. Create \`.work/.gitignore\` on first use with \`/app-data/\`, \`node_modules/\`, and \`dist/\`; preserve existing ignore choices. Users may deliberately track ordinary data by changing these rules. Work does not manage database exports or replication. Desktop-wide credentials, chats, profiles and caches stay in host-managed storage.

Workflow execution uses an immutable source snapshot of \`.work/\` (without \`.work/app-data/\`): project files outside \`.work/\` are not in it, so read them through \`context.documents\`. For persistent local data, use \`process.env.WORK_APP_DATA_DIR\` and a subdirectory for your capability. The local host supplies this location when supported; fail clearly if it is absent rather than silently saving durable data into a temporary deployment. Cloud execution does not automatically sync local app data. Frontend apps call workflows for database/filesystem access.

## App settings versus project content

Preferences such as theme, fonts, keyboard shortcuts, tabs and notifications are
host configuration, not workflow code. Consult the host's offered configuration
skill and tools before editing them. In the Work desktop, use the host skill
\`configuring-catamorphic-desktop\` and its \`desktop_settings\` tool for exact
file paths, schemas and scopes. Edit those files directly when accessible. Other embedders may expose a different contract.
Never assume a sandbox's filesystem is the host's configuration directory.

## Adding automations or apps to a project that has none

Workflows and apps live in a bun workspace: an independent \`.work/package.json\` with \`"workspaces": ["contracts", "workflows", "apps/*"]\`. If \`.work/workflows/package.json\` does not exist yet, install the workspace BEFORE writing the first workflow, by copying this skill's support files (in \`files/\` next to this document) into place:

| Copy | To |
|---|---|
| \`files/package.json\` | \`.work/package.json\` |
| \`files/check.ts\` | \`.work/scripts/check.ts\` |
| \`files/contracts.package.json\` | \`.work/contracts/package.json\` |
| \`files/tsconfig.json\` | \`.work/contracts/tsconfig.json\` AND \`.work/workflows/tsconfig.json\` |
| \`files/contracts.index.ts\` | \`.work/contracts/src/index.ts\` |
| \`files/workflows.package.json\` | \`.work/workflows/package.json\` |

Then:

1. Set \`.work/package.json\` "name" to the project's name. Leave the imported project's root manifest, dependencies, and instruction files unchanged. Create \`.work/.gitignore\` with \`/app-data/\`, \`node_modules/\`, and \`dist/\` entries if it does not exist; preserve the user's existing ignore choices.
2. Check the workspace with the host's check when it offers one (the project MCP \`program_check\` tool). Otherwise run \`bun install --cwd .work\` and \`bun run --cwd .work check\`; they need \`@catamorphic/workflow\` and \`@catamorphic/parser\`, which publish with Work; keep their versions aligned with the host.
3. Read \`writing-workflows\` before writing workflow code and \`building-apps\` before creating an app under \`.work/apps/<name>/\`. Use the host's skill listing and reader: imported projects may receive these skills from the host without copies in \`.work/skills/\`.

Do NOT install the workspace preemptively — only when automations or apps are actually wanted.

## Build from primitives

A missing native integration is not itself a blocker. Workflows are ordinary
TypeScript programs with npm dependencies, IO and durable boundaries. Glue code
in workflows and Work server hooks is expected. Compose SDK calls, webhooks,
schedules, agents and application-owned Postgres state to build the required
behavior; consult \`workflow-lifecycle\` and \`durable-workflows\` before
choosing deployment or recovery. Privileged calls and credentials belong in the
host's authorized hooks or connection providers. Do not require a shipped AWS,
database or other service adapter when these primitives already express the task.

## Ready-made packs

When someone asks for a common automation, such as reviewing every pull request or answering in Slack threads, start from a pack instead of from scratch. The \`registry.read\` capability lists the host's packs (project recipes such as \`pull-request-reviews\` and \`slack-threads\`, and UI components) and fetches one by name with its files and docs. Copy the files to their targets, merging into files the project already has, follow the docs, and adapt the result: the copy is the project's. A recipe pack also installs a project skill that explains it to whoever works here next.

## Saving, recording, and sharing files

Call \`documents_storage\` when unsure where an MCP connection saves files.
A desktop-local connection saves to the project folder on that device. A remote
MCP connection saves on that server. Use the desktop-local connection or local
file tools for private drafts. Saving does not mean uploading or committing.

To share selected documents, use the host's sharing tools or UI and check the
destination and audience. A desktop-local draft is not automatically available
on a remote server. Follow the host's conflict and upload contract.
For documents intended as shared project source, save a reviewed copy outside
\`.work/app-data/\` and explicitly commit it. Owners may instead choose
to track local data by editing ignore rules; that does not change document API
permissions or upload it through store synchronization. Explain the destination
before pushing or sharing.

## The program, the store, and who may reach what

A project has one path namespace with two backings:

- Everything in git is the **program**: docs, code, workflows, apps, and the
  committed \`.work/agents/\` and \`.work/roles/\` files below. It changes by commit (and,
  for members without commit rights, by proposal — see below).
- \`store/\` is the **project store**: data made by *using* the brain —
  per-customer notes, contracts, generated decks, uploads. It is versioned
  per write on the server and stamped with who wrote it. Logical document
  addresses use \`store/\`; local backing files live under
  \`.work/app-data/store/\` and are ignored by default. Never create
  a repository-root \`store/\` directory for these documents. Put audience-specific or fast-changing
  content there, never next to the handbook. Read and write it through the
  documents surface (\`documents_*\` MCP tools, \`context.documents\` in a
  workflow, or the folder itself in the desktop) — not by committing. A
  workflow declares each store path it reads or writes in \`documents\`
  (see \`writing-workflows\`) and reaches no other.

Access is enforced by the host from **roles you commit** as
\`.work/roles/<slug>.json\`, next to \`.work/agents/<slug>.json\`:

\`\`\`jsonc
// .work/roles/csm.json
{
  "version": 1,
  "name": "CSM",
  "description": "Customer success managers. Not technical: they want plain answers about their customers' accounts, renewals and health, and ready-to-send drafts. Never show them code.",
  "agents": ["csm-assistant"],                 // or { "name": "…", "toolPolicies": { "slack": { "default": "ask" } } }
  "workflows": ["crm.lookup", "docs.search"],
  "environments": ["default"],
  "connections": [{ "environment": "default", "alias": "gmail" }],
  "apps": ["customer-tracker"],
  "documents": [
    "docs/**",                                                       // read the handbook
    { "path": "store/customers/{customer}/**", "access": "write" }   // their customers only
  ]
}
// .work/roles/admin.json
{ "version": 1, "name": "Admin", "description": "Runs the brain: builds workflows, apps and agents. Comfortable with technical detail.", "agents": ["*"], "workflows": ["*"], "apps": ["*"], "environments": ["*"], "permissions": ["*"], "documents": [{ "path": "store/**", "access": "write" }] }
// .work/roles/engineer.json
{ "version": 1, "name": "Engineer", "description": "Builds workflows and apps; ships them after review. Technical.", "agents": ["*"], "workflows": ["*"], "apps": ["*"], "environments": ["default"], "permissions": ["program:write", "runs:read", "secrets:read"] }
// .work/roles/brain-maintainer.json
{ "version": 1, "name": "Brain Maintainer", "description": "Keeps the handbook and shared documents current. Edits text, not code.", "permissions": ["brain:maintain"], "agents": ["brain-maintainer"] }
\`\`\`

Rules of thumb when authoring roles:

- Always write a \`description\`: who holds the role, what they do, and how
  technical they are. Agents read the member's role descriptions every turn to
  decide what to say and how, so "Sales reps; not technical; want short
  answers with next steps" beats "Sales".
- \`{param}\` placeholders are filled from each member's grants (the host
  says "alice: customer = acme, globex"); an entry whose placeholder is not
  granted yields nothing — never a wildcard.
- \`"*"\` in \`agents\`, \`workflows\`, \`apps\` or \`environments\` reaches
  every one of them. Nothing grants the store but \`documents\`: even an
  admin sees only the documents their role lists. Leave \`store/**\` off an
  admin role that must not read every customer's data.
- Name agents by their file slug (\`.work/agents/csm-assistant.json\`), workflows by
  their exported name, apps by \`.work/apps/<name>\`. A role may narrow an agent's
  tools with \`toolPolicies\` (allow / ask / deny per tool, per connector
  server key, or \`catamorphic\` for the project's own workflow tools).
- \`permissions\` says what a member may do beyond using those artifacts,
  as \`thing:action\`. Work enforces these things, each with \`read\`
  and \`write\`: \`program\` (the project's source; it also has \`publish\`,
  making changes live), \`secrets\`, \`automations\`, \`webhooks\`, \`runs\`
  and \`sessions\` (everyone's, not just the member's own), \`memberships\`,
  \`roles\` and \`publications\`. \`write\` and \`publish\` include \`read\`;
  \`program:*\` grants every action on a thing and \`*\` everything. Changing
  a role file needs \`roles:write\`, however it is edited. Hosts may enforce
  their own names, such as \`brain:maintain\`; a custom permission grants no
  framework authority unless the host implements it. The desktop may use
  permissions in project-authored \`when\` rules.
- A member sees a workflow only when a role grants its exported name. An
  unattended workflow also needs role grants for its chosen Environment and
  every declared connection alias. Grant the project agent too when the
  workflow delivers work to a chat with that agent.
- Keep roles few and readable; membership (who has which role and grants)
  is the host's, not a file here.

## Choose where agents run

The project manifest declares logical Environments by what the work needs:
\`workloads\`, \`requirements\`, and an optional \`pool\` of machine labels
that must all match (\`{ "pool": { "class": "gpu" } }\`). Every project has a
\`default\` Environment that selects nothing, so it runs wherever the host
places work. Roles grant Environments by name, and an agent's
\`environment.allowed\` / \`environment.preferred\` policy narrows and
recommends the choices. The host decides which machines exist, how they are
labeled, and whose work each takes: a person's agents land on their own
machine first, then a team's, then a shared one. \`strict: true\` never falls
back to a broader machine. Do not invent machine names or treat adding a JSON
entry as provisioning a machine.

An Environment also says what its sandbox gets, and only machines that
provide it take the work:
- \`image\`: an OCI reference (\`"node:22"\`) or a Dockerfile in the project
  (\`".work/images/review.Dockerfile"\`, reviewed like any code; the file is
  its own build context). An image that needs Docker starts \`FROM docker:dind\`.
- \`requirements.containers: true\`: the agent gets its own \`docker\` and
  \`docker compose\`; everything it starts is removed with its sandbox.
- \`network\`: \`{ "egress": "open" }\` (default), \`{ "egress": "gateway" }\`
  (only this server), or \`{ "egress": "allowlist", "allow": ["github.com",
  "*.npmjs.org"] }\`. A restricted image must already contain git and bash.
- \`approvals.waitMinutes\`: how long an unattended chat waits for a person
  to approve before the action is refused (30 by default).
- \`secrets\`: names of project secrets its workspaces get as environment
  variables (\`["CLICKHOUSE_API_KEY"]\`). Declare each under the manifest's
  top-level \`"secrets"\` (\`{ "CLICKHOUSE_API_KEY": { "description": "Your
  ClickHouse key" } }\`) or with \`defineSecrets\`. A secret holds a shared
  value and may hold one value per member, set under Secrets in Work or by a
  workflow through \`host["catamorphic.secrets"]\`; values never belong in
  project files. A member's own chat gets their value, else the shared one,
  only on a machine that isolates them; read the personal-environment skill
  before relying on one. A value that grants access to a company system
  belongs in a connection instead.
- \`checkout\`: \`{ "command": "...", "timeoutMinutes": 15 }\`, how a new
  workspace on a Work server gets the commit it stands on, for a repository
  too large to take whole. Work makes the project folder a Git repository
  whose remote \`work\` serves that commit, and runs the command there
  with \`WORK_BASE\` naming it; when it ends, HEAD must be that commit.
  One cone of a monorepo, without the other files' contents: \`git
  sparse-checkout set --cone apps/web .work && git fetch --depth=1
  --filter=blob:none work "$WORK_BASE" && git checkout --detach
  FETCH_HEAD\`. The remote serves nothing once the command has ended, so
  the command fetches everything the work reads. Without \`checkout\`,
  Work fetches every file of the commit and no history.
- \`setup\`: \`{ "command": "pnpm install --frozen-lockfile",
  "timeoutMinutes": 30 }\`, a shell command run in the project folder of
  every new workspace before its first turn, again when it changes, and
  again when the workspace's base moves, within \`timeoutMinutes\` (30 by
  default). The image holds the toolchain; setup installs the project's
  dependencies. Its output is in \`.work-session/setup.log\` beside the
  project; a failure is told to the agent and runs again next turn. The
  command reads what it runs on and why: \`WORK_BASE\` is the commit the
  workspace stands on, \`WORK_PREVIOUS_BASE\` the commit this sandbox's last
  setup ran on (unset when it has not set up yet), and
  \`WORK_SETUP_REASON\` is \`created\` (a new workspace), \`rebuilt\` (made
  again), \`base-moved\` or \`changed\` (the setup changed), the reason
  the setup event carries. An install can skip what did not change:
  \`[ -n "\${WORK_PREVIOUS_BASE:-}" ] && git diff --quiet
  "$WORK_PREVIOUS_BASE" "$WORK_BASE" -- pnpm-lock.yaml || pnpm install
  --frozen-lockfile\`. A member may add their own \`setup\` in their
  \`.work/personal/environment.json\`, run after this one in their own
  chats with the same variables.
  A project workflow takes part by binding
  \`trigger("session.workspace-setup", {})\` in its own source and being
  turned on for the project: the turn waits for its runs, within
  \`timeoutMinutes\`. \`setup\` names no workflow (\`setup.workflow\` was
  removed, and a manifest that still has it is invalid) and may have no
  command. Where such a workflow listens, a moved base no longer reruns the
  command by itself in a sandbox that already set up: the sandbox is kept,
  and the workflow asks for the setup's network (\`exec\` with \`in:
  "setup"\`) to get a new sandbox and the command. Where none listens,
  nothing changed. Read "Setting a workspace up" in the session-workflows
  skill before writing one.
  With a \`gateway\` or \`allowlist\` network, \`"network": { "allow":
  ["registry.npmjs.org"] }\` lets the setup reach those hosts alone while it
  runs, in a workspace at a ref of the project's remote: a new sandbox
  holding the base commit, with only the secrets \`"secrets"\` names, narrow
  again before the session's work arrives. A secret named there and not in
  the Environment's own \`secrets\` reaches setup alone, never the agent;
  a file the setup writes with it stays unless the setup removes it. Such
  an Environment declares no volumes; it declares read-only \`caches\`
  instead.
- \`volumes\`: directories kept on the machine for each owner and project,
  so later workspaces start warm: \`{ "pnpm": "~/.local/share/pnpm/store",
  "docker": { "path": "/var/lib/docker", "exclusive": true, "sizeMb":
  20480 } }\`. A path is absolute or starts with \`~/\`. An \`exclusive\`
  volume (a Docker data root, a database) is mounted into one sandbox at a
  time; a workspace that finds it held gets an empty one and is told. Only
  machines that keep volumes take such work.
- \`caches\`: directories every sandbox of the Environment mounts read only,
  setup's included, that only a trusted fill writes (ADR 0334): \`{ "pnpm":
  { "path": "~/.cache/work/pnpm-store", "fill": { "command": "pnpm fetch
  --store-dir ~/.cache/work/pnpm-store" } } }\`. Each machine keeps its own
  copy, made while the machine is prepared for the first chat or run that
  needs it: restored where the host shares caches through a store, else
  filled by that command at the revision of \`main\` that went live, in a
  sandbox of its own whose network widens to the setup's for the command
  alone. The chat's own code never writes it. A copy is made again when the
  cache's declaration changed or it is a day old; one a few merges behind
  is used as it is. A copy that cannot be made is skipped, and the chat
  installs from the network and is told. A workflow declaring
  \`caches:write\` readies a machine before a chat needs it with
  \`host["catamorphic.environments"].prepareMachine({ environment, machine
  })\`: its image, then each cache. Install from it offline and fall back
  to the network: \`pnpm install --frozen-lockfile --offline --store-dir
  ~/.cache/work/pnpm-store || pnpm install --frozen-lockfile\`.
- \`commands\`: \`{ "separate": true, "connections": ["github"] }\` runs the
  agent's commands (its shell, setup, \`exec\`, terminals, background
  processes, the change's tests and services) in a container of their own
  beside the agent's, sharing only the checkout. The agent's grants, model,
  Work tools and state stay out of their reach; \`connections\` names the
  bindings commands may use through the gateway (none by default, never a
  model): list only a read binding. The agent's own container takes
  \`agentResources\` (1 CPU and 2 GiB by default) on top of the Environment's
  limits, which the commands' container gets. Use it wherever the agent runs code it
  does not trust, such as a pull request's. Claude Code then loads no
  settings files, an ACP agent needs \`"acp": { "shell": true,
  "projectConfig": false }\` with the \`env\` that makes it so, and OpenCode
  and Codex cannot run there. Only container machines take such work.

An agent definition's \`sandboxing\` says what may leave its sandbox, and the
host enforces it: \`contained\` agents may do anything inside their sandbox,
but nothing they change is saved, proposed or published and connections
answer reads only; \`propose\` agents (the default) may propose but not
deploy or publish; \`publish\` agents may do what roles allow. Separately,
\`harnessPermissions\` sets the harness's own permission mode in its native
values: \`{ "permissionMode": "auto" }\` for \`claude-code\` (\`default\`,
\`acceptEdits\`, \`plan\`, \`auto\`, \`dontAsk\`, \`bypassPermissions\`), or
\`{ "sandbox": "workspace-write", "approvals": "on-request" }\` for \`codex\`.
The two are independent: \`bypassPermissions\` inside a \`contained\`
sandbox is fast inside and changes nothing outside.

A change to an agent's definition takes effect the next time a turn of it
starts or restarts: a turn already running keeps the definition it started
with to its end, a lowered \`sandboxing\`, a denied tool and the agent's
removal included, and it never gains anything from an edit. To stop a
running turn now, interrupt it, or remove the access it uses (a role, a
membership, a connection), which is read at every call.

\`delegation\` says which subagents an agent may start (ADR 0271). Without it
an agent starts copies of itself on any model and effort. \`agents\` lists
grants: \`agent\` is \`self\`, an agent id, \`project:<slug>\`, or \`*\` (any
agent the host lists or the project commits, no wider in sandboxing);
\`model\` is \`any\`, \`fixed\`, or a list; \`effort\` is \`any\`, \`fixed\`,
\`at-most-parent\`, or a list; \`delegate\` says whether the child may start
its own. For example
\`{ "maxConcurrentChildren": 4, "agents": [{ "agent": "self", "effort":
"at-most-parent" }, { "agent": "project:reviewer", "model": ["sonnet"],
"delegate": false }] }\`. A grant naming an agent decides before \`*\`.
\`routes\` is no longer read: a definition that has it is refused. A child
works in its parent's workspace unless the spawn asks for \`"own"\` (ADR
0322), so give children that write in parallel their own; \`maxConcurrentChildren\`
(default 10) bounds how many run at once, on the desktop and on a server.

\`results\` names what an agent hands back as typed values (ADR 0323):
\`{ "review": { "type": "object", "required": ["verdict"], "properties": {
"verdict": { "enum": ["COMMENT", "REQUEST_CHANGES"] } } } }\`, each a JSON
Schema (2020-12) by a lowercase name, at most 16 and 64 KiB in all. The agent
gets \`submit_result { name, value }\`: only a value its schema accepts is
recorded, a rejected one comes back with each failing field to fix in the
same turn, and a turn makes at most 100 submissions, rejected ones included.
A \`pattern\` keeps ECMAScript's meaning but runs on a linear-time engine
(RE2): it is refused when the agent loads if JavaScript refuses it, if it
uses a backreference or lookaround, \`\\S\` inside a class, or compiles to more
than 2,000 instructions (two \`[a-z]{999}\` in a row do). JavaScript's \`\\s\`, \`\\S\` and
\`.\` hold; Unicode properties are RE2's (scripts and general categories, not
\`\\p{Emoji}\`). Text over 4,096 code points where a pattern applies is
refused. Without lookaround, "must not contain" is a \`not\` with a
\`pattern\`; give it a \`description\`, which the agent gets as the field's
error, saying what to leave out. Workflows read them with \`results\` or trigger on
\`session.result-recorded\` (session-workflows), and a parent reads its
subagents' in their messages and in list and wait outputs. Prefer a result to
asking an agent to end its reply with a block of JSON.

\`stall\` is how long a running turn may make no progress before Work records a
stall (ADR 0333): \`{ "minutes": 20 }\`, whole minutes from 1 to 1440; absent,
none is recorded. Work only emits \`session.turn-stalled\`; a workflow decides
whether to collect diagnostics and \`restart\` the turn (session-workflows).

A remote project keeps one authority for membership, connections, and history.
\`device: "member"\` offers an authenticated member's own computer when the
host supports client execution. It never requires the member to receive
database credentials. Managed machines are enrolled by the host operator.
Moving a session is explicit and resumes its saved checkpoint; never retry an
uncertain action just because a connection returned.

## Shape the project experience from capabilities

In the Work desktop app, a project may ship a shared
\`.work/workspace.js\` and up to six New Tab starters in the ordinary
\`.work/project.json\` manifest. Both may target resolved authority with
\`when: { permissions }\`; never branch on a role slug. Every declared
condition must match, invalid conditions fail closed, and omitted configuration
leaves no empty UI behind.

Links and images an agent writes in a chat reach only hosts the chat
trusts without the person's answer: an image from another host waits to be
shown, and a link to one asks before it opens. Work trusts GitHub's hosts,
Wikimedia, MDN and this machine. A project that links to its own docs or
serves images from its own hosts lists them under \`trustedHosts\` (a host,
or \`*.host\` for its subdomains), committed, so everyone who works in it
opens them without asking; list only hosts the team runs or that nobody else
can read requests to.

\`\`\`jsonc
// .work/project.json
{
  "trustedHosts": ["docs.acme.com", "*.acme-cdn.net"],
  "startingActions": [
    {
      "label": "Review onboarding",
      "prompt": "Review our onboarding system and propose improvements.",
      "agent": "brain-maintainer",
      "when": { "permissions": ["brain:maintain"] }
    }
  ]
}
\`\`\`

\`\`\`javascript
// .work/workspace.js: a whole layout (start from the resolved one), so it
// keeps the Tabs section people with tabs in the sidebar rely on.
module.exports = {
  sidebars: {
    left: [{ id: "project", title: "Project", icon: "House", sections: [
      { id: "bookmarks", source: "work:bookmarks" },
      { id: "chats", source: "work:chats" },
      { id: "tabs", source: "work:tabs", when: { tabPlacement: "sidebar" } },
      { id: "files", source: "work:files" },
      {
        id: "brain",
        title: "Company brain",
        when: { permissions: ["brain:maintain"] },
        items: [{ label: "Handbook", url: "https://handbook.example.com" }],
      },
      { id: "changes", source: "work:git", title: "Changes", when: { permissions: ["program:write"] } },
    ] }],
    right: [],
  },
};
\`\`\`

The same file may add \`palette: { modes: [...] }\`: typed command palette
modes (\`tickets\` then Space) over a section's source or items, for
lists worth finding but not worth permanent sidebar space. The desktop
configuration skill has the full contract and design guidance.

These are project-owned presentation files, not a stock-server bootstrap
format and not workflow logic. Embedders may provide a different presentation
contract while using the same resolved permission vocabulary.

Workflow code declares provider-neutral requirements in its top-level
\`connections\` array. Roles decide who may use those aliases; the host decides
which concrete providers satisfy them. Each member opens the workflow's
automatic runs from its status, chooses **Enable for me**, reviews the pinned
revision, Environment, actions, and triggers, then authenticates anything
missing. When the member initiated that
flow, the host may finish enabling automatically after the final required
connection succeeds. Merely connecting an account never opts the member into
every eligible workflow.

A workflow turned on for the project follows the published program: each
revision that builds and asks for no new authority goes live by itself, so
merging to \`main\` is deploying. A member's own automation stays on its
reviewed revision unless the member turns following on. A project with its own data has a deploy workflow:
one that binds the \`project.deploy\` trigger in its source (\`triggers: [trigger("project.deploy")]\`) and is
turned on for the project. It runs once at each revision before anything moves; no configuration names it.
\`workflow-lifecycle\` has the details and the expand then contract rule for migrations.

Two more things members do without commit rights:

- **Propose a change** to the program. A chat works on a branch of its
  own, so its agent commits there and opens a pull request with
  \`create_pull_request\`, which pushes those commits and records the pull
  request on the chat. Without a chat (the member tools,
  \`POST /projects/:id/proposals\`), \`propose_change\` takes the files
  instead: they land on a branch authored as the member and, when the
  project is on GitHub, as a pull request on their behalf.
- **Publish** a store document (\`POST /projects/:id/publications\`, audience
  \`members\` or \`public\`): a stable URL for a deck or a report; revoke by
  slug. Publish only what the requester owns.

For searching documents, read the host skill \`searching-documents\` first
(primitives — list, read, grep, full text — before building an index).
`,
  [skillPath("writing-workflows")]: WRITING_WORKFLOWS_SKILL,
  [skillPath("building-apps")]: `---
name: building-apps
description: The mechanics of building frontend apps that call this project's workflows — workspace shape, bundle contract, the typed app contract and client, storage, sandbox constraints, and the build/verify flow. Use when creating an app, wiring UI to workflows, exposing a workflow to apps, or changing the app contract.
---

# Building Apps

Reuse project-owned components and follow the project's app design guidance first.
When the user, project or host points to a component registry, fetch the appropriate
item and read its source, declared dependencies and usage notes. The registry.read
capability lists the host's packs and fetches one by name. Install source into the project,
then adapt it; do not treat registry components as a hidden runtime dependency.
Preserve existing customizations. Temporary apps keep installed pack files in their
explicit artifact snapshot instead of changing the project. For code reviews,
consult session-artifacts and fetch the code-review pack unless suitable components
are already installed. More packs follow the same install-and-adapt process.

Choose a canonical icon at creation, or discover set_app_presentation to change its
type: review, dashboard, report, tracker, form, or calculator. All code reviews
use review. When no type clearly fits, use default (the ordinary grid icon).
The same tool accepts title. Use a short, descriptive title for the app's
purpose or subject, matching the user's language. Keep it stable as you iterate;
avoid generic labels such as Session app or unnecessary status/version suffixes.
There is no required title template. Neither title nor icon changes rebuild or
publish the app. Do not invent custom glyphs or colors for common app types.

Generated interactive results, including code reviews, use ordinary apps.
For a temporary or session-owned result, load the session-artifacts skill and
discover session_artifact when the host provides capability discovery (or use the direct MCP tool). It supplies the same scaffold,
retains source with the session and builds immediately without publication.
The project-file steps below apply when the result belongs in the project.

A project is a bun workspace with three kinds of member:

- \`.work/contracts/\` — **types only, never runtime code.** The one package both
  sides may depend on.
- \`.work/workflows/\` — backend code. Only this executes in a sandbox.
- \`.work/apps/<name>/\` — one React frontend per directory, built by Vite to a
  single \`dist/app.js\` + \`dist/app.css\` and rendered by the host in a
  credential-less sandboxed iframe.

**Apps never import from \`.work/workflows/\`.** The boundary is structural —
\`.work/contracts/\` has no JavaScript to bundle — but respect it in your head
too: anything an app imports ships to every viewer's browser.

## Collections and compact host widgets

For hierarchies and large lists, import \`createCollection\` from
\`@catamorphic/app\` and \`CollectionTree\`, \`CollectionItemView\`,
\`useCollection\`, and \`useCollectionItem\` from \`@catamorphic/app/ui\`.
Sources load paged roots and lazy children with stable IDs, cursors and an
AbortSignal. Publish item patches for label/status changes and invalidate only
changed branches; a newest-first poll invalidates with \`pages: "first"\`, which
reads only until its rows meet the loaded ones, so pair it with a periodic
\`pages: "loaded"\` refresh for the rows past that point, and keep pages in the
source's order (filter in the source, sort in \`project\`). \`CollectionTree\`
reads each next page as the person nears its end, with placeholder rows, a
Retry, and Show more when a page showed nothing new; never add your own Load
more button. Use per-item subscriptions instead of one timer per row.
Acquire a collection while it is needed and release it on cleanup; shared
collections refcount upstream listeners. Tree row height is explicit and only
the visible window is mounted. Keep large inspectors outside row geometry.
The same ItemAction can appear in inline actions, overflow, or right-click menus;
these placements are independent and an empty menu explicitly disables it.

When a host grants collection capabilities, \`createHostCollection({source})\`
uses the same store and tree. Execute only advertised actions via
\`runCollectionAction({source,itemId,action})\`; never reach into the host DOM,
IPC, or credentials. Read \`subscribeDisplay\` for current surface and visibility,
and call \`reportContentState\` with loading, ready, empty or error so the host
can decide whether the widget is useful. Keep the collection acquired for cheap
availability discovery if the widget should reappear after becoming empty;
pass \`active: false\` to a second tree subscriber to avoid duplicate ownership.
Host-specific source names, grants and placement belong in the host's settings
skill. Read that skill and the installed package declarations before authoring.

## The contract is the whole data path

1. Declare the shape in \`.work/contracts/src/index.ts\`:

\`\`\`typescript
import type { Workflow } from "@catamorphic/app";

export interface Order { id: string; total: number; placedAt: string }

export interface ListOrders {
  input: { status: "open" | "all" };
  output: Order[];
}

export interface AppContract {
  listOrders: Workflow<ListOrders>;
  reconcileLedger: Workflow<ReconcileLedger>;
}
\`\`\`

2. Implement and expose in \`.work/workflows/src/app-api.ts\`:

\`\`\`typescript
import type { AppContract } from "@project/contracts";
import { listOrders } from "./orders.js";
import { reconcileLedger } from "./ledger.js";

export const appApi = { listOrders, reconcileLedger } satisfies AppContract;
\`\`\`

3. Call from the app:

\`\`\`typescript
import type { AppContract } from "@project/contracts";
import { createClient } from "@catamorphic/app";

const workflows = createClient<AppContract>();
const orders = await workflows.listOrders.call({ status: "open" });

const run = await workflows.reconcileLedger.start({ month: "2026-07" });
const outcome = await run.result(); // or run.poll() for progress
\`\`\`

When a generated \`src/work-app-api.d.ts\` exists in the app
workspace, prefer its \`ProjectAppApi\` over a hand-written contract — it is
projected from \`app-api.ts\` and the workflows' actual input/output types,
so it cannot drift:

\`\`\`typescript
import type { ProjectAppApi } from "./work-app-api.js";
const workflows = createClient<ProjectAppApi>();
\`\`\`

Never edit that file; it is regenerated by the host.

Rules that keep this sound:

- **Presence in \`app-api.ts\` is the authorization.** Only workflows
  exported there are callable from apps — the set is frozen into each
  published version at build time. Entries must be plain identifier
  references to workflow functions (imports and renames are fine; computed
  or namespace access is a build error).
- Every contract entry is \`Workflow<T>\`. Each client method exposes
  \`.call(input)\` (runs the workflow and waits for its terminal output)
  and \`.start(input)\` (returns a pollable run handle; batch progress
  arrives through \`poll()\`). Reads should be workflows that cannot
  suspend — no pause, retry, rate limit, or batch — so \`.call()\` settles
  them inline; use \`.start()\` for anything long-running.
- **Contracts must survive JSON.** No \`Date\`, \`Map\`, \`Set\`,
  functions, or \`undefined\` in inputs or outputs — the types reject them
  with a \`__catamorphicAppTypeError\` naming the field. Send ISO strings
  and plain objects; serialize deliberately.
- The \`satisfies AppContract\` line is what catches drift: change a
  workflow's real signature and \`.work/workflows/\` fails to typecheck in the
  same commit. Never remove it or replace it with a cast.

## App-callable workflows receive untrusted input

A viewer controls the browser and can post any payload. Validate inside the
workflow before acting on input — check ids, clamp numbers, bound arrays.
Never pass secrets to app code, return one from an app-callable workflow, or
include one in an output. An app that needs a third-party API calls a
workflow that holds the credential.

## App-callable workflows run as the app

A workflow the app calls runs as the person using the app, confined to what
the app holds: the app itself, and that person's chats when it declares them
(below). Nothing else carries over, so it holds no document grant even when the
person can read the project: \`context.documents\` read and history are
refused, and list and search come back empty. Project files outside \`.work/\`
are not in its snapshot either. Give the workflow what the app shows: data in a
module under \`.work/workflows/\`, state under \`WORK_APP_DATA_DIR\`, or a
third-party API the workflow calls. A test run you start yourself runs as you
and can read documents, so it passing does not show the app works.

## Reading the viewer's chats

Apps reach chat sessions through a workflow, and only when the app declares
it. Three lines make it work, and the person sees exactly what the app asked
for.

1. Declare it in the app's \`package.json\`. The declaration is frozen into
   every built version, so a version built without it never reads chats:

\`\`\`json
{ "name": "activity", "private": true, "catamorphic": { "access": { "sessions": "read" } } }
\`\`\`

2. Export a workflow that reads through the host operations and returns
   plain JSON. \`list\` (\`limit\` at most 100) gives snapshots with \`title\`, \`agentId\`,
   \`createdAt\`, \`updatedAt\`, \`activity\`, \`workStatus\` and
   \`running\`; \`history\` gives one session's newest messages with
   \`role\`, \`content\` and \`createdAt\`:

\`\`\`typescript
import { defineWorkflow, type BoundaryContext } from "@catamorphic/workflow";
import type { SessionState } from "@catamorphic/workflow";

/** @displayname Recent sessions */
export const recentSessions = defineWorkflow(({ defineBoundary }) => ({
  steps: [
    /** @displayname List the viewer's sessions */
    defineBoundary({
      run: (context: BoundaryContext<{ days: number }>) =>
        context.host["catamorphic.sessions"].list({ limit: 100 }),
    }),
    /** @displayname Count per day */
    defineBoundary({
      run: (context: BoundaryContext<{ sessions: SessionState[] }>) => {
        const perDay = new Map<string, number>();
        for (const session of context.input.sessions) {
          const day = session.createdAt.slice(0, 10);
          perDay.set(day, (perDay.get(day) ?? 0) + 1);
        }
        return { total: context.input.sessions.length, perDay: [...perDay] };
      },
    }),
  ],
}));
\`\`\`

A host call is a boundary transition: return it, and read its result as the
next boundary's input, as above (or, given \`{ state }\` as a second argument,
its \`result\` beside that state). The workflow's output is the last
boundary's return value.

3. Put it in \`app-api.ts\` and call it from the app with the generated
   client, then render with \`Stat\`, \`BarList\` and \`DataTable\`.

The workflow runs as the person using the app, so it only ever sees that
person's own conversations in this project; a published app shown to
someone else shows them theirs. The host asks the person before opening a
build that declares this access. Summarize in the workflow (counts per day,
per agent, per topic) and return what the screen needs, not whole
transcripts.

## Forms

A native \`<form>\` submit REALLY NAVIGATES the sandboxed app frame: the
sandbox allows forms, and the CSP's \`form-action\` does not inherit from
\`default-src\`, so nothing blocks it — the app reloads from scratch and
loses all state (verified; Enter in any input triggers it via implicit
submission). **Always \`event.preventDefault()\` in \`onSubmit\`** and call
workflows through the client instead. Do still use \`<form>\` +
\`onSubmit\` — Enter-to-submit accessibility is worth keeping.

## Creating an app

Scaffold \`.work/apps/<name>/\` (kebab-case name) by copying this skill's
support files (in \`files/\` next to this document) into place:

| Copy | To |
|---|---|
| \`files/package.json\` | \`.work/apps/<name>/package.json\` (set \`"name"\` to \`<name>\`) |
| \`files/tsconfig.json\` | \`.work/apps/<name>/tsconfig.json\` |
| \`files/vite.config.ts\` | \`.work/apps/<name>/vite.config.ts\` |
| \`files/main.tsx\` | \`.work/apps/<name>/src/main.tsx\` |

Then write \`src/app.tsx\` exporting the \`App\` component \`main.tsx\`
mounts, and run \`bun install\` inside \`.work/\`. When another app
already exists in the workspace, prefer copying its config so
project-local changes carry over.

The vite config MUST include
\`define: { "process.env.NODE_ENV": JSON.stringify("production") }\` —
lib mode does not inject it, and a bundle that still references
\`process.env\` at runtime ships dev-mode React (bigger and slower; the
host shims \`process\` so it runs, but never rely on that).

Apps run in a sandboxed iframe with an opaque origin under a strict CSP:
external scripts, styles, and fonts are blocked, so everything the app
uses must be bundled or written in the app itself. The host shims
web storage: \`localStorage\` works and PERSISTS — it is saved per
(app, user) by the host and survives reloads and reopens, within a small
quota (512 keys / 256KB; writes beyond it are dropped). Use it freely for
app-local state: this user's items, drafts, view preferences.
\`sessionStorage\` is memory-only, gone when the app closes. State that
other users, agents, or workflows must see does NOT belong in storage —
define a workflow and call it through the app contract.

- One screen per app; no routing. The host controls where it renders.
- Hosts may mount the same app in a compact sidebar slot. Use responsive layout
  and host theme tokens. \`subscribeDisplay(listener)\` from \`@catamorphic/app\`
  immediately reports \`{ mode: "full" | "compact", visible: boolean }\` and
  subsequent changes; it returns an unsubscribe function. Pause optional polling
  while invisible and resume on visibility. Hidden slots retain the app and its
  drafts. Compact mode changes presentation only, never permissions.
- \`getContext()\` from \`@catamorphic/app\` gives the mount snapshot
  (tenant, user, host extras). Anything richer is one workflow call away.
- Verify with \`bun run build\` in the app directory: it must produce
  \`dist/app.js\` and typecheck clean. Fix contract errors at the source —
  never with \`any\` or \`@ts-ignore\`.
- A local build is only a check. The app exists for the person once the
  host has built it: call the host's \`build_app\` tool with the app's
  directory name (preview by default; \`publish: true\` only when asked).
  Until then the app's screen says it has no build and the sidebar cannot
  open it. Finish by opening it for them (\`open_surface\` with
  \`app:<name>\`) or linking it as \`app:<name>\` in your reply, and say
  in one line what it shows; the person should not have to ask how to
  see it.
- You build and preview; a human publishes.

Before writing app UI, consult the designing-apps skill for this
workspace's UI standards, when present.
`,
  [skillPath("designing-apps")]: `---
name: designing-apps
description: How apps should look and feel in this workspace — the @catamorphic/app/ui component kit, host theme tokens, the three data states, and the layout, motion, border, scrolling, overlay and drag-and-drop doctrine. Use when building or styling app UI.
---

# Designing Apps

Apps render inside a host application and must look and feel like part
of it. **Build the UI from \`@catamorphic/app/ui\`** — polished React
components pre-styled to the host application's theme: the kit adapts to
whatever host mounts the app. The host injects the
kit stylesheet and the user's active theme into every app document (and
updates the theme live), so components need no CSS imports and no theme
plumbing; light, dark, and fully custom user themes all come free:

\`\`\`typescript
import { Button, Card, DataTable, useAsync } from "@catamorphic/app/ui";
\`\`\`

## Component inventory

Reach for the kit before CSS: a number that matters is a \`Stat\`, a
per-bucket comparison is a \`BarList\`, records are a \`DataTable\`, a
status is a \`Badge\`, a surface is a \`Card\`. Custom CSS is for layout
(grid, gap, width); a hand-rolled tile, bar, table or badge looks foreign
next to the host's own.

| Component | Props (essentials) | Use |
|---|---|---|
| \`Button\` | \`variant\` primary/ghost/danger/subtle, \`size\` sm/md, \`loading\`, \`loadingLabel\` | Actions. \`loading\` shows a spinner and disables WITHOUT changing width — use it for every workflow call a button starts. |
| \`Field\` | \`label\`, \`hint\`, \`error\` | Wrap one control; ids and aria wiring are automatic. \`error\` replaces the hint and turns the control invalid. |
| \`Input\` / \`Textarea\` | \`invalid\` + native props | Text entry on the inset surface. |
| \`Select\` | \`invalid\` + native props; \`<option>\` children | Native select with free keyboard and screen-reader behavior; where the engine supports it (Chromium), its menu is the host's own picker with an accent checkmark. |
| \`Checkbox\` | native props (\`indeterminate\` via the DOM property) | The host's checkbox: neutral edge when off, solid accent with a drawn check when on, a small press. Never style checkboxes yourself. |
| \`Switch\` | \`checked\`, \`onCheckedChange\` | On/off toggle (\`role=switch\`). |
| \`Card\` | \`title\`, \`description\`, \`footer\` | THE surface unit — compose screens from Cards on the app background. |
| \`Tabs\`+\`TabList\`+\`Tab\`+\`TabPanel\` | \`value\`, \`onValueChange\`; \`value\` per tab/panel | Underline tabs with roving keyboard focus. |
| \`Badge\` | \`variant\` neutral/success/warning/danger/info | 11px low-chroma status label. |
| \`Stat\` | \`label\`, \`value\`, \`detail\`, \`tone\` | One number that matters, as a tile: muted label over a large value with an optional toned detail line. A row of Stats opens a dashboard. |
| \`BarList\` | \`items\` (\`key\`/\`label\`/\`value\`/\`display\`), \`format\`, \`max\`, \`onSelect\` | Horizontal bars for "how much of each": per day, per agent, per topic. Scales to the largest value; \`onSelect\` makes rows clickable. The only chart to reach for by default. |
| \`Spinner\` | \`size\`, \`label\` | Indeterminate progress. |
| \`Skeleton\` | \`width\`, \`height\` | Loading placeholder with shimmer. |
| \`EmptyState\` | \`message\`, \`action\` | The quiet empty state: one muted sentence + one action, max. |
| \`ErrorState\` | \`code\`, \`message\`, \`onRetry\` | Failure state; \`code\` maps via the exported \`ERROR_STATE_COPY\` (extend it for project codes). |
| \`KeyValueRow\` / \`KeyValueList\` | \`label\`, children | Label/value lines that truncate correctly in narrow columns. |
| \`Dialog\` | \`open\`, \`onClose\`, \`title\`, \`description\`, \`footer\`, \`closeOnOverlayClick\` | Modal with focus trap/restore, Esc, and the host's enter/exit motion. |
| \`Tooltip\` | \`label\`, \`delay\` | Hover/focus hint (~500ms delay — never instant). Portaled; hides on any pointer movement away. Never use the native \`title\` attribute. |
| \`Popover\` | \`anchorRef\`, \`open\`, \`onClose\`, \`align\` | Anchored panel: portaled, flips to fit, closes on outside pointerdown and Esc, grows smoothly when its content loads late. Never hand-roll a floating panel. |
| \`Collapsible\` | \`open\` | Structural show/hide that also tweens when its content changes (loading rows becoming rows, an empty sentence becoming a list), so neighbours slide instead of jumping; closed content stays mounted but inert. Wrap any region that appears, disappears or changes height in it. Never animate \`height\` by hand. |
| \`Tree\` / \`CollectionTree\` | \`items\`/\`collection\`, \`renderItem\`, \`height\`, \`rowHeight\`, \`indent\`, \`selectedId\`, \`dragAndDrop\` | Virtualized tree with keyboard navigation (one focus ring that glides between rows), lazy children, rows that enter and leave in one motion, folders that reveal and cover their rows as a Collapsible does, and the one drag-and-drop model (see below). Indent nested rows with \`indent\`, never a margin inside the row. \`CollectionItemView\` is the standard row. |
| \`DataTable\` | \`columns\` (\`key\`/\`header\`/\`align\`/\`width\`/\`sortable\`/\`render\`), \`rows\`, \`rowKey\`, \`loading\`, \`empty\`, \`truncated\`, \`maxHeight\` | The table: sticky header, client-side sorting, host-density rows, skeleton/empty/truncated states built in. Plain \`Table\`/\`TableRow\`/… also exported for hand-rolled cases. |
| \`DatePicker\` / \`DateRangePicker\` | \`value\` (ISO \`YYYY-MM-DD\` / \`{from,to}\`), \`onChange\`, \`placeholder\` | Date entry — popover calendar, keyboard-navigable, date-only local strings (JSON-safe). |
| \`Calendar\` | \`mode\`, \`value\`, \`onSelect\` | The bare month grid when you need it inline. |
| \`ScrollHint\` | \`fadeColor\` (match the surface behind) | Scroll container that fades edges with more content. |
| \`AnimatedList\` | \`items\`, \`getKey\`, \`renderItem\`, \`itemClassName\` | Keyed list whose rows animate in when added and collapse out BEFORE removal — use it for any list that gains/loses items. |
| \`useAsync(load, deps)\` | returns \`{status:"loading"} \\| {status:"error",error,retry} \\| {status:"ok",value}\` | Load workflow data into the three states below. |

## The three data states

Every screen that loads data has exactly three states, and the kit covers
all of them: \`Skeleton\` (or \`DataTable loading\`) while loading,
\`ErrorState\` with retry on failure, \`EmptyState\` when the result is
empty. Wire them with \`useAsync\`. Never write your own "Loading…" text,
spinner or empty sentence: a \`Spinner\` means a read is in flight right
now (never a placeholder for "not loaded yet"), rows stay on screen while
a refresh runs, and empty copy is one faint sentence plus at most one
action.

\`\`\`typescript
import { DataTable, ErrorState, useAsync } from "@catamorphic/app/ui";

function Orders() {
  const orders = useAsync(
    () => workflows.listOpenOrders.call({ limit: 50 }),
    [],
  );
  if (orders.status === "error") return <ErrorState onRetry={orders.retry} />;
  return (
    <DataTable
      columns={[
        { key: "customer", header: "Customer", sortable: true },
        { key: "total", header: "Total", align: "right", sortable: true },
      ]}
      rows={orders.status === "ok" ? orders.value.orders : []}
      rowKey={(order) => order.id}
      loading={orders.status === "loading"}
      empty="No open orders."
    />
  );
}
\`\`\`

## Layout doctrine

- Space on a **4px grid** (4/8/12/16). Base type is the host's base size,
  already set on \`body\` along with the background, text color, and font —
  do not restyle them.
- \`Card\` is the surface unit. Bare custom surfaces, when needed, are
  \`var(--color-bg-raised)\` + 1px \`var(--color-border)\` +
  \`var(--radius-lg)\`; inputs and wells use \`--color-bg-inset\`.
- Colors ONLY through the theme tokens: ${APP_THEME_COLOR_TOKENS.map((token) => `\`--color-${token}\``).join(", ")}.
  Fonts \`--font-sans\`/\`--font-mono\`; radii \`--radius-sm/md/lg\`; the
  one easing \`--ease-standard\`; type size \`--cat-font-size\` (small
  labels \`--cat-font-size-sm\`); row density \`--cat-row-h\`; motion
  durations \`--cat-motion-fast/base/slow\`; focus rings
  \`--focus-ring-width/style/offset/inset\`. All are set by the host —
  never hardcode a value one of them covers.
- Secondary text is \`--color-fg-muted\`, hints \`--color-fg-faint\`.
- **One primary action per view** (\`Button variant="primary"\`);
  everything else is ghost or subtle.

## Motion doctrine

The kit animates itself — dialogs, popovers, tooltips, spinners already
follow the host's motion contract — and hands apps the same contract for
their own structure:

- List content that gains/loses items renders through \`AnimatedList\`:
  added rows animate in, removed rows animate OUT before unmount, on the
  host's pacing. Never splice a visible list without it.
- Other structural appear/disappear takes the kit's utility classes:
  \`cat-anim-enter\`/\`cat-anim-exit\` (fade + slight rise and its mirror),
  or \`cat-row-enter\`/\`cat-row-exit\` on hand-rolled one-line rows (adds
  the height collapse so neighbors slide into place). The exit classes hold
  their final frame (\`forwards\`) — remove the element on \`animationend\`,
  never before.
- Anything that appears, disappears or changes height in place goes
  through \`Collapsible\`; never mount or unmount a region instantly.
- Hover feedback is a color transition on
  \`var(--cat-motion-fast) var(--ease-standard)\`. List the properties
  (\`background-color, color\`); never \`transition: all\`, which also
  animates layout and focus rings.

Everything rides the host's tokens — \`--cat-motion-fast/base/slow\` and
the one easing \`--ease-standard\`; never hardcode a duration or curve.
Exits mirror enters, slightly quicker. Nothing loops, nothing bounces,
nothing animates on load.

## Surfaces, borders and focus

- **One border, one ring, one radius.** A control, row, tile, card or popover
  is one rounded box. Its focus ring is drawn on that box with that box's
  radius (inside it when neighbours could cover it), never on an unrounded
  child inside it, and never in addition to the box's own border. Nested
  bordered cards, square rings inside rounded controls, and a ring beside a
  border are defects. The kit already does this for every component; keep
  custom surfaces to one bordered box.
- **Focus rings are the host's.** The kit draws one ring everywhere: 2px of
  accent, outside a control and inside a row, and only while the keyboard
  leads (Tab and arrows show it; a click hides it, so Escape or Enter after
  a click lights nothing). A control of your own gets it for free. Never
  write \`outline: 2px solid …\`, \`outline: none\` on a focusable element,
  or a \`:focus\` ring of your own; for a row or anything clipped use
  \`outline-offset: var(--focus-ring-inset)\`.
- Rows inside a \`Card\` are plain hover rows, not more cards; pickers are
  the only bordered children.
- Check every new surface with keyboard focus (Tab through it) before
  calling it done.

## Scrolling

- The element that scrolls fills its pane edge to edge so the scrollbar sits
  at the pane's edge; centered or max-width content lives *inside* the
  scroller, never around it.
- Every scroller reserves its gutter (\`scrollbar-gutter: stable\`, which the
  kit's \`DataTable\`, \`Dialog\` and \`ScrollHint\` already do) so content
  never shifts when a scrollbar appears.
- Never put a scrolling list inside another scroller: \`Tree\` and
  \`CollectionTree\` scroll themselves; give them a \`height\` instead of
  wrapping them. Containing overscroll on something that cannot scroll traps
  the wheel; the kit's tree contains it only while it can scroll.

## Hover controls and tooltips

- Controls that belong to a hovered row (overflow dots, close, open) are
  hidden until the row is hovered or holds keyboard focus, fade in and out on
  \`--cat-motion-fast\`, and never stay lit after a mouse click. Use
  \`:hover\` and \`:has(:focus-visible)\` on the row, never \`:focus-within\`.
- Tiles too small for hover controls open the same menu on right-click.
- Every icon-only control gets a \`Tooltip\`; never the native \`title\`.

## Overlays

- Forms that add or edit a record and confirmations of destructive actions
  open in a \`Dialog\`, centered with its entrance and exit motion. Never grow
  a form or a confirm strip inline: it shifts everything below it with no
  motion. Reveal existing content in place with \`Collapsible\`.
- Dialogs, popovers and tooltips come from the kit and render at the
  document body. A \`position: fixed\` element inside a transformed or
  filtered ancestor positions itself relative to that ancestor: never place
  a fixed panel inside app content.
- A popover or hover card that shows more once data arrives grows with a
  transition; it never shifts layout on load. \`Popover\` does this for you.
- Modals scale and fade in and out together; the exit holds its last frame
  until the backdrop is gone (\`Dialog\` does this). Nothing inside an
  embedded app draws its own close X for the app itself; the host owns
  that chrome.

## Drag and drop

- One model, in \`Tree\`/\`CollectionTree\` via \`dragAndDrop = { drag,
  accept, onDrop }\`: the tree owns pointer math, the accent insertion line
  between rows and the accent outline on the row (or tree) that becomes the
  parent. Rows with children are the only "inside" targets; everything else
  lands before or after a sibling. The dragged row dims, and a dropped row
  fades into its new slot while its neighbours slide.
- Declare what a row offers when dragged and what a target accepts; never
  write drop-zone markup, payload formats or highlight classes of your own.
  Keep a drop cue visible while dragging so the user knows where release
  lands.

## Reduced motion

- The kit collapses every transition and keyframe to an instant change
  under \`prefers-reduced-motion: reduce\` and nothing loops. Script-driven
  motion (\`element.animate\`) must read the same media query and use a 0
  duration when it matches.

## Do-nots

- No CSS frameworks or component libraries — the kit plus small custom CSS
  is the whole styling story (the sandbox CSP blocks external
  scripts/styles/fonts anyway).
- Never hardcode a palette: no hex/rgb literals, every color through a
  \`--color-*\` var.
- Don't hand-roll what the kit ships (tiles, bars, tables, badges,
  empty/error states): compose them and keep custom CSS to layout.
- No decorative motion; don't re-animate what the kit animates.
- Don't hide scrollbars — visible scrollbars are part of the host's feel.
`,
  [BATCH_WORKFLOW_SKILL_PATH]: BATCH_WORKFLOWS_SKILL,
  [DURABLE_WORKFLOW_SKILL_PATH]: DURABLE_WORKFLOWS_SKILL,
  ...scaffoldSupportFiles(),
  ...appSupportFiles(),
};

/**
 * Host-tier skills: playbooks the HOST ships, listed alongside a project's
 * own `.work/skills/` without ever being written into the project repo.
 * Keys are paths relative to a host-skills root (`<name>/SKILL.md`), so a
 * host can materialize the set on disk (e.g. as a Claude Code plugin) with
 * the layout intact.
 *
 * These are the framework DEFAULTS: an embedder replaces, extends, or
 * removes them through `CatamorphicCoreConfig.hostSkills` (ADR 0049 — same
 * contract as `projectSeeds`). A project skill with the same name shadows a
 * host skill everywhere.
 */

/**
 * How to search a project's documents (ADR 0055): the core primitives first,
 * a project-owned index only when they run out. Host-tier so every agent
 * building or using a brain reads the same recipe.
 */
const SEARCHING_DOCUMENTS_SKILL = `---
name: searching-documents
title: Search project documents
description: Find things in a project's documents — the program (docs, handbook, code) and the project store (store/…, per-customer notes, contracts, generated files). Use before answering from documents, and when asked to build search or "semantic search" for a project.
---

# Searching project documents

A project is one path namespace: the **program** (git — docs/, the handbook,
workflows, apps; read at the shared main) and the **project store**
(\`store/…\` — data made by using the brain: customer notes, contracts,
generated decks; versioned per write, stamped with who wrote it). What you
can see is exactly what the caller's grants cover: search never returns a
document the caller may not read. Everything below is scope-filtered at the
source, so use it freely. A workflow an app calls runs as the app, which holds
no document grant: read is refused there and list and search come back empty.

## Start with the primitives (usually enough)

Over HTTP (the host mounts these at its API prefix), from a workflow
(\`context.documents.*\`, ADR 0055), or from an MCP tool that wraps them:

- **list** — \`GET /projects/:id/documents?prefix=docs\` (or \`prefix=store/customers/acme\`): paths, sizes, versions, authors.
- **read** — \`GET …/documents/content?path=docs/handbook.md\` (JSON with \`text\`), \`…/documents/raw?path=\` for bytes, \`&version=N\` for history.
- **grep** — \`GET …/documents/search?q=refund&prefix=docs\` — case-insensitive literal substring; matching lines with line numbers.
- **full text** — \`…/documents/search?q=renewal acme&mode=text\` — words in any order (Postgres full-text on the store, tokenized match on the program).
- **history** — \`…/documents/history?path=store/customers/acme/notes.md\`.

Method: narrow by prefix, grep for the concrete term, read the few hits.
Prefer several small greps to one broad full-text query; prefer reading a
whole short document over stitching snippets. Cite paths (and versions for
store documents) in answers.

## When to build more (and how)

Add a project-owned index only when the primitives fail on real questions:
paraphrase ("customers unhappy with billing" ≠ "refund"), very large
corpora, or ranking across thousands of documents. Then:

1. **Keep the index in the project's Postgres**, next to the store — never in
   the blob backend. Full-text (\`tsvector\`) plus vectors (\`pgvector\`) in one
   table keyed by \`(path, version)\`; hybrid ranking (BM25/ts_rank + cosine)
   beats either alone. Chunk by headings/paragraphs, keep the path and the
   line range on every chunk so answers can cite.
2. **Embed with the AI SDK** the project already depends on (\`embedMany\`
   from \`ai\` with the host's provider); store the model id with the row and
   re-embed on model change.
3. **Index on write**: a workflow triggered when a store document changes
   (or a periodic sweep) that reads the document through
   \`context.documents.read\` and upserts chunks. It declares the store
   folders it indexes in \`documents\` (\`[{ path: "store/customers/",
   access: "read" }]\`); it reaches no others. Reading through
   \`context.documents\` is what keeps the index honest about scope: the
   indexer only sees what its caller may.
4. **Serve as a workflow tool** (\`ai.tool-call\` trigger kind) that takes
   \`{ query, prefix?, limit? }\`, embeds the query, ranks, and — before
   returning — re-reads each hit through \`context.documents.read\` (the
   tool declares the same store folders) so a
   caller who cannot read a document never sees its chunk. That final read
   is not optional: the index is a hint, the documents surface is the law.
5. Return the same shape as the primitives (\`path\`, \`source\`, \`lines\`)
   plus a score, so agents can treat it like a smarter grep.

Do not: run embeddings on every request, put document text into a vector
DB outside the project's database, or return chunks without a final
scope-checked read. Do not build this for a brain of a few hundred short
documents — grep is faster and never lies.
`;

export const HOST_SKILLS: Record<string, string> = {
  "session-artifacts/SKILL.md": SESSION_ARTIFACTS_SKILL,
  "workflow-lifecycle/SKILL.md": WORKFLOW_LIFECYCLE_SKILL,
  "session-workflows/SKILL.md": SESSION_WORKFLOWS_SKILL,
  "searching-documents/SKILL.md": SEARCHING_DOCUMENTS_SKILL,
  "personal-environment/SKILL.md": PERSONAL_ENVIRONMENT_SKILL,
  "publishing-to-github/SKILL.md": `---
name: publishing-to-github
title: Publish to GitHub
description: Publish a project to GitHub — log the user into GitHub if needed, then push to a new repository or an existing empty one. Use when the user wants a project on GitHub, or wants to push, publish, or share a project that has no GitHub remote yet.
---

# Publishing a project to GitHub

Goal: the project folder pushed to a GitHub repository the user owns, with
\`origin\` configured so later pushes work.

This flow is for projects with NO GitHub remote yet. If \`git remote -v\`
already shows an origin, or the project was imported from GitHub, the
repository is shared with other people: Work never pushes to its default
branch or to branches it did not create. Share changes with
create_pull_request (your commits as this chat's own \`work/\` branch, plus
a pull request; call it again to update the same one), pull with
sync_project, and never replace an existing remote without asking.
create_pull_request records the pull request in the chat's metadata, which
Work shows beside it. One you opened another way, or were asked to work on,
you add yourself: discover set_session_metadata, read the list (no value),
and write it back with the new one. ${SESSION_PULL_REQUESTS_CONTRACT}

Run everything below with your shell at the project root.

## 1. Preflight

- \`git rev-parse --is-inside-work-tree\` — if this is still a plain folder,
  initialize Git at the project root now that the user wants to publish it.
- \`git log --oneline -1\` — if there are no commits yet, create one from
  what's there (\`git add -A && git commit\`); an empty project can get an
  empty initial commit (\`git commit --allow-empty -m "init"\`) so there is
  something to push.
- \`command -v gh\` — the GitHub CLI handles both login and repo creation
  in this flow. If it is missing, ask the user before installing it
  (\`brew install gh\` on macOS).

## 2. Authentication

- \`gh auth status\` — already logged in? Continue.
- If not: tell the user you are starting GitHub login, then run
  \`gh auth login --web --git-protocol https\` in a terminal they can see
  (in Work: run_background_command, then open its terminal with
  open_surface). It prints a one-time code and opens the browser; the user
  finishes there. When it exits, re-check \`gh auth status\`.
- Never ask the user to paste tokens or passwords into the chat.

## 3. Confirm before pushing

Pushing is outward-facing. Confirm with the user before creating anything:
the repository name, the owner (personal account or an organization), and
visibility — default to private unless they say otherwise.

## 4. Push

- New repository:
  \`gh repo create <owner>/<name> --private --source=. --remote=origin --push\`
  (swap \`--private\` for \`--public\` if that was the choice).
- Existing empty repository:
  \`git remote add origin <url>\` then \`git push -u origin HEAD\`.
  If the push is rejected because the repository is not actually empty,
  stop and ask — never force-push over someone's existing history.

## 5. Wrap up

Report the repository URL. Imported repositories use explicit commits, and
changes reach them as pull requests. Push to one of their existing branches
only when the user asks for that exact push; saving a file locally does not
authorize sharing it.
`,
};
