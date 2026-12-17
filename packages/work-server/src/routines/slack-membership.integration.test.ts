import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AccessDeniedError } from "@catamorphic/core";
import { expect, it, type TestContext } from "vitest";
import { createWorkServer, SERVER_TENANT_ID } from "../server.js";
import { FakeDirectory, testServerOptions } from "../test-support.js";
import { resolveSlackMember } from "./slack-membership.js";

const person = { team: "TWORK", user: "UMEMBER", email: "user@example.test" };
const denial = new AccessDeniedError();

async function setup({ onTestFinished }: TestContext, guest = false) {
  const directory = new FakeDirectory();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-slack-member-"));
  const secret = "test-slack-member-local-operator-secret";
  const options = testServerOptions({
    dataDir: root,
    env: { WORK_OPERATOR_SECRET: secret, PATH: process.env.PATH },
  });
  // Use the test sign-in provider as the guest provider for this deployment.
  // No hosted IdP, directory or Slack requests are needed.
  if (guest)
    options.config.auth = {
      providers: [
        {
          id: directory.providerId,
          kind: "oidc",
          label: "Guest",
          audience: "guests",
          discoveryUrl:
            "https://guest.example.test/.well-known/openid-configuration",
          clientId: "guest",
          clientSecret: "test-only",
        },
      ],
    };
  const server = await createWorkServer({
    ...options,
    hooks: { directories: [directory] },
  });
  onTestFinished(async () => {
    await server.shutdown();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const role = {
    version: 1,
    name: "Engineer",
    workflows: ["*"],
    environments: ["default"],
    permissions: ["private-state:write"],
  };
  const response = await server.operatorApp.inject({
    method: "POST",
    url: "/_work/operator/projects",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
    payload: JSON.stringify({
      name: "Private checks",
      roles: [
        { slug: "engineer", definition: role },
        {
          slug: "reader",
          definition: { ...role, permissions: ["private-state:read"] },
        },
        {
          slug: "restricted",
          definition: { ...role, workflows: ["oneCheck"] },
        },
        {
          slug: "elsewhere",
          definition: { ...role, environments: ["another"] },
        },
      ],
      admission: { mode: "invitation_only", defaultRole: "engineer" },
    }),
  });
  expect(response.statusCode, response.body).toBe(201);
  const projectId = response.json<{ project: { id: string } }>().project.id;
  const user = await server.workAuth.createLocalUser({
    username: "operator",
    name: "Operator",
    email: person.email,
    password: "local-test-only",
  });
  const membership = {
    identity: {
      tenantId: SERVER_TENANT_ID,
      externalUserId: "work-setup-agent",
    },
    projectId,
  };
  const grant = (role: string, externalUserId = user.id) =>
    server.catamorphic.core.memberships.grant({
      ...membership,
      externalUserId,
      roles: [role],
    });
  const request = { server, projectId, person };
  return { server, request, user, directory, grant };
}

it("resolves only the current verified member and never grants a role to a Slack sender", async (ctx) => {
  const { server, request, user, grant, directory } = await setup(ctx);
  const resolve = () => resolveSlackMember(request);
  await expect(resolve()).rejects.toEqual(denial);
  expect(
    await server.catamorphic.core.memberships.identityFor({
      tenantId: SERVER_TENANT_ID,
      projectId: request.projectId,
      externalUserId: user.id,
    }),
  ).toBeNull();
  await grant("engineer");
  const linked = { ...request, linkedUserId: user.id };
  expect(await resolveSlackMember(linked)).toMatchObject({
    projectId: request.projectId,
    identity: { externalUserId: user.id, tenantId: SERVER_TENANT_ID },
  });
  await expect(
    resolveSlackMember({ ...request, linkedUserId: "different-account" }),
  ).rejects.toEqual(denial);
  await expect(
    resolveSlackMember({
      ...request,
      person: { ...person, email: "missing@example.test" },
    }),
  ).rejects.toEqual(denial);
  const unverified = await server.workAuth.createLocalUser({
    username: "other",
    name: "Other",
    password: "other-test-password",
  });
  await grant("engineer", unverified.id);
  await expect(
    resolveSlackMember({
      ...request,
      person: { ...person, email: unverified.email },
    }),
  ).rejects.toEqual(denial);
  for (const role of ["reader", "restricted", "elsewhere"]) {
    await grant(role);
    await expect(resolve()).rejects.toEqual(denial);
  }
  await grant("engineer");
  expect((await resolve()).identity.externalUserId).toBe(user.id);
  directory.unavailable = true;
  await expect(resolve()).rejects.toEqual(denial);
  directory.unavailable = false;
  directory.accounts.set(user.id, { active: false, reason: "suspended" });
  await expect(resolve()).rejects.toEqual(denial);
  expect(await server.accounts.isActive(user.id)).toBe(false);
}, 60_000);

it("rejects a verified guest even with an existing project grant", async (ctx) => {
  const { server, user, request, grant } = await setup(ctx, true);
  await grant("engineer");
  expect(user.emailVerified).toBe(true);
  expect(await server.isGuest(user.id)).toBe(true);
  await expect(resolveSlackMember(request)).rejects.toEqual(denial);
}, 60_000);
