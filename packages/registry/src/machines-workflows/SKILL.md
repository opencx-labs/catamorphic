---
name: machines-workflows
description: Run the infrastructure verbs through project-owned Work workflows.
---

# Manage machines from workflows

Use an administrator-only project and enable its infrastructure workflows
as the project owner. These runs carry a one-time worker enrollment code.
Keep their input and output out of logs.

Pass `workflowMachines` your SDK client, the project ID, and the name and
enablement ID for each verb. Each automation must be owned by the project
(`owner: { type: "project" }`), and the client must be allowed to start it
(ADR 0370): either the host's own identity with no scope (`forUser` without
`scope`), or a scoped one that reaches each workflow and holds
`automations:write` in the project. A client that only reaches the
workflows is refused, and the machine plan then creates and destroys
nothing. Optional `lifecycle` names
both the stop and start workflows. Bind their inputs to the corresponding
`MachinesHook` request and return its result at the final boundary. Each
run must issue idempotent infrastructure operations. Pass the enrollment
idempotency key directly to the cloud when creating a machine. When a
workflow answers pending, Work's next call can enroll the next attempt.
Keep these workflows on control-plane capacity so they can run even
when all worker machines are offline.
