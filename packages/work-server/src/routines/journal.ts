import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AccessDeniedError, type CatamorphicCore } from "@catamorphic/core";
import { z } from "zod";
import { RoutineRecordSchema } from "./contract.js";
import type { RoutineMember } from "./controls.js";

const key = "routine-controls";
const journal = z.strictObject({
  entries: z.array(
    z.strictObject({
      routine: RoutineRecordSchema,
      pendingCreate: z.string().optional(),
      // The immutable artifact commit covers every file and its revision.
      pin: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
  requests: z.array(z.string()),
});
const signed = z.strictObject({
  journal,
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});

export type RoutineEntry = z.infer<typeof journal>["entries"][number];

function scope({ identity, projectId }: RoutineMember) {
  return [key, identity.tenantId, projectId, identity.externalUserId];
}

export function routineClaim(member: RoutineMember) {
  return `${key}:${createHash("sha256")
    .update(JSON.stringify(scope(member)))
    .digest("hex")}`;
}

/**
 * Members own private state and may edit it through other Work surfaces.
 * Authenticate each controller revision, including the actual CAS version.
 * Even a correctly signed older version must never restore a stopped check.
 */
export function routineJournal(signingKey: Uint8Array) {
  if (!(signingKey instanceof Uint8Array) || signingKey.byteLength < 32)
    throw new Error(
      "Routine controls require a persistent signing key of at least 32 bytes.",
    );
  const secret = Buffer.from(signingKey);
  function sign(
    member: RoutineMember,
    version: number,
    state: z.infer<typeof journal>,
  ) {
    return createHmac("sha256", secret)
      .update(JSON.stringify([...scope(member), version, state]))
      .digest();
  }

  return async function read(core: CatamorphicCore, member: RoutineMember) {
    const saved = await core.privateState.read({ ...member, key });
    function verify(): z.infer<typeof journal> {
      if (saved.version === 0 && saved.value === null)
        return { entries: [], requests: [] };
      const data = signed.safeParse(saved.value);
      if (
        !data.success ||
        !timingSafeEqual(
          Buffer.from(data.data.signature, "hex"),
          sign(member, saved.version, data.data.journal),
        )
      )
        throw new AccessDeniedError(
          "The routine record could not be verified.",
        );
      return data.data.journal;
    }
    const state = verify();
    let version = saved.version;
    return {
      ...state,
      async save(entry: RoutineEntry, signal: AbortSignal, receipt?: string) {
        const previous = state.entries.find(
          (item) => item.routine.id === entry.routine.id,
        );
        const entries = previous
          ? state.entries.map((item) => (item === previous ? entry : item))
          : [entry, ...state.entries];
        // Acting on a staged create also retires its original request.
        const requests = receipt
          ? [
              receipt,
              ...(previous?.pendingCreate && previous.pendingCreate !== receipt
                ? [previous.pendingCreate]
                : []),
              ...state.requests,
            ].slice(0, 512)
          : state.requests;
        const next = journal.parse({ entries, requests });
        signal.throwIfAborted();
        const written = await core.privateState.write({
          ...member,
          key,
          signal,
          ifVersion: version,
          value: {
            journal: next,
            signature: sign(member, version + 1, next).toString("hex"),
          },
        });
        version = written.version;
      },
    };
  };
}
