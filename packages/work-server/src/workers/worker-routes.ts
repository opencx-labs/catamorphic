import {
  MachineDiskSchema,
  REMOTE_EPOCH_PATTERN,
  REMOTE_OPERATION_MAX_BYTES,
  RemoteExecutorLeaseLostError,
  RemoteOperationTooLargeError,
  RemoteReceiptRefusedError,
} from "@catamorphic/core";
import { ExecutorPublicKeySchema } from "@catamorphic/sandbox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  WORKER_PROTOCOL_HEADER,
  workerProtocolRefusal,
} from "./worker-protocol.js";
import {
  type AuthenticatedWorker,
  WorkerConnectSchema,
  WorkerDisabledError,
  WorkerIsolationError,
  WorkerKeyMismatchError,
  WorkerRotationSupersededError,
  WorkerSupersededError,
  type WorkWorkerRegistry,
} from "./worker-registry.js";

const Session = z.strictObject({ session: z.string().uuid() });
/** A renewal may carry the worker's latest disk measurement (ADR 0336). */
const Renewal = Session.extend({ disk: MachineDiskSchema.optional() });
/** A retried poll repeats its id and receives what that poll took. */
const Poll = Session.extend({
  pollId: z.string().uuid(),
  /** The worker's free slots: it takes up to this many at once. */
  max: z.number().int().min(1).max(64).default(1),
});
/** Room for a receipt's own fields around its response. */
const RECEIPT_ENVELOPE_BYTES = 64 * 1024;
const Completion = z.strictObject({
  session: z.string().uuid(),
  jobId: z.string().uuid(),
  response: z.unknown().optional(),
  error: z.string().max(10_000).optional(),
});

/**
 * The worker protocol (ADRs 0164, 0187, 0192, 0207). Every call but
 * enrollment carries the worker's machine credential; a session is the epoch
 * the worker process chose at start, and it is the node's lease token. Any
 * replica answers any call, and each call renews the lease: operations and
 * leases live in Postgres. Operations reach the worker sealed to the public
 * key it enrolled or last rotated with. A 409 from poll or renew ends the
 * session, with `superseded: true` once a newer process of the worker took
 * over; a 409 from complete refuses only that receipt. Connect, poll and
 * renew answer `rotate: true` while the worker should rotate its credential
 * and key, which it does with `rotate`. Every call states the worker's
 * protocol (`work-protocol`); one this control plane cannot drive is
 * answered 426 naming which side to update (ADR 0198).
 */
export function registerWorkerRoutes(
  app: FastifyInstance,
  registry: WorkWorkerRegistry,
): void {
  const authenticated = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    if (await refusedProtocol(request, reply)) return undefined;
    const header = request.headers.authorization;
    const worker = await registry.authenticate(
      Array.isArray(header) ? header[0] : header,
    );
    if (!worker) {
      await reply.status(401).send({ error: "Worker credential required" });
      return undefined;
    }
    return worker;
  };

  app.post("/api/workers/enroll", async (request, reply) => {
    if (await refusedProtocol(request, reply)) return reply;
    const body = z
      .strictObject({
        code: z.string().min(10),
        publicKey: ExecutorPublicKeySchema,
      })
      .safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({
        error: "Provide an enrollment code and the worker's public key",
      });
    }
    try {
      return await registry.enroll(body.data);
    } catch (error) {
      return reply.status(400).send({
        error: error instanceof Error ? error.message : "Enrollment failed",
      });
    }
  });

  // A machine's install calls this first, before it installs anything, with
  // its enrollment code (ADR 0369): Work then knows the machine has a route
  // to the server, and tells "no route" from "slow install" when its worker
  // does not connect. It consumes nothing and always answers 204, whatever
  // the code, so it tells a caller nothing.
  app.post("/api/workers/hello", async (request, reply) => {
    const body = z
      .object({ code: z.string().min(10).max(500) })
      .safeParse(request.body);
    if (body.success) await registry.hello(body.data).catch(() => undefined);
    return reply.status(204).send();
  });

  app.post("/api/workers/connect", async (request, reply) => {
    const worker = await authenticated(request, reply);
    if (!worker) return reply;
    const body = WorkerConnectSchema.safeParse(request.body);
    if (!body.success) {
      return reply
        .status(400)
        .send({ error: "Invalid worker offer", issues: body.error.issues });
    }
    try {
      await registry.connect({ ...worker, ...body.data });
      return {
        session: body.data.session,
        nodeId: worker.nodeId,
        ...rotation(worker),
      };
    } catch (error) {
      if (error instanceof WorkerDisabledError) {
        return reply.status(409).send({ error: error.message });
      }
      if (error instanceof WorkerSupersededError)
        return sessionEnded(reply, error);
      if (
        error instanceof WorkerIsolationError ||
        error instanceof WorkerKeyMismatchError
      ) {
        return reply.status(403).send({ error: error.message });
      }
      throw error;
    }
  });

  // A new credential for a new key (ADR 0207). The credential this call
  // carries keeps working until the worker first uses the new one. A
  // request older than one already seen (its UUIDv7 `rotation`) is refused
  // with 409: it was delayed on its way and issues nothing.
  app.post("/api/workers/rotate", async (request, reply) => {
    const worker = await authenticated(request, reply);
    if (!worker) return reply;
    const body = z
      .strictObject({
        publicKey: ExecutorPublicKeySchema,
        rotation: z
          .string()
          .regex(REMOTE_EPOCH_PATTERN, "Use a UUIDv7 rotation id"),
      })
      .safeParse(request.body);
    if (!body.success)
      return reply
        .status(400)
        .send({ error: "Provide the new public key and a rotation id" });
    try {
      return await registry.rotate({ nodeId: worker.nodeId, ...body.data });
    } catch (error) {
      if (error instanceof WorkerRotationSupersededError)
        return reply.status(409).send({ error: error.message });
      throw error;
    }
  });

  app.post("/api/workers/poll", async (request, reply) => {
    const worker = await authenticated(request, reply);
    if (!worker) return reply;
    const body = Poll.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "No session" });
    try {
      const jobs = await registry.poll({
        nodeId: worker.nodeId,
        ...body.data,
        signal: hungUp(reply),
      });
      return { jobs, ...rotation(worker) };
    } catch (error) {
      if (error instanceof RemoteExecutorLeaseLostError)
        return sessionEnded(reply, error);
      throw error;
    }
  });

  // Keeps the lease while a long operation runs and no poll is pending.
  app.post("/api/workers/renew", async (request, reply) => {
    const worker = await authenticated(request, reply);
    if (!worker) return reply;
    const body = Renewal.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "No session" });
    try {
      await registry.renew({ nodeId: worker.nodeId, ...body.data });
      return { ok: true, ...rotation(worker) };
    } catch (error) {
      if (error instanceof RemoteExecutorLeaseLostError)
        return sessionEnded(reply, error);
      throw error;
    }
  });

  // A receipt holds one operation's answer, which the queue caps (ADR
  // 0366): the body may be that, with room for its envelope, so a receipt
  // just past the cap is refused by name and size below and one far past
  // it is not read at all. Either way the worker reports the operation as
  // failed instead.
  app.post(
    "/api/workers/complete",
    { bodyLimit: REMOTE_OPERATION_MAX_BYTES + RECEIPT_ENVELOPE_BYTES },
    async (request, reply) => {
      const worker = await authenticated(request, reply);
      if (!worker) return reply;
      const body = Completion.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: "Invalid completion" });
      }
      try {
        await registry.complete({
          nodeId: worker.nodeId,
          session: body.data.session,
          operationId: body.data.jobId,
          ...(body.data.response !== undefined
            ? { response: body.data.response }
            : {}),
          ...(body.data.error !== undefined
            ? { error: body.data.error || "Remote operation failed" }
            : {}),
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof RemoteReceiptRefusedError) {
          return reply.status(409).send({ error: error.message });
        }
        if (error instanceof RemoteOperationTooLargeError)
          return reply.status(413).send({ error: error.message });
        throw error;
      }
    },
  );
}

/** Tells a worker to rotate its credential; never refuses it work. */
function rotation(worker: AuthenticatedWorker): { rotate?: true } {
  return worker.rotate ? { rotate: true } : {};
}

/** Answers 426 when the worker's protocol is not one this plane drives. */
async function refusedProtocol(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const refusal = workerProtocolRefusal(
    request.headers[WORKER_PROTOCOL_HEADER],
  );
  if (!refusal) return false;
  await reply.status(426).send(refusal);
  return true;
}

/** The worker's session ended: 409, marked when a newer process took over. */
function sessionEnded(
  reply: FastifyReply,
  error: RemoteExecutorLeaseLostError,
) {
  return reply.status(409).send({
    error: error.message,
    ...(error instanceof WorkerSupersededError ? { superseded: true } : {}),
  });
}

/**
 * Aborts when the caller hangs up before the answer is sent, so a long poll
 * nobody waits for any more takes nothing.
 */
function hungUp(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}
