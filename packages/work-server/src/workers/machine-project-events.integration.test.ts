import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Identity, WorkerNodesService } from "@catamorphic/core";
import { expect, it } from "vitest";
import { z } from "zod";
import { workAuthorityId } from "../cluster.js";
import type {
  DesiredMachine,
  MachineEvent,
  MachinesHook,
} from "../machines/contract.js";
import {
  createWorkServer,
  SERVER_TENANT_ID,
  type WorkServer,
} from "../server.js";
import { createTestDatabase, testServerOptions } from "../test-support.js";
import { MachineStore } from "./machine-store.js";

const PUBLIC = "https://machine-project.example.test";
const OPERATOR_SECRET = "machine-project-operator-secret-for-tests";
const Recorded = z.object({ name: z.string(), project: z.string().nullable() });

/**
 * A machine names the project that accounts for it (ADR 0364): a person's
 * machine is for the person alone, yet its events reach the project whose
 * role it serves, so that project's workflows can bind them. The projects
 * in `for` still receive them, each project once.
 */
it.skipIf(!process.env.DATABASE_URL)(
  "records a machine's events for the project it names and the projects it is for, each once",
  async () => {
    const dir = await fs.mkdtemp(
      path.join(os.tmpdir(), "work-machine-project-"),
    );
    const database = await createTestDatabase("work_machine_project");
    let server: WorkServer | undefined;
    let planned: DesiredMachine[] = [];
    const heard: MachineEvent[] = [];
    const hook: MachinesHook = {
      plan: async () => planned,
      create: async ({ name }) => ({ ref: `vm-${name}` }),
      destroy: async () => ({ done: true }),
      onEvent: (event) => {
        heard.push(event);
      },
    };
    try {
      server = await createWorkServer({
        ...testServerOptions({
          dataDir: path.join(dir, "control-plane"),
          publicBases: [PUBLIC],
          env: {
            DATABASE_URL: database.url,
            WORK_SECRET: "machine-project-secret-with-at-least-32-chars",
            WORK_VAULT_KEY: Buffer.alloc(32, 5).toString("base64"),
            WORK_OPERATOR_SECRET: OPERATOR_SECRET,
            WORK_CONTROL_PLANE_WORKLOADS: "workflow",
            WORK_FAKE_AGENT: "1",
            PATH: process.env.PATH,
          },
        }),
        hooks: { machines: hook },
      });
      const live = server;
      const { core } = live.catamorphic;
      const owner: Identity = {
        tenantId: SERVER_TENANT_ID,
        externalUserId: "machine-project-test",
      };
      const engineering = await core.projects.create(owner, {
        name: "Engineering",
      });
      const reviews = await core.projects.create(owner, { name: "Reviews" });
      const pass = async () => {
        const response = await live.operatorApp.inject({
          method: "POST",
          url: "/_work/operator/machines/plan",
          headers: { authorization: `Bearer ${OPERATOR_SECRET}` },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      const recorded = async (projectId: string) =>
        (
          await core.db
            .selectFrom("project_events")
            .select(["kind", "payload"])
            .where("project_id", "=", projectId)
            .where("source", "=", "machines")
            .orderBy("sequence")
            .execute()
        ).map((row) => ({
          kind: row.kind,
          ...Recorded.parse(row.payload),
        }));

      planned = [
        // A person's machine: for Ada alone, accounted to Engineering.
        {
          name: "desk-ada",
          for: [{ user: "ada" }],
          project: engineering.id,
          reason: "Ada's machine",
        },
        // A review machine names the project it is for: recorded once.
        {
          name: "pr-7",
          for: [{ project: reviews.id, key: "pr-7" }],
          project: reviews.id,
        },
        // Accounted to one project and for another: both hear it.
        {
          name: "shared-1",
          for: [{ user: "grace" }, { project: reviews.id }],
          project: engineering.id,
        },
      ];
      const summary = await pass();
      expect([...summary.created].sort()).toEqual([
        "desk-ada",
        "pr-7",
        "shared-1",
      ]);

      expect(await recorded(engineering.id)).toEqual([
        { kind: "machine.created", name: "desk-ada", project: engineering.id },
        { kind: "machine.created", name: "shared-1", project: engineering.id },
      ]);
      expect(await recorded(reviews.id)).toEqual([
        { kind: "machine.created", name: "pr-7", project: reviews.id },
        { kind: "machine.created", name: "shared-1", project: engineering.id },
      ]);
      // The host hears each event once, with the project.
      expect(
        heard.map((event) => [
          event.kind,
          event.machine.name,
          event.machine.project,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["machine.created", "desk-ada", engineering.id],
          ["machine.created", "pr-7", reviews.id],
          ["machine.created", "shared-1", engineering.id],
        ]),
      );
      expect(heard).toHaveLength(3);

      // A new project alone is stored as it is: it grants nobody access, so
      // nothing is reset and the machine is not made again.
      planned = planned.map((machine) =>
        machine.name === "desk-ada"
          ? { ...machine, project: reviews.id }
          : machine,
      );
      const moved = await pass();
      expect(moved).toMatchObject({ created: [], reset: [] });
      expect(moved.updated).toEqual(["desk-ada"]);
      const store = new MachineStore({
        db: core.db,
        nodes: new WorkerNodesService(core.db),
        tenantId: SERVER_TENANT_ID,
        authorityId: workAuthorityId(PUBLIC),
        enrollmentSecret: randomBytes(32).toString("base64url"),
      });
      const facts = (await store.records()).map((record) => record.facts);
      expect(
        facts.find((machine) => machine.name === "desk-ada"),
      ).toMatchObject({
        project: reviews.id,
        for: [{ user: "ada" }],
        state: "starting",
      });
    } finally {
      await server?.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
      await database.drop();
    }
  },
  180_000,
);
