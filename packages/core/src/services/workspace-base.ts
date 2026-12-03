import { getTracer, withSpan } from "@catamorphic/otel";
import type { SandboxProvider } from "@catamorphic/sandbox";
import type { AdmittedCheckout } from "./execution-environments-service.js";
import {
  DEFAULT_CHECKOUT_COMMAND,
  DEFAULT_CHECKOUT_TIMEOUT_MINUTES,
} from "./project-environments-service.js";
import { checkoutSandboxBase, seedSandboxBase } from "./sandbox-git.js";
import type { WorkspaceCheckoutsService } from "./workspace-checkouts.js";

const tracer = getTracer("@catamorphic/core");

/*
 * How the commit a sandbox stands on reaches it (ADRs 0353, 0366): one
 * path for a chat's workspace and for a cache fill's sandbox. The sandbox
 * fetches the commit from the checkout gateway with a grant that ends when
 * its command does; where it cannot (a host that serves its sandboxes no
 * gateway, or a sandbox that did not reach the one it names) the commit is
 * uploaded instead, in parts.
 */

/** What every delivery of a base names. */
interface BaseDelivery {
  tenantId: string;
  projectId: string;
  /**
   * The session whose copy holds the base (ADR 0322). Left out, the base
   * is a commit of the project's published `main`, served from its origin:
   * a cache fill's (ADR 0366).
   */
  sessionId?: string;
  /** The commit, by its full id. */
  base: string;
  provider: SandboxProvider;
  sandboxId: string;
  /** The sandbox path of the project checkout. */
  projectDir: string;
  /** The Environment's checkout command; Work's own when left out. */
  checkout?: AdmittedCheckout;
}

/** Where a sandbox fetches from: the service that grants, and its address. */
export interface CheckoutGateway {
  checkouts: Pick<WorkspaceCheckoutsService, "issue" | "revoke">;
  /** `<gateway>/checkout`, as the sandbox reaches it. */
  url: string;
}

/**
 * What a base that cannot be fetched says when its Environment names a
 * checkout command: a named command is never replaced by an upload.
 */
export const CHECKOUT_NEEDS_GATEWAY =
  "This Environment names a checkout command (`checkout` in .work/project.json), and this host serves its sandboxes no gateway to fetch from. Remove `checkout` and Work uploads the base instead.";

/**
 * A checkout's grant could not be revoked once its command ended. The
 * sandbox is not given anything more: the grant ends by itself at its
 * expiry, a minute past the command's timeout.
 */
export class CheckoutNotEndedError extends Error {
  constructor(options: { cause: unknown }) {
    super(
      "The grant that let this sandbox fetch its base could not be ended, so nothing more is given to the sandbox. Try again.",
      options,
    );
    this.name = "CheckoutNotEndedError";
  }
}

/**
 * Bring a base into a sandbox with the Environment's checkout command, or
 * Work's own (ADR 0353): the commit is served for as long as the command
 * runs, and no longer. Answers whether the sandbox holds its base now. A
 * command the Environment names decides that alone, and its failure is the
 * caller's. Work's own fetch failing (a host that names a gateway its
 * sandboxes do not reach) answers false, and the base is uploaded as it is
 * where no gateway is served. The grant is revoked however this ends,
 * before it returns: nothing the caller does next can fetch with it. A
 * grant that could not be revoked fails the delivery, whatever the command
 * did ({@link CheckoutNotEndedError}): its caller is about to widen the
 * sandbox's network, run a setup, or hand the sandbox to an agent, and none
 * of those may happen while a token that reads the base may still be live.
 */
export async function fetchSandboxBase(
  input: BaseDelivery & { gateway: CheckoutGateway },
): Promise<boolean> {
  const { checkouts, url } = input.gateway;
  const timeoutSeconds =
    (input.checkout?.timeoutMinutes ?? DEFAULT_CHECKOUT_TIMEOUT_MINUTES) * 60;
  const issued = await checkouts.issue({
    tenantId: input.tenantId,
    projectId: input.projectId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    commit: input.base,
    // A little past the command: its last request may still be answered.
    ttlSeconds: timeoutSeconds + 60,
  });
  try {
    await withSpan(
      {
        tracer,
        name: "agent.session.workspace.checkout",
        attributes: {
          "catamorphic.tenant.id": input.tenantId,
          "catamorphic.project.id": input.projectId,
          ...(input.sessionId
            ? { "catamorphic.agent.session.id": input.sessionId }
            : {}),
          // Whether the Environment names the command, or Work's runs.
          "catamorphic.workspace.checkout.named": Boolean(input.checkout),
        },
      },
      () =>
        checkoutSandboxBase({
          provider: input.provider,
          sandboxId: input.sandboxId,
          projectDir: input.projectDir,
          base: input.base,
          checkout: {
            url: `${url.replace(/\/+$/, "")}/${issued.id}`,
            token: issued.token,
            command: input.checkout?.command ?? DEFAULT_CHECKOUT_COMMAND,
            timeoutSeconds,
          },
        }),
    );
    return true;
  } catch (error) {
    if (input.checkout) throw error;
    console.warn(
      "[catamorphic] A sandbox could not fetch its base from the gateway; uploading it instead",
      {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        projectId: input.projectId,
        reason: (error instanceof Error ? error.message : String(error))
          .slice(-500)
          .trim(),
      },
    );
    return false;
  } finally {
    // Whatever the command did, nothing fetches with its token again. A
    // revocation that fails is the delivery's failure: fail closed.
    await checkouts.revoke({ id: issued.id }).catch((cause: unknown) => {
      throw new CheckoutNotEndedError({ cause });
    });
  }
}

/**
 * Give a sandbox its base commit alone (ADRs 0257, 0353, 0366): fetched
 * from the gateway where one is served, else uploaded in parts from a
 * repository on this machine that holds the commit, which `holding` opens
 * only then. An Environment that names a checkout command is refused where
 * no gateway is served, and its command's failure is never replaced by an
 * upload. Answers how the base arrived. Its grant has ended by then, so a
 * caller may widen the sandbox's network next.
 */
export async function deliverSandboxBase(
  input: BaseDelivery & {
    /** Absent on a host that serves its sandboxes no gateway. */
    gateway?: CheckoutGateway;
    /** A repository on this machine that holds the base, for the upload. */
    holding: () => Promise<{ repoPath: string; dispose(): Promise<void> }>;
  },
): Promise<"fetched" | "uploaded"> {
  const { gateway } = input;
  if (!gateway && input.checkout) throw new Error(CHECKOUT_NEEDS_GATEWAY);
  if (gateway && (await fetchSandboxBase({ ...input, gateway })))
    return "fetched";
  const repo = await input.holding();
  try {
    await seedSandboxBase({
      provider: input.provider,
      sandboxId: input.sandboxId,
      projectDir: input.projectDir,
      repoPath: repo.repoPath,
      base: input.base,
    });
  } finally {
    await repo.dispose();
  }
  return "uploaded";
}
