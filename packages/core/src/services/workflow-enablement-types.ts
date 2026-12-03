import type { ConnectionPrincipalKind } from "./connection-types.js";

/**
 * `suspended` is Work's: the last check of the automation answered a typed
 * denial, every later check asks again, and one that passes makes it
 * `active` (ADR 0368). `disabled` is a person's: nothing checks it and
 * only a person turns it back on.
 */
export type WorkflowEnablementStatus = "active" | "suspended" | "disabled";

/**
 * Who an enablement acts for (ADR 0156, 0158): one member, with what they
 * hold of the workflow's declared permissions, or the project itself,
 * running as the project principal with the connections and permissions
 * consented to when it was turned on.
 */
export type WorkflowEnablementOwner =
  | { type: "member"; externalUserId: string }
  | { type: "project" };

/**
 * A project store path a workflow reads or writes (ADR 0335): one
 * document, or a folder (ending in `/`) and everything under it.
 */
export interface WorkflowEnablementDocument {
  path: string;
  access: "read" | "write";
}

export interface WorkflowEnablementConnection {
  alias: string;
  connectionId: string;
  providerKind: string;
  principalKind: ConnectionPrincipalKind;
  capabilities: string[];
}

export interface WorkflowEnablementTrigger {
  id: string;
  definitionId: string;
  /** The host kind that fires it. */
  kind: string;
  config: unknown;
  /** The project trigger kind the workflow bound (ADR 0171). */
  projectKind?: string;
  status: "active" | "paused";
}

export interface WorkflowEnablement {
  id: string;
  projectId: string;
  workflowName: string;
  deploymentArtifactId: string;
  commitSha: string;
  remoteBranch: string;
  environment: string;
  owner: WorkflowEnablementOwner;
  connections: WorkflowEnablementConnection[];
  capabilities: string[];
  /** The project permissions the workflow declares, as consented to. */
  permissions: string[];
  /**
   * The store paths the workflow declares, as consented to (ADR 0335): a
   * project automation's runs reach exactly these.
   */
  documents: WorkflowEnablementDocument[];
  consentDigest: string;
  status: WorkflowEnablementStatus;
  suspensionReason: string | null;
  updateAvailable: boolean;
  /**
   * Whether it moves to each newly published revision of its branch whose
   * workflow builds and whose authority is unchanged (ADR 0330).
   */
  follow: boolean;
  temporary: boolean;
  expiresAt: string | null;
  revision: number;
  triggers: WorkflowEnablementTrigger[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowEnablementPreview {
  projectId: string;
  workflowName: string;
  deploymentArtifactId: string;
  deploymentArtifactDigest: string;
  commitSha: string;
  remoteBranch: string;
  environment: string;
  owner: WorkflowEnablementOwner;
  connections: WorkflowEnablementConnection[];
  capabilities: string[];
  /** The project permissions the workflow declares (ADR 0158). */
  permissions: string[];
  /** The store paths the workflow declares (ADR 0335). */
  documents: WorkflowEnablementDocument[];
  consentDigest: string;
  /**
   * The consent digest without the code, with triggers and secret names
   * (ADR 0330): what following compares.
   */
  authorityDigest: string;
  triggerCount: number;
  triggers: Array<{ kind: string; config: unknown; projectKind?: string }>;
  connectionLabels: Record<string, string>;
}

/**
 * Why Work suspended an automation (ADR 0368): the typed answer of the
 * check that failed. A failure that is none of these suspends nothing.
 */
export type WorkflowEnablementSuspensionReason =
  | "member_removed"
  | "workflow_denied"
  /** Its owner's roles do not grant the Environment. */
  | "environment_denied"
  /** The published project does not declare the Environment. */
  | "environment_not_found"
  /** The Environment cannot run the workflow, for the reasons it gave. */
  | "environment_incompatible"
  | "environment_policy_invalid"
  | "connection_unavailable"
  | "connection_permission_denied"
  | "connection_capability_changed"
  | "permission_revoked"
  | "expired";

export interface RevalidatedWorkflowEnablement {
  enablement: WorkflowEnablement;
  ownerIdentity: import("../identity.js").Identity;
}

/**
 * What following one published revision did to one enablement (ADR 0330):
 * it moved; it stayed because the revision needs new consent or its owner
 * is unavailable; it skipped a revision whose workflow does not build; it
 * will try again after a failure that may clear; or there was nothing to
 * do (not following, already there or past it).
 */
export type WorkflowEnablementFollowOutcome =
  | { kind: "moved"; enablementId: string; commitSha: string }
  | { kind: "needs_consent"; enablementId: string; reason: string }
  | { kind: "skipped"; enablementId: string; reason: string }
  /** A failure that may clear (database, network, capacity): try again. */
  | { kind: "retry"; enablementId: string; reason: string }
  | { kind: "unchanged"; enablementId: string };
