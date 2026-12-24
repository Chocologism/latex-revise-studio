export type HunkStatus = 'pending' | 'accepted' | 'reverted'

export type ConcreteRunnerMode = 'orca-bot' | 'claude' | 'codex'

export type RunnerMode = 'auto' | ConcreteRunnerMode | 'none'

export type LanguageSetting = 'auto' | 'en' | 'zh-CN'

export type LatexEngineSetting = 'auto' | 'pdflatex' | 'xelatex' | 'lualatex'

export type BoundLocalFolder = {
  path: string
  kind: 'paper' | 'scan-root'
  addedAt: number
}

export type NonGitFolderHint = {
  path: string
  name: string
  mainTex: string
  texCount: number
}

export type EnvCheckItem = {
  id: string
  label: string
  ok: boolean
  optional?: boolean
  detail?: string
  installHint?: string
}

export type EnvDoctorReport = {
  checkedAt: number
  resolvedAiEngine: ConcreteRunnerMode | 'none'
  availableBotsCount: number
  hasPymupdf: boolean
  items: EnvCheckItem[]
}

export type CacheStats = {
  cacheDir: string
  totalBytes: number
  repoCount: number
  fileCount: number
}

export type BaseRefMode = 'merge-base' | 'last-pass' | 'default-branch' | 'changelog' | 'custom'

export type BranchCheckpoint = {
  tag: string
  passNumber: number
  commit: string
  shortCommit: string
  label: string
  createdAt: string
  kind?: 'local' | 'cloud-sync'
  actorsSummary?: Array<{
    actorKind: ProvenanceActorKind
    actorName: string
    count: number
  }>
}

export type ProvenanceActorKind = 'cloud-collaborator' | 'ai-bot' | 'local-author' | 'merged'

export type ProvenanceEntry = {
  entryId: string
  file: string
  actorKind: ProvenanceActorKind
  actorName: string
  actorColor?: string
  summary?: string
  oldSnippet?: string
  newSnippet: string
  lineHint?: number
  timestamp: number
  milestoneTag?: string
  autoAbsorbed?: boolean
}

export type LiveCollaboratorCursor = {
  clientId: string
  userId: string
  name: string
  email?: string
  color: string
  file?: string
  docId?: string
  /** 1-based line number */
  row?: number
  /** 0-based column */
  column?: number
  connected: boolean
  lastActiveAt: number
  isSelf?: boolean
}

export type LiveDirectionKind = 'local-to-cloud' | 'cloud-to-local' | 'bidirectional-conflict'

export type ThreeWaySegKind = 'equal' | 'cloud-edit' | 'local-edit' | 'conflict'

export type ThreeWayDiffSegment = {
  kind: ThreeWaySegKind
  baseText: string
  cloudText: string
  localText: string
}

export type ThreeWayDiffStats = {
  cloudOnlyCount: number
  localOnlyCount: number
  trueConflictCount: number
}

export type LiveCloudDocSummary = {
  file: string
  remotePath: string
  docId: string
  version: number
  lineCount: number
  lastEditedBy?: string
  lastEditedColor?: string
  lastEditedAt?: number
}

export type LiveCloudState = {
  connected: boolean
  connecting?: boolean
  projectUrl?: string
  platformLabel?: string
  lastEventAt?: number
  error?: string
  /** When false (default), incoming cloud edits remain visible as purple `🟣 云端新改` diffs until synced manually */
  autoAbsorbEnabled?: boolean
  collaborators: LiveCollaboratorCursor[]
  docs: LiveCloudDocSummary[]
  recentCloudEdits: ProvenanceEntry[]
}

export type FullManuscriptComparePayload = {
  ok: boolean
  file: string
  availableFiles: string[]
  leftTitle: string
  rightTitle: string
  isLiveCloud: boolean
  isOfflineCloudSnapshot?: boolean
  offlineCloudSnapshotAt?: string
  isReadOnly: boolean
  leftText: string
  rightText: string
  /** Synced 3-way common ancestor text when `isLiveCloud` is true */
  baseText?: string
  collaborators: LiveCollaboratorCursor[]
  recentCloudEdits: ProvenanceEntry[]
  error?: string
}

export type HunkSourceKind = 'changelog' | 'studio-ai' | 'git-commit' | 'free-edit' | 'untracked'

export type FeedbackOrigin = 'changelog' | 'changelog-delta' | 'studio-ai' | 'git-commit'

export type AppliedAiNote = {
  jobId: string
  comment: string
  rationale: string
  runner: ConcreteRunnerMode
  appliedAt: number
}

export type ChangelogBindingRecord = {
  path: string
  kind: 'file' | 'dir'
  boundAt: number
}

export type ChangelogLoadedFileInfo = {
  name: string
  path: string
  iterationTag?: string
  itemCount: number
}

export type ChangelogSourceSummary = {
  mode: 'bound' | 'repo-standard' | 'none'
  bindingPath: string | null
  bindingKind?: 'file' | 'dir'
  loadedFiles: ChangelogLoadedFileInfo[]
  latestDraftCommit?: string | null
  error?: string
}

export type JobKind = 'hunk' | 'image' | 'global' | 'batch'

export type AvailableBot = {
  id: string
  name: string
  agent?: string
  specialty?: string
  paused?: boolean
  serverOn?: string
  serverName?: string
}

export type WordDiffSegment = {
  kind: 'equal' | 'del' | 'add'
  text: string
}

export type FeedbackMeta = {
  id: string
  author: string
  source: string
  status: string
  rationale: string
  needsDecision: boolean
  decisionTag?: string
  decisionDetail?: string
  defaultHandling?: string
  overrideHint?: string
  verifyWithAdvisor?: string
  /** Layer provenance for 3-tier rationale fusion */
  origin?: FeedbackOrigin
  iterationTag?: string
  commitSha?: string
  commitDate?: string
  userInstruction?: string
  /** True when historical decision details are retained for reference after closure */
  decisionResolved?: boolean
}

export type ProposalCandidate = {
  jobId: string
  hunkId: string
  comment: string
  runner: ConcreteRunnerMode
  structuralMode: boolean
  proposedText: string
  /** Hash of the hunk text this proposal was generated against; blocks applying stale proposals after external edits */
  baseTextHash?: string
  rationale: string
  warnings: string[]
  createdAt: number
  appliedAt?: number
  discarded?: boolean
}

export type RefinementJobStatus = 'queued' | 'running' | 'ready' | 'applied' | 'failed' | 'cancelled'

export type RefinementJob = {
  jobId: string
  worktreePath: string
  hunkId: string
  file: string
  comment: string
  runner: ConcreteRunnerMode
  structuralMode: boolean
  /** Hash of the hunk text when this job was enqueued (guards against stale proposal apply) */
  baseTextHash?: string
  status: RefinementJobStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
  error?: string
  proposal?: ProposalCandidate
  botChatSubject?: string
  botChatId?: string
  botChatBotId?: string
  proposalPath?: string
  replyRunId?: string
  /** Extended job kinds for Phase 2/3 (defaults to 'hunk' when omitted) */
  kind?: JobKind
  snapshotId?: string
  snapshotRef?: string
  targetHunkIds?: string[]
  targetImageFiles?: string[]
  deltaSummary?: string
}

export type ReviewHunk = {
  hunkId: string
  file: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  oldText: string
  newText: string
  contextBefore: string
  contextAfter: string
  wordDiff: WordDiffSegment[]
  status: HunkStatus
  feedbackItems: FeedbackMeta[]
  needsDecision: boolean
  draftComment: string
  latestJobId?: string
  latestProposal?: ProposalCandidate
  botChatId?: string
  botChatBotId?: string
  pdfPageHint?: number
  /** Provenance & zero-omission change tracking */
  sourceKind?: HunkSourceKind
  hasUncommittedChanges?: boolean
  appliedAiNotes?: AppliedAiNote[]
  isNewFile?: boolean
  isDeletedFile?: boolean
  contentHash?: string
  /** Set true when a previously accepted hunk was edited externally and auto-reopened for review */
  reopenedAfterEdit?: boolean
  /** Exact hunk text last accepted by the user, enabling post-accept incremental diff */
  acceptedText?: string
  acceptedAt?: number
  acceptedCommit?: string
  /** Fallback previous-commit text for legacy reopened hunks that predate acceptedText capture */
  priorRevisionText?: string
  priorRevisionLabel?: string
  /** Precomputed word diff from acceptedText (or priorRevisionText) to current newText */
  incrementalWordDiff?: WordDiffSegment[]
  /** v1.0 Live 3-way direction & 4-actor provenance */
  liveDirection?: LiveDirectionKind
  /** Synced 3-way common ancestor text for distinguishing cloud-new edits from local edits */
  baseText?: string
  threeWayDiff?: ThreeWayDiffSegment[]
  threeWayStats?: ThreeWayDiffStats
  actorKind?: ProvenanceActorKind
  actorName?: string
  actorColor?: string
  actorSummary?: string
  actorTimestamp?: number
  nearbyCollaborators?: LiveCollaboratorCursor[]
  /** True when sentence-level sub-alignment was applied to a long paragraph */
  sentenceAligned?: boolean
}

export type TexImageRef = {
  file: string
  line: number
  snippet: string
}

export type ReviewImageChange = {
  imageId: string
  file: string
  oldFile?: string
  changeKind: 'added' | 'modified' | 'deleted' | 'renamed'
  format: string
  isUntracked?: boolean
  oldSizeBytes?: number
  newSizeBytes?: number
  texRefs: TexImageRef[]
  status: HunkStatus
  feedbackItems?: FeedbackMeta[]
  needsDecision?: boolean
  hasUncommittedChanges?: boolean
  contentHash?: string
  /** SHA-1 of the current worktree image file (invariant across comparison baseline switches) */
  newFileHash?: string
  reopenedAfterEdit?: boolean
  draftComment: string
  latestJobId?: string
  botChatId?: string
  botChatBotId?: string
}

export type ImageCompareAssets = {
  ok: boolean
  imageId: string
  file: string
  format: string
  oldDataUrl?: string | null
  newDataUrl?: string | null
  diffDataUrl?: string | null
  /** Raw PDF bytes (base64) for client-side PDF.js rendering when PyMuPDF is not installed */
  oldPdfBase64?: string | null
  newPdfBase64?: string | null
  /** True when pixel diff should be computed in-browser via Canvas (zero PyMuPDF fallback) */
  clientDiffRequired?: boolean
  oldWidth?: number
  oldHeight?: number
  newWidth?: number
  newHeight?: number
  oldPages?: number
  newPages?: number
  diffPercent?: number
  error?: string
}

export type OtherFileChange = {
  file: string
  oldFile?: string
  changeKind: 'added' | 'modified' | 'deleted' | 'renamed'
  isUntracked?: boolean
  sizeBytes?: number
}

export type PaperBranchInfo = {
  name: string
  ref: string
  isDefault: boolean
  isCurrent: boolean
  headCommit: string
  worktreePath: string | null
  workspaceId: string | null
  isMainWorktree: boolean
  isDirty: boolean
  dirtyCount?: number
  aheadCount?: number
  behindCount?: number
  reviewFilePath?: string | null
  totalHunks?: number
  acceptedHunks?: number
  revertedHunks?: number
  imageCount?: number
  runningJobs?: number
  readyProposals?: number
}

export type PaperRepoSummary = {
  repoRoot: string
  paperSlug: string
  defaultBranch: string
  revisionsDir: string | null
  mainTex: string
  branches: PaperBranchInfo[]
  remoteProjectUrl?: string | null
  remotePlatform?: string | null
  remoteEnv?: string | null
}

export type WorktreeSnapshot = {
  snapshotId: string
  ref: string
  createdAt: number
  label: string
  jobId?: string
  deltaSummary?: string
  restoredAt?: number
}

export type PlatformKind = 'overleaf' | 'custom'

export type PlatformCredentialConfig = {
  id: string
  kind: PlatformKind
  label: string
  baseUrl: string
  cookieMode: 'file' | 'inline'
  cookieFilePath?: string
  /** Never exposed back to UI as plaintext; only boolean flag is returned */
  hasInlineCookie?: boolean
}

export type RemoteProjectBinding = {
  repoRoot: string
  paperSlug: string
  projectUrl: string
  projectId: string
  baseUrl: string
  platformLabel: string
  source: 'plugin'
  cookieConfigured: boolean
  cookieSourceLabel?: string
}

export type RemoteSyncFileAction = {
  file: string
  remotePath: string
  action: 'update' | 'add' | 'delete'
  kind: 'text' | 'binary'
  sizeBytes?: number
}

export type RemoteMirrorStatus = {
  /** Read-only Git ref storing the latest pulled online mirror (never mutates main) */
  ref: string
  commit: string
  shortCommit: string
  /** Ancestor commit against which incoming online edits are diffed */
  baseCommit: string
  syncedAt?: string
  summary?: string
  /** True when the online mirror has manuscript changes not yet integrated into this branch/worktree */
  hasUpdates: boolean
  /** Manuscript files that differ between the online mirror and this branch/worktree */
  changedFiles: string[]
}

export type MergeOnlineUpdatesResult = {
  ok: boolean
  mergedCommit?: string
  checkpoint?: BranchCheckpoint
  snapshotId?: string
  snapshot?: WorktreeSnapshot
  hasConflicts?: boolean
  conflictedFiles?: string[]
  requiresCleanWorktree?: boolean
  alreadyUpToDate?: boolean
  summary?: string
  document?: ReviewDocument
  error?: string
}

export type RemoteSyncPreflightResult = {
  ok: boolean
  blocked: boolean
  blockReason?: string
  binding?: RemoteProjectBinding | null
  pulledFresh: boolean
  upstreamChangedFiles: string[]
  newCommentsCount: number
  pendingHunksCount: number
  pendingImagesCount: number
  actions: RemoteSyncFileAction[]
  mirrorCommit?: string
  mirrorRef?: string
  mirrorBaseCommit?: string
  error?: string
}

export type RemoteSyncPushResult = {
  ok: boolean
  pushedCount: number
  deletedCount: number
  otDocsCount?: number
  otOpsCount?: number
  preservedCommentsCount?: number
  uploadedCount?: number
  failedFiles: { file: string; error: string }[]
  summary: string
  error?: string
}

export type ReviewDocument = {
  schemaVersion: 1
  worktreePath: string
  revisionsDir: string
  paperSlug: string
  round: string
  iterationTag: string
  branch: string
  baseCommit: string
  headCommit: string
  mainTex: string
  cleanPdfPath: string | null
  diffPdfPath: string | null
  originalPdfPath?: string | null
  changelogPath: string | null
  generatedAt: number
  hunks: ReviewHunk[]
  unmatchedDecisions: FeedbackMeta[]
  /** Collaborator follow-up checklist items (optional changelog section) */
  verifyWithAdvisor: string[]
  lastCompileSummary?: {
    ok: boolean
    cleanStatus: string
    diffStatus: string
    undefRefs: number
    undefCites: number
    compiledAt: number
    logTail?: string
  }
  /** Phase 1: Normalized repo + multi-branch comparison metadata */
  repoRoot?: string
  defaultBranch?: string
  targetRef?: string
  /** Optional explicit right-hand Git ref (tag/commit/mirror) for read-only A -> B stage comparison */
  customTargetRef?: string
  /** Human-readable label for `customTargetRef` */
  targetLabel?: string
  /** Underlying writable worktree path of `branch`, preserved while inspecting a read-only stage */
  liveWorktreePath?: string
  isReadOnly?: boolean
  baseMode?: BaseRefMode
  baseLabel?: string
  customBaseRef?: string
  availableBranches?: PaperBranchInfo[]
  otherFiles?: OtherFileChange[]
  worktreeFingerprint?: string
  /** Read-only online mirror status (detects incoming online edits without mutating main) */
  remoteMirror?: RemoteMirrorStatus | null
  /** Manual PDF ownership & staleness tracking */
  pdfBuiltForBranch?: string | null
  pdfBuiltForBase?: string | null
  pdfBuiltFingerprint?: string | null
  /** Deterministic SHA-1 stamp (`live-cloud:<hex>`) of the live/cached cloud manuscript text files */
  cloudBaselineStamp?: string | null
  /** Stamp (`live-cloud:<hex>` or Git commit SHA) that `originalPdfPath` was last compiled from */
  originalPdfBuiltForStamp?: string | null
  /** Phase 2: First-class image changes */
  imageChanges?: ReviewImageChange[]
  /** Phase 3: Hidden Git snapshots for safe undo of global/batch/image Bot jobs */
  recentSnapshots?: WorktreeSnapshot[]
  /** Phase 4: Remote LaTeX platform binding summary (never contains cookies) */
  remoteBinding?: RemoteProjectBinding | null
  /** Optional branch-bound or repo-standard changelog metadata summary */
  changelogSource?: ChangelogSourceSummary | null
  /** Git-native pass checkpoints (`refs/tags/revise-pass/<branch>/<n>`) on this branch */
  checkpoints?: BranchCheckpoint[]
  /** Append/upsert-only per-branch decision ledger preserved across comparison baseline switches */
  savedHunkStates?: Record<string, SavedHunkState>
  savedImageStates?: Record<string, SavedImageState>
  /** v1.0 Live Overleaf co-editing state & 4-actor provenance ledger */
  liveCloud?: LiveCloudState | null
  isLiveCloudBaseline?: boolean
  /** True when Live Socket.IO is temporarily unreachable and Left baseline uses the last persisted cloud snapshot */
  isOfflineCloudSnapshot?: boolean
  /** ISO timestamp of the last persisted cloud snapshot when `isOfflineCloudSnapshot` is true */
  offlineCloudSnapshotAt?: string
  provenanceEntries?: ProvenanceEntry[]
}

export type SavedHunkState = {
  file: string
  oldText?: string
  liveDirection?: LiveDirectionKind
  newStart: number
  newLines: number
  newText: string
  contextBefore?: string
  status: HunkStatus
  draftComment?: string
  latestJobId?: string
  latestProposal?: ProposalCandidate
  botChatId?: string
  botChatBotId?: string
  appliedAiNotes?: AppliedAiNote[]
  reopenedAfterEdit?: boolean
  acceptedText?: string
  acceptedAt?: number
  acceptedCommit?: string
}

export type SavedImageState = {
  file: string
  status: HunkStatus
  contentHash?: string
  newFileHash?: string
  reopenedAfterEdit?: boolean
  draftComment?: string
  latestJobId?: string
  botChatId?: string
  botChatBotId?: string
}

export type WorktreeSummary = {
  worktreePath: string
  workspaceId: string | null
  paperSlug: string
  round: string
  iterationTag: string
  branch: string
  revisionsDir: string | null
  reviewFilePath: string | null
  totalHunks: number
  acceptedHunks: number
  revertedHunks: number
  needsDecisionCount: number
  runningJobs: number
  readyProposals: number
  cleanPdfPath: string | null
  diffPdfPath: string | null
  repoRoot?: string
  defaultBranch?: string
  isMainWorktree?: boolean
  isReadOnly?: boolean
  imageCount?: number
  otherFileCount?: number
}

export type PdfInfoResult = {
  exists: boolean
  path: string
  pageCount: number
  byteLength: number
  mtimeMs: number
  error?: string
}

export type PdfChunkResult = {
  ok: boolean
  offset: number
  byteLength: number
  totalBytes: number
  dataBase64: string
  done: boolean
  error?: string
}

export type PdfPageResult = {
  ok: boolean
  page: number
  pageCount: number
  width: number
  height: number
  dataUrl?: string
  error?: string
}

export type PdfNormalizedRect = {
  x0: number
  y0: number
  x1: number
  y1: number
}

export type PdfSearchResult = {
  ok: boolean
  page: number | null
  matchedQuery?: string
  rects?: PdfNormalizedRect[]
  error?: string
}

export type ReviewCommentMessage = {
  author: string
  content: string
  timestamp: number
}

/** A collaborator comment pulled from Overleaf / self-hosted Overleaf CE, anchored on the base text. */
export type ReviewComment = {
  id: string
  /** Repo-relative file, e.g. source/main.tex */
  file: string
  lineStart: number
  lineEnd: number
  colStart: number
  colEnd: number
  text: string
  lineText: string
  located: boolean
  messages: ReviewCommentMessage[]
  /** Set when the anchor overlaps a changed block: offsets into that hunk's oldText */
  hunkId?: string
  hunkOldStart?: number
  hunkOldEnd?: number
}

export type CommentPdfMark = {
  id: string
  page: number
  rects: PdfNormalizedRect[]
}
