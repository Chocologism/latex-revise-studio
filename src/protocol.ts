import type {
  AvailableBot,
  BaseRefMode,
  BoundLocalFolder,
  BranchCheckpoint,
  CacheStats,
  ChangelogSourceSummary,
  CommentPdfMark,
  ConcreteRunnerMode,
  EnvDoctorReport,
  FullManuscriptComparePayload,
  HunkStatus,
  ImageCompareAssets,
  LanguageSetting,
  LatexEngineSetting,
  LiveCloudState,
  NonGitFolderHint,
  PaperRepoSummary,
  MergeOnlineUpdatesResult,
  PdfChunkResult,
  PdfInfoResult,
  PdfPageResult,
  PdfSearchResult,
  PlatformCredentialConfig,
  PlatformKind,
  RefinementJob,
  RemoteMirrorStatus,
  RemoteProjectBinding,
  RemoteSyncPreflightResult,
  RemoteSyncPushResult,
  ReviewComment,
  ReviewDocument,
  RunnerMode,
  WorktreeSnapshot,
  WorktreeSummary
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'studio.discover': {
      input?: { refresh?: boolean }
      output: {
        worktrees: WorktreeSummary[]
        repos?: PaperRepoSummary[]
        jobs: RefinementJob[]
        boundFolders?: BoundLocalFolder[]
        nonGitFolders?: NonGitFolderHint[]
        bots?: AvailableBot[]
        settings: {
          language: LanguageSetting
          botNameOrId: string
          botServerOn?: string
          runnerMode: RunnerMode
          resolvedAiEngine?: ConcreteRunnerMode | 'none'
          maxConcurrency: number
          botWaitTimeoutMinutes?: number
          latexEngine?: LatexEngineSetting
        }
      }
    }
    'studio.bindFolder': {
      input: {
        path?: string
        kind?: 'paper' | 'scan-root'
        pickDialog?: boolean
      }
      output: {
        ok: boolean
        cancelled?: boolean
        bound?: BoundLocalFolder
        nonGit?: NonGitFolderHint | null
        error?: string
      }
    }
    'studio.unbindFolder': {
      input: { path: string }
      output: { ok: boolean }
    }
    'studio.initGitRepo': {
      input: { dirPath: string; initialBranch?: string }
      output: { ok: boolean; repoRoot?: string; error?: string }
    }
    'studio.envDoctor': {
      input?: { refresh?: boolean }
      output: EnvDoctorReport
    }
    'studio.cacheInfo': {
      input?: Record<string, never>
      output: CacheStats
    }
    'studio.clearCache': {
      input?: { openFolder?: boolean }
      output: { ok: boolean; freedBytes?: number; stats: CacheStats; error?: string }
    }
    'studio.setPreferences': {
      input: {
        language?: LanguageSetting
        runnerMode?: RunnerMode
        botNameOrId?: string
        latexEngine?: LatexEngineSetting
        botWaitTimeoutMinutes?: number
      }
      output: {
        ok: boolean
        settings: {
          language: LanguageSetting
          botNameOrId: string
          runnerMode: RunnerMode
          resolvedAiEngine: ConcreteRunnerMode | 'none'
          maxConcurrency: number
          botWaitTimeoutMinutes: number
          latexEngine: LatexEngineSetting
        }
      }
    }
    'studio.openReview': {
      input: {
        worktreePath: string
        regenerate?: boolean
        targetBranch?: string
        baseMode?: BaseRefMode
        customBaseRef?: string
        customTargetRef?: string | null
      }
      output: {
        opened: boolean
        reviewFilePath: string
        document: ReviewDocument
        error?: string
      }
    }
    'studio.switchComparison': {
      input: {
        worktreePath: string
        reviewFilePath?: string
        targetBranch?: string
        targetWorktreePath?: string | null
        baseMode?: BaseRefMode
        customBaseRef?: string
        customTargetRef?: string | null
      }
      output: {
        ok: boolean
        document?: ReviewDocument
        reviewFilePath?: string
        error?: string
      }
    }
    'studio.createWorktree': {
      input: {
        repoRoot: string
        branchName: string
        reviewFilePath?: string
      }
      output: {
        ok: boolean
        worktreePath?: string
        document?: ReviewDocument
        reviewFilePath?: string
        error?: string
      }
    }
    'studio.watchSession': {
      input: { worktreePath: string; active: boolean }
      output: { ok: boolean }
    }
    'studio.refreshSession': {
      input: {
        worktreePath: string
        preserveDecisions?: boolean
        targetBranch?: string
        baseMode?: BaseRefMode
        customBaseRef?: string
        customTargetRef?: string | null
        /** Return the latest cached ReviewDocument snapshot without re-running git diff or writing disk */
        cachedOnly?: boolean
        /** Suppress re-broadcasting studio.sessionUpdated to avoid feedback loops */
        silent?: boolean
      }
      output: {
        document: ReviewDocument
        jobs: RefinementJob[]
      }
    }
    'studio.getJobs': {
      input?: { worktreePath?: string }
      output: { jobs: RefinementJob[] }
    }
    'studio.listBots': {
      input?: { worktreePath?: string }
      output: {
        ok: boolean
        bots: AvailableBot[]
        selfBotId?: string
        resolvedAiEngine?: ConcreteRunnerMode | 'none'
        language?: LanguageSetting
        runnerMode?: RunnerMode
        botNameOrId?: string
        error?: string
      }
    }
    'studio.setHunkStatus': {
      input: { worktreePath: string; hunkId: string; status: HunkStatus }
      output: {
        ok: boolean
        status: HunkStatus
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.editHunkText': {
      input: { worktreePath: string; hunkId: string; newText: string }
      output: {
        ok: boolean
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.dispatchRefine': {
      input: {
        worktreePath: string
        hunkId: string
        comment: string
        structuralMode?: boolean
        runnerOverride?: ConcreteRunnerMode
        botOverride?: string
      }
      output: {
        ok: boolean
        job?: RefinementJob
        error?: string
      }
    }
    'studio.dispatchGlobal': {
      input: {
        worktreePath: string
        instruction: string
        selectedHunkIds?: string[]
        selectedImageIds?: string[]
        runnerOverride?: ConcreteRunnerMode
        botOverride?: string
      }
      output: {
        ok: boolean
        job?: RefinementJob
        snapshot?: WorktreeSnapshot
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.listSnapshots': {
      input: { worktreePath: string }
      output: { ok: boolean; snapshots: WorktreeSnapshot[] }
    }
    'studio.restoreSnapshot': {
      input: { worktreePath: string; snapshotId: string }
      output: {
        ok: boolean
        document?: ReviewDocument
        summary?: string
        error?: string
      }
    }
    'studio.getImageCompare': {
      input: {
        worktreePath: string
        imageId: string
        file: string
        oldFile?: string
        changeKind: 'added' | 'modified' | 'deleted' | 'renamed'
        baseCommit: string
        targetRef?: string
        isReadOnly?: boolean
      }
      output: ImageCompareAssets
    }
    'studio.setImageStatus': {
      input: { worktreePath: string; imageId: string; status: HunkStatus }
      output: {
        ok: boolean
        status: HunkStatus
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.cancelJob': {
      input: { jobId: string }
      output: { ok: boolean }
    }
    'studio.applyProposals': {
      input: {
        worktreePath: string
        hunkIds?: string[]
        recompile?: boolean
      }
      output: {
        ok: boolean
        appliedCount: number
        skipped: { hunkId: string; reason: string }[]
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.discardProposal': {
      input: { worktreePath: string; hunkId: string; jobId: string }
      output: { ok: boolean; document?: ReviewDocument }
    }
    'studio.recompilePdf': {
      input: { worktreePath: string }
      output: {
        ok: boolean
        cleanPdfPath: string | null
        diffPdfPath: string | null
        summary: string
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.pdfInfo': {
      input: { pdfPath: string }
      output: PdfInfoResult
    }
    'studio.pdfReadChunk': {
      input: { pdfPath: string; offset: number; length?: number }
      output: PdfChunkResult
    }
    'studio.pdfRenderPage': {
      input: { pdfPath: string; page: number; dpi?: number }
      output: PdfPageResult
    }
    'studio.pdfFindText': {
      input: { pdfPath: string; snippets: string[] }
      output: PdfSearchResult
    }
    'studio.getComments': {
      input: { worktreePath: string }
      output: { ok: boolean; sourcePath: string | null; comments: ReviewComment[]; error?: string }
    }
    'studio.buildOriginalPdf': {
      input: { worktreePath: string; force?: boolean }
      output: { ok: boolean; started: boolean; originalPdfPath: string | null; error?: string }
    }
    'studio.locateComments': {
      input: { worktreePath: string }
      output: { ok: boolean; pdfPath: string | null; marks: CommentPdfMark[]; error?: string }
    }
    'studio.openTexFile': {
      input: { worktreePath: string; relPath: string }
      output: { opened: boolean; error?: string }
    }
    'studio.openPdfExternal': {
      input: { pdfPath: string }
      output: { opened: boolean; error?: string }
    }
    'studio.gitCommitWorktree': {
      input: { worktreePath: string; message: string }
      output: { ok: boolean; commit?: string; summary?: string; document?: ReviewDocument; error?: string }
    }
    'studio.gitMergeToMain': {
      input: { worktreePath: string; commitDirtyFirst?: boolean; commitMessage?: string }
      output: { ok: boolean; summary?: string; document?: ReviewDocument; error?: string }
    }
    'studio.getSyncConfig': {
      input: { worktreePath: string }
      output: {
        ok: boolean
        platforms: PlatformCredentialConfig[]
        binding: RemoteProjectBinding | null
        error?: string
      }
    }
    'studio.saveSyncConfig': {
      input: {
        worktreePath: string
        projectUrl?: string
        platformUpdate?: {
          id: string
          kind: PlatformKind
          label: string
          baseUrl: string
          cookieMode: 'file' | 'inline'
          cookieFilePath?: string
          /** Only passed when setting/updating an inline cookie; never returned back */
          inlineCookie?: string
          clearInlineCookie?: boolean
        }
      }
      output: {
        ok: boolean
        platforms: PlatformCredentialConfig[]
        binding: RemoteProjectBinding | null
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.remoteSyncPreflight': {
      input: { worktreePath: string }
      output: RemoteSyncPreflightResult
    }
    'studio.checkOnlineUpdates': {
      input: { worktreePath: string }
      output: {
        ok: boolean
        pulledFresh: boolean
        remoteMirror: RemoteMirrorStatus | null
        newCommentsCount: number
        document?: ReviewDocument
        summary?: string
        error?: string
      }
    }
    'studio.mergeOnlineUpdates': {
      input: {
        worktreePath: string
        allowConflictMarkers?: boolean
        switchBaseToCheckpoint?: boolean
      }
      output: MergeOnlineUpdatesResult
    }
    'studio.remoteSyncPush': {
      input: {
        worktreePath: string
        selectedFiles: string[]
        allowDelete?: boolean
        mergeToMainAfter?: boolean
      }
      output: RemoteSyncPushResult & { document?: ReviewDocument }
    }
    'studio.bindChangelog': {
      input: {
        worktreePath: string
        targetBranch?: string
        path?: string
        pickKind?: 'file' | 'dir'
      }
      output: {
        ok: boolean
        cancelled?: boolean
        document?: ReviewDocument
        changelogSource?: ChangelogSourceSummary | null
        error?: string
      }
    }
    'studio.clearChangelogBinding': {
      input: {
        worktreePath: string
        targetBranch?: string
      }
      output: {
        ok: boolean
        document?: ReviewDocument
        changelogSource?: ChangelogSourceSummary | null
        error?: string
      }
    }
    'studio.checkpointPass': {
      input: {
        worktreePath: string
        label?: string
        switchBaseToCheckpoint?: boolean
      }
      output: {
        ok: boolean
        checkpoint?: BranchCheckpoint
        commit?: string
        committedChanges?: boolean
        document?: ReviewDocument
        summary?: string
        error?: string
      }
    }
    'studio.finishRound': {
      input: {
        worktreePath: string
        createNextRound?: boolean
        nextBranchName?: string
        archiveLabel?: string
      }
      output: {
        ok: boolean
        mergedCommit?: string
        archiveTag?: string
        nextBranch?: string
        nextWorktreePath?: string
        openedNext?: boolean
        document?: ReviewDocument
        summary?: string
        error?: string
      }
    }
    'studio.connectLiveCloud': {
      input: {
        worktreePath: string
        enabled?: boolean
        autoAbsorb?: boolean
      }
      output: {
        ok: boolean
        liveCloud: LiveCloudState | null
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.pushHunksToCloud': {
      input: {
        worktreePath: string
        hunkIds?: string[]
        imageIds?: string[]
        conflictResolution?: 'use-local' | 'use-cloud'
      }
      output: {
        ok: boolean
        pushedHunks: number
        pushedImages: number
        failed: { id: string; error: string }[]
        summary: string
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.absorbCloudHunk': {
      input: {
        worktreePath: string
        hunkId?: string
        allUntouched?: boolean
        onlyNonConflicting?: boolean
      }
      output: {
        ok: boolean
        absorbedCount: number
        summary?: string
        document?: ReviewDocument
        error?: string
      }
    }
    'studio.getFullManuscriptCompare': {
      input: {
        worktreePath: string
        file?: string
      }
      output: FullManuscriptComparePayload
    }
    'studio.updateLocalCursor': {
      input: {
        worktreePath: string
        file: string
        row: number
        column?: number
      }
      output: { ok: boolean }
    }
  }

  interface PluginPanelEvents {
    'studio.jobsUpdated': { worktreePath: string; jobs: RefinementJob[] }
    'studio.sessionUpdated': {
      worktreePath: string
      document?: ReviewDocument
      generatedAt?: number
      reloadRequired?: boolean
      autoSynced?: boolean
      liveCloudDiffUpdated?: boolean
    }
    'studio.liveCloudUpdated': { worktreePath: string; liveCloud: LiveCloudState }
    'studio.pdfUpdated': {
      worktreePath: string
      cleanPdfPath: string | null
      diffPdfPath: string | null
      ok: boolean
      summary: string
    }
    'studio.originalPdfUpdated': {
      worktreePath: string
      ok: boolean
      originalPdfPath: string | null
      originalPdfBuiltForStamp?: string
      summary: string
    }
  }
}
