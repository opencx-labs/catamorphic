import {
  type EnvironmentProvider,
  type EnvironmentRuntimeBinding,
  placeAmong,
  poolMatches,
} from "@catamorphic/sandbox";

const BINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A deterministic Environment provider for one-person hosts: the first
 * binding whose labels match the Environment's pool and that meets its
 * requirements (ADR 0167). Every binding takes the host's one person's work,
 * so there is no access to check. When bindings match the pool and none
 * meets the requirements, it answers `incompatible` with the closest one's
 * reasons (ADR 0369); with none for the pool, `absent`.
 */
export function defineStaticEnvironments(
  bindings: readonly EnvironmentRuntimeBinding[],
): EnvironmentProvider {
  const byId = new Map<string, EnvironmentRuntimeBinding>();
  for (const binding of bindings) {
    const id = binding.descriptor.id;
    if (!BINDING_ID.test(id)) {
      throw new Error(`Invalid Environment binding id '${id}'`);
    }
    if (byId.has(id)) {
      throw new Error(`Duplicate Environment binding '${id}'`);
    }
    if (binding.descriptor.workloads.length === 0) {
      throw new Error(`Environment binding '${id}' supports no workloads`);
    }
    byId.set(id, normalize(binding));
  }
  const ordered = [...byId.values()];
  return {
    // The bindings are all there will ever be (ADR 0369): one whose pool
    // matches and that cannot run the work is an answer, not a wait.
    get: ({ allocationBindingId, pool, requirements }) =>
      placeAmong({
        candidates: (allocationBindingId
          ? [byId.get(allocationBindingId)].filter(
              (binding) => binding !== undefined,
            )
          : ordered
        ).filter((binding) => poolMatches(binding.descriptor.labels, pool)),
        // An Allocation's binding resolves whatever it was admitted with.
        ...(requirements && !allocationBindingId ? { requirements } : {}),
      }),
  };
}

function normalize(
  runtime: EnvironmentRuntimeBinding,
): EnvironmentRuntimeBinding {
  const descriptor = Object.freeze({
    ...runtime.descriptor,
    workloads: Object.freeze([...runtime.descriptor.workloads]),
    agentTopologies: Object.freeze([...runtime.descriptor.agentTopologies]),
    capabilities: Object.freeze([...runtime.descriptor.capabilities]),
    resourceLimits:
      runtime.descriptor.resourceLimits ??
      runtime.sandboxProvider?.resourceLimits,
    resources: Object.freeze({ ...runtime.descriptor.resources }),
    labels: Object.freeze({ ...runtime.descriptor.labels }),
  });
  return Object.freeze({
    descriptor,
    ...(runtime.workerNodeId ? { workerNodeId: runtime.workerNodeId } : {}),
    ...(runtime.sandboxProvider
      ? { sandboxProvider: runtime.sandboxProvider }
      : {}),
  });
}
