/** A fixture keeps the original provider that owns its child handles. */
interface Owner {
  createSandbox(...options: never[]): Promise<{ id: string }>;
  destroySandbox(id: string): Promise<void>;
}

/** Attempt every teardown phase, preserving directories when one fails. */
export async function cleanupTestResources(
  steps: Array<() => unknown | Promise<unknown>>,
  remove?: () => unknown | Promise<unknown>,
): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Test resource cleanup failed");
  await remove?.();
}

/** Original fixture providers retain the handles needed to stop their children. */
export class TestSandboxes {
  private readonly owners = new Map<Owner, Set<string>>();
  private readonly creating = new Set<Promise<unknown>>();

  record(provider: Owner, id: string): void {
    this.track(provider);
    this.owners.get(provider)?.add(id);
  }

  track<T extends Owner>(provider: T): T {
    if (this.owners.has(provider)) return provider;
    const ids = new Set<string>();
    this.owners.set(provider, ids);
    const create = provider.createSandbox.bind(provider);
    const destroy = provider.destroySandbox.bind(provider);
    provider.createSandbox = (...options) => {
      const pending = create(...options).then((sandbox) => {
        ids.add(sandbox.id);
        return sandbox;
      });
      this.creating.add(pending);
      void pending.then(
        () => this.creating.delete(pending),
        () => this.creating.delete(pending),
      );
      return pending;
    };
    provider.destroySandbox = async (id) => {
      await destroy(id);
      ids.delete(id);
    };
    return provider;
  }

  async cleanup(): Promise<void> {
    const errors: unknown[] = [];
    // Teardown can begin while a failed test still awaits allocation. Join
    // those creates before collecting IDs, retaining every original owner.
    while (this.creating.size) {
      const creating = await Promise.allSettled([...this.creating]);
      for (const result of creating)
        if (result.status === "rejected") errors.push(result.reason);
    }
    const results = await Promise.allSettled(
      [...this.owners].flatMap(([provider, ids]) =>
        [...ids].map((id) => provider.destroySandbox(id)),
      ),
    );
    for (const result of results)
      if (result.status === "rejected") errors.push(result.reason);
    if (errors.length)
      throw new AggregateError(errors, "Test sandbox cleanup failed");
  }
}

/**
 * A deployment with a real dependency, for the backends' prepared
 * deployment tests (ADR 0365): `install` is a real `bun install` that needs
 * no registry (the dependency is one of the deployment's own files, with a
 * bin), and the workflow's one boundary runs two steps, one importing the
 * dependency and one running its bin. A path baked in at install, or a
 * link that does not survive the hand-over, fails one of them. A run
 * answers `expected` plus `from`, the directory it ran in.
 */
export const DEPLOYMENT_WITH_DEPENDENCY = {
  files: {
    "package.json": JSON.stringify({
      name: "deployment",
      private: true,
      dependencies: { padder: "file:./vendor/padder" },
    }),
    "vendor/padder/package.json": JSON.stringify({
      name: "padder",
      version: "1.0.0",
      type: "module",
      main: "index.mjs",
      bin: { padder: "./bin.mjs" },
    }),
    "vendor/padder/index.mjs": 'export default (name) => "padded " + name;\n',
    "vendor/padder/bin.mjs":
      '#!/usr/bin/env bun\nconsole.log("bin ran for " + process.argv[2]);\n',
    "workflow.mjs": `import { execFileSync } from "node:child_process";
import path from "node:path";
import pad from "padder";
export const moved = {
  steps: [
    {
      run: async ({ input }) => {
        const imported = await globalThis.__catamorphicRunStep(
          "import-node",
          "Import a dependency",
          async () => pad(input.name),
          input,
        );
        const bin = await globalThis.__catamorphicRunStep(
          "bin-node",
          "Run a dependency's bin",
          async () =>
            execFileSync(
              path.join(import.meta.dirname, "node_modules/.bin/padder"),
              [input.name],
              { encoding: "utf8" },
            ).trim(),
          input,
        );
        return { imported, bin, from: import.meta.dirname };
      },
    },
  ],
};
`,
  },
  /** Run in the deployment's directory; leaves it read only, as Work does. */
  install: "chmod +x vendor/padder/bin.mjs && bun install && chmod -R a-w .",
  target: { modulePath: "workflow.mjs", exportName: "moved", stepIndex: 0 },
  input: { value: { name: "Ada" } },
  expected: { imported: "padded Ada", bin: "bin ran for Ada" },
  steps: [
    { name: "Import a dependency", status: "completed" },
    { name: "Run a dependency's bin", status: "completed" },
  ],
} as const;
