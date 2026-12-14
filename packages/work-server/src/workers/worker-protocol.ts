/**
 * The protocol a worker states on every call (ADR 0198): the remote
 * operations the control plane asks of it (sandboxes, processes, files).
 * Not the runner's: the control plane uploads its own runner bundle into
 * every sandbox, so a worker never constrains it. Bump `server` when an
 * operation changes; raise `minimum` only when older workers can no longer
 * be driven.
 */
export const WORKER_PROTOCOL_HEADER = "work-protocol";

/**
 * The protocol this control plane speaks, and the oldest it still drives.
 * 2: operations are sealed to the worker's key, which it registers when it
 * enrolls, connects or rotates its credential (ADR 0207); a worker of
 * protocol 1 could open none of them.
 * 3: the `egress.widen` and `egress.narrow` operations open a setup's
 * network in a running sandbox and close it again (ADR 0257).
 * 4: `machine.harnessSignIn` replaces `machine.codexSignIn`, names its
 * harness and hands a login the code it waits for (ADR 0342); a worker of
 * protocol 3 could parse none of it.
 * 5: the `volume.save` and `volume.restore` operations stream a cache
 * generation's archive to and from the control plane (ADR 0360), asked
 * only of a worker that offers `caches.archive`; a worker of protocol 4
 * offers none and is driven as before.
 * 6: `machine.harnessSignIn` begin names the `sandbox` (image and egress)
 * of the Environment the sign-in is for, and a worker whose sandboxes run
 * images makes the login in a sandbox of it (ADR 0363); a worker of
 * protocol 5 ignores it and runs its machine's own CLI, as before.
 * 7: files, packs and archives move on one-time transfer URLs and never in
 * an operation or a receipt (ADR 0375): `upload` and `download` name a
 * transfer, `file.read` and `file.write` are new, and nothing above 1 MiB
 * travels the queue. A worker of protocol 6 could carry out none of it, so
 * it is the oldest driven: a control plane and its workers are one release.
 */
export const WORKER_PROTOCOL = {
  server: 7,
  minimum: 7,
} as const;

/** What a control plane answers a worker it cannot drive, with status 426. */
export interface UpgradeRequiredAnswer {
  error: string;
  code: "upgrade_required";
  serverProtocol: number;
  minimum: number;
}

/**
 * Whether a worker stating `stated` can be driven here; when not, the 426
 * answer naming which side to update.
 */
export function workerProtocolRefusal(
  stated: string | string[] | undefined,
): UpgradeRequiredAnswer | undefined {
  const raw = Array.isArray(stated) ? stated[0] : stated;
  const version = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
  if (
    version !== undefined &&
    version >= WORKER_PROTOCOL.minimum &&
    version <= WORKER_PROTOCOL.server
  )
    return undefined;
  const newer = version !== undefined && version > WORKER_PROTOCOL.server;
  return {
    error: newer
      ? `This worker speaks protocol ${version}, newer than the control plane's ${WORKER_PROTOCOL.server}. Update the control plane, or run the worker of its release.`
      : `This worker speaks protocol ${version ?? "unknown"}; the control plane needs at least ${WORKER_PROTOCOL.minimum}. Update the worker to the control plane's release.`,
    code: "upgrade_required",
    serverProtocol: WORKER_PROTOCOL.server,
    minimum: WORKER_PROTOCOL.minimum,
  };
}

/** What a worker says when the control plane answered 426. */
export function upgradeMessage(input: {
  own: number;
  serverProtocol: number;
  minimum: number;
}): string {
  return input.own > input.serverProtocol
    ? `The control plane speaks protocol ${input.serverProtocol} and this worker ${input.own}: update the control plane, or run the worker of its release. Retrying in a few minutes.`
    : `The control plane needs protocol ${input.minimum} or later and this worker speaks ${input.own}: update this worker to the control plane's release. Retrying in a few minutes.`;
}
