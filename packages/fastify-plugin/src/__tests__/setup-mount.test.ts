import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { catamorphicPlugin } from "../plugin.js";

/**
 * A mount whose callers are the host's setup identity (ADR 0370) serves
 * only the routes that opt in. This list is that decision: a route joins
 * it by saying `config: { setup: true }`, and by being added here.
 */
const SERVED_TO_SETUP = [
  "DELETE /api/projects/:projectId/secrets/:name",
  "GET /api/projects",
  "GET /api/projects/:projectId",
  "GET /api/projects/:projectId/environment-caches",
  "GET /api/projects/:projectId/environments",
  "GET /api/projects/:projectId/published-revisions",
  "GET /api/projects/:projectId/secrets",
  "GET /api/projects/:projectId/webhooks",
  "GET /api/projects/:projectId/workflow-enablements",
  "GET /api/projects/:projectId/workflow-enablements/:enablementId",
  "GET /api/runs/:runId",
  "GET /api/trigger-kinds",
  "POST /api/projects/:projectId/webhooks/:name/rotate",
  "POST /api/projects/:projectId/workflow-enablement-preview",
  "POST /api/projects/:projectId/workflow-enablements",
  "POST /api/projects/:projectId/workflow-enablements/:enablementId/disable",
  "POST /api/projects/:projectId/workflow-enablements/:enablementId/reenable",
  "POST /api/projects/:projectId/workflow-enablements/:enablementId/runs",
  "POST /api/projects/:projectId/workflow-enablements/:enablementId/update-deployment",
  "PUT /api/projects/:projectId/secrets/:name",
];

/** The methods the API's routes answer. */
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function mount(args: { signedIn: boolean }) {
  const app = Fastify();
  apps.push(app);
  const routes: Array<{
    route: string;
    method: (typeof METHODS)[number];
    /** The route's URL with its parameters filled in. */
    url: string;
    setup: boolean;
    public: boolean;
  }> = [];
  app.addHook("onRoute", (route) => {
    for (const name of [route.method].flat()) {
      const method = METHODS.find((known) => known === name);
      if (method)
        routes.push({
          route: `${method} ${route.url}`,
          method,
          url: route.url.replace(/:[A-Za-z]+/g, "x").replace("*", "x"),
          setup: route.config?.setup === true,
          public: route.config?.public === true,
        });
    }
  });
  await app.register(catamorphicPlugin, {
    callers: "setup",
    identity: () =>
      args.signedIn ? { tenantId: "tenant", externalUserId: "setup" } : null,
    prefix: "/api",
  });
  await app.ready();
  return { app, routes };
}

describe("a mount for the host's setup identity (ADR 0370)", () => {
  it("serves exactly the routes that opted in", async () => {
    const { routes } = await mount({ signedIn: true });
    expect(
      routes
        .filter((route) => route.setup)
        .map((route) => route.route)
        .sort(),
    ).toEqual(SERVED_TO_SETUP);
    // Nothing anonymous is served to setup.
    expect(routes.filter((route) => route.setup && route.public)).toEqual([]);
  });

  it("answers every other route with where it is served", async () => {
    const { app, routes } = await mount({ signedIn: true });
    const closed = routes.filter((route) => !route.setup);
    expect(closed.length).toBeGreaterThan(100);
    for (const { route, method, url } of closed) {
      const response = await app.inject({ method, url });
      expect(response.statusCode, route).toBe(404);
      expect(response.json(), route).toEqual({
        error:
          "This route is not served to the setup identity. Call it on the API members sign in to, as a member.",
        code: "not_served",
        retryable: false,
      });
    }
  });

  it("answers a path the API does not have like a route it does not serve", async () => {
    const unknown = [
      { method: "GET", url: "/api/no-such-route" },
      { method: "POST", url: "/api/projects/x/no-such-route" },
      // A path that exists, by a method it does not answer.
      { method: "DELETE", url: "/api/projects" },
    ] as const;
    const signedIn = await mount({ signedIn: true });
    for (const request of unknown) {
      const response = await signedIn.app.inject(request);
      expect(response.statusCode, request.url).toBe(404);
      expect(response.json(), request.url).toMatchObject({
        code: "not_served",
      });
    }
    const anonymous = await mount({ signedIn: false });
    for (const request of unknown) {
      const response = await anonymous.app.inject(request);
      expect(response.statusCode, request.url).toBe(401);
    }
    // Outside the mount's prefix the host's own answer stands.
    const outside = await signedIn.app.inject({ method: "GET", url: "/else" });
    expect(outside.statusCode).toBe(404);
    expect(outside.json()).not.toHaveProperty("code");
  });

  it("has no anonymous route: every call without its credential is 401", async () => {
    const { app, routes } = await mount({ signedIn: false });
    expect(routes.some((route) => route.public)).toBe(true);
    for (const { route, method, url } of routes) {
      const response = await app.inject({ method, url });
      expect(response.statusCode, route).toBe(401);
    }
  });
});
