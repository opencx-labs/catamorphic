import {
  AccessDeniedError,
  EVERY_ARTIFACT,
  hasProjectPermission,
  identityCovers,
  identityMayUseEnvironment,
} from "@catamorphic/core";
import { z } from "zod";
import { verifiedUserIdForEmail } from "../auth/work-auth.js";
import { SERVER_TENANT_ID, type WorkServer } from "../server.js";
import type { RoutineMember } from "./controls.js";

const slackPerson = z.object({
  team: z.string().regex(/^T[A-Z0-9]{1,31}$/),
  user: z.string().regex(/^[UW][A-Z0-9]{1,31}$/),
  email: z.email(),
});

/**
 * The host verifies the installation and fetches the sender's own profile.
 * Resolve that profile against an existing Work membership, pinning future
 * requests to the same Work account even if an email is reassigned.
 */
export async function resolveSlackMember({
  server,
  projectId,
  person,
  linkedUserId,
}: {
  server: WorkServer;
  projectId: string;
  person: z.infer<typeof slackPerson>;
  linkedUserId?: string;
}): Promise<RoutineMember> {
  try {
    const { email } = slackPerson.parse(person);
    const userId = await verifiedUserIdForEmail({
      auth: server.workAuth,
      email,
    });
    if (
      !userId ||
      (linkedUserId !== undefined && userId !== linkedUserId) ||
      (await server.isGuest(userId)) ||
      !(await server.accounts.isActive(userId))
    )
      throw new AccessDeniedError();

    const { core } = server.catamorphic;
    const address = {
      tenantId: SERVER_TENANT_ID,
      projectId,
      externalUserId: userId,
    };
    // Refresh can reconcile directory roles. Only Work members may enter
    // this path, and only their grants *after* the refresh count.
    if (
      !(await core.memberships.identityFor(address)) ||
      (await server.accounts.refreshStanding({ userId, force: true })) !==
        "active"
    )
      throw new AccessDeniedError();
    const identity = await core.memberships.identityFor(address);
    const workflow = {
      kind: "workflow",
      projectId,
      name: EVERY_ARTIFACT,
    } as const;
    if (
      !identity?.scope ||
      !identityCovers(identity, workflow) ||
      !hasProjectPermission(identity, projectId, "private-state:write")
    )
      throw new AccessDeniedError();
    const policy = await core.projectEnvironments.list({ identity, projectId });
    const environment = policy.defaultEnvironment;
    if (
      policy.invalid ||
      !environment ||
      !policy.environments[environment]?.workloads.includes("workflow") ||
      !identityMayUseEnvironment(identity, projectId, environment)
    )
      throw new AccessDeniedError();
    return {
      projectId,
      identity: {
        tenantId: SERVER_TENANT_ID,
        externalUserId: userId,
        scope: [workflow],
        executionScope: [{ projectId, name: environment }],
        projectPermissions: [{ projectId, permission: "private-state:write" }],
      },
    };
  } catch {
    // Neither private directory details nor account existence cross into Slack.
    throw new AccessDeniedError();
  }
}
