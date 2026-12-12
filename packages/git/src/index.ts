export { type BareFileChange, commitFiles } from "./bare-commit.js";
export { CheckoutRemoteBackend } from "./checkout-remote-backend.js";
export { type FileReadOptions, readFileSnapshot } from "./file-reads.js";
export {
  type FollowOutcome,
  followRemoteBranch,
  remoteBranchTip,
  remoteDefaultBranch,
  remoteServesCommit,
} from "./follow.js";
export { FsBackend } from "./fs-backend.js";
export { FsOriginRepo, FsRemoteBackend } from "./fs-remote-backend.js";
export {
  OBJECT_MAX_BYTES,
  ObjectNotFoundError,
  ObjectTooLargeError,
} from "./git-objects.js";
export {
  fetchRemote,
  type LocalRepository,
  PushNotFastForwardError,
  push,
} from "./git-sync.js";
export { InMemoryObjectStore } from "./in-memory-object-store.js";
export { migrateWorkflowToProject } from "./migrate-workflow.js";
export {
  assertNativeGit,
  discoverLocalFolder,
  gitErrorText,
  hasLocalGit,
  initManagedRepository,
  type LocalFolder,
  markManagedRepository,
  type NativeGitAuth,
  NativeGitUnavailableError,
  nativeGit,
  refIfPresent,
} from "./native-git.js";
export { NativeProjectRepo } from "./native-project-repo.js";
export {
  assertPushAllowed,
  type CloneFromRemoteOptions,
  cloneFromRemote,
  fetchFromRemote,
  isManagedBranch,
  type PushedBranch,
  pushOwnBranch,
  pushToRemote,
  type RemoteOwnership,
  RemotePushRefusedError,
} from "./network.js";
export {
  type NetworkSyncResult,
  type NetworkSyncStatus,
  syncWithNetworkRemote,
} from "./network-sync.js";
export {
  ObjectOriginRepo,
  ObjectRemoteBackend,
  type ObjectRemoteBackendOpts,
  probeConditionalWrites,
} from "./object-remote-backend.js";
export type { ObjectStore, StoredEntry } from "./object-store.js";
export { PreconditionFailedError } from "./object-store.js";
export {
  COMPACTION_GRACE_MS,
  type OriginCompactionInput,
  type OriginCompactionReport,
  RETIRED_PACK_DELAY_MS,
} from "./origin-compaction.js";
export {
  DraftBusyError,
  type DraftChange,
  DraftContentChangedError,
  type DraftPublishResult,
  DraftRefNotAllowedError,
  DraftsUnsupportedError,
  DraftUnresolvedError,
  InvalidBaseError,
  NoDraftError,
  OriginDraftRepo,
  type ProjectDraft,
  refreshPublished,
} from "./origin-draft.js";
export {
  DraftBinaryResolutionError,
  DraftIgnoredPathError,
  DraftPathError,
  GitObjectCache,
  isPublishedCommit,
} from "./origin-objects.js";
export {
  ensurePersonalFilesExcluded,
  isPersonalFile,
} from "./personal-files.js";
export {
  type BareRepository,
  CheckpointMovedError,
  CommitNotPublishedError,
  PROGRAM_READER_ID,
  PROJECT_GITIGNORE,
  ProjectManager,
  type PublishedCommit,
  SESSION_CHECKPOINT_REF,
  type SessionRepository,
} from "./project-manager.js";
export { RefMovedError } from "./ref-moved-error.js";
export {
  assertValidRefName,
  InvalidRefNameError,
  isValidRefName,
} from "./ref-names.js";
export { makeScratch, prepareScratchRoot, scratchRoot } from "./scratch.js";
export {
  checkpointWork,
  isSessionBranchName,
  parseCheckpointMessage,
  readSessionWork,
  type SessionWork,
  sessionBranchName,
} from "./session-checkpoint.js";
export type {
  BranchInfo,
  CloneSource,
  CommitInfo,
  ConflictEntry,
  DiffEntry,
  DraftSupport,
  FileChange,
  GitCredentials,
  InitProjectOptions,
  MergeResult,
  OriginOptions,
  OriginRepo,
  ProjectPathResolver,
  ProjectRepo,
  RemoteBackend,
  RepoStatus,
  StorageBackend,
} from "./types.js";
export {
  advertiseCheckout,
  CHECKOUT_BRANCH,
  type CheckoutSource,
  openCheckoutSource,
  serveCheckout,
} from "./workspace-checkout.js";
export {
  type BaseHistory,
  type BaseMoveOutcome,
  borrowFromMirror,
  buildSeedPack,
  copyFromMirror,
  isCommitId,
  mirrorChangedFiles,
  mirrorPins,
  moveCheckoutBase,
  parseWorkspaceRef,
  pinInMirror,
  type SeedPack,
  seedPackInstallScript,
  shellQuote,
  unpinMirrorRef,
  type WorkspaceBase,
} from "./workspace-mirror.js";
export {
  assertHeldCommit,
  assertSavedPath,
  assertSavedTree,
  parseSavedChanges,
  ReceivedPack,
  type SavedChange,
  savedDraftChanges,
  WorkspaceSaveError,
  writeSavedChanges,
} from "./workspace-save.js";
