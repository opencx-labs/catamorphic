import type { FastifyReply } from "fastify";

/**
 * Who calls a mount of the plugin (ADR 0370). `people`: signed-in people,
 * each with chats, runs and private state of their own; a host whose root
 * identity is its one person (the desktop) is this too. `setup`: the host's
 * own setup authority, with no person behind it. Such a mount serves only
 * the routes that opt in (`config: { setup: true }`): what sets a project
 * up and shows that it worked. Everything else is 404 `not_served` there,
 * including routes added later, and no route is anonymous, so a call
 * without the mount's credential is 401 on every path.
 */
export type MountCallers = "people" | "setup";

/** A call that acts for a signed-in person came from the setup identity. */
export class PersonRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonRequiredError";
  }
}

export function personRequired(
  reply: FastifyReply,
  error: PersonRequiredError,
): FastifyReply {
  return refusal(reply.status(403), {
    error: error.message,
    code: "person_required",
  });
}

export function notServedToSetup(reply: FastifyReply): FastifyReply {
  return refusal(reply.status(404), {
    error:
      "This route is not served to the setup identity. Call it on the API members sign in to, as a member.",
    code: "not_served",
  });
}

/**
 * The same body on every route: a route's own schema for the status would
 * drop the code a setup script branches on.
 */
function refusal(
  reply: FastifyReply,
  body: { error: string; code: string },
): FastifyReply {
  return reply
    .type("application/json; charset=utf-8")
    .serializer((payload: unknown) => JSON.stringify(payload))
    .send({ ...body, retryable: false });
}
