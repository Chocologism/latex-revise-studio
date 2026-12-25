import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  applyHunkPatchesToText,
  attachMetadataToHunks,
  attachMetadataToImageChanges,
  computeThreeWayDiff,
  computeWordDiff,
  hashText,
  mergeGitProvenance,
  mergeNonConflictingCloudIntoLocal,
  mergeParsedChangelogs,
  naturalCompareNames,
  parseChangelogMarkdown,
  computeHunkStateKey,
  type HunkPatch,
  type ParsedChangelog,
  type RawDiffHunk
} from './lib/diff-engine'
import {
  augmentedPathEnv,
  detectAvailableAiEngine,
  detectLatexEngineForFile,
  runEnvDoctor
} from './lib/env-doctor'
import {
  collectAllChanges,
  collectProvenanceForDiff,
  computeWorktreeFingerprint,
  createPassCheckpointTag,
  createRoundArchiveTag,
  createWorktreeForBranch,
  detectMainTexInDir,
  initGitBaselineRepo,
  inspectNonGitLatexDir,
  inspectRepoBranches,
  isIgnoredArtifact,
  isLikelyLatexDir,
  listBranchCheckpoints,
  resolveBaseCommit,
  runGit,
  suggestNextRoundBranchName
} from './lib/git-repo'
import {
  createWorktreeSnapshot,
  restoreWorktreeSnapshot,
  summarizeSnapshotDelta
} from './lib/git-snapshots'
import {
  buildImageCompareAssets,
  revertImageInWorktree,
  unrevertImageInWorktree
} from './lib/image-diff'
import {
  checkOnlineUpdates,
  commitWorktreeChanges,
  detectRemoteMirrorStatus,
  executeRemoteSyncPush,
  loadPlatformConfigs,
  mergeBranchIntoDefault,
  mergeOnlineUpdatesIntoWorktree,
  readLastSyncedRawFileStates,
  REMOTE_MIRROR_REF,
  resolveActiveCookie,
  resolveProjectBinding,
  runRemoteSyncPreflight,
  savePlatformConfig,
  saveProjectBindingUrl
} from './lib/latex-platform-sync'
import { LiveCollabManager } from './lib/live-collab-manager'
import {
  buildLiveThreeWayHunks,
  buildThreeWayLatexDiffTarget,
  readAllCloudDocSnapshots,
  readSyncedAnchorText,
  reconcileThreeWayDocument,
  writeAllCloudDocSnapshots,
  writeCloudDocSnapshot,
  writeSyncedAnchorText
} from './lib/live-three-way'
import { HELPER_SCRIPT, PdfBridge, resolvePythonBin } from './lib/pdf-bridge'
import { resolvePluginKey } from './lib/plugin-identity'
import {
  appendProvenanceEntry,
  matchProvenanceForHunk,
  readProvenanceLedger,
  stampPendingProvenanceToMilestone,
  summarizeActorsForMilestone
} from './lib/provenance-ledger'
import {
  listAvailableOrcaBots,
  ParallelRefinementScheduler,
  resolveOrcaBin,
  resolveOrcaBotTarget,
  selectOrcaBotFromList,
  type RunnerConfig
} from './lib/refinement-runner'
import { PairedServerRelay } from './lib/remote-relay'
import {
  buildOriginalPdf,
  computeCloudDocsStamp,
  loadReviewComments,
  locateCommentsInOriginal,
  originalPdfIsFresh,
  originalPdfTarget,
  readOriginalPdfBuiltStamp
} from './lib/review-comments'
import {
  canonicalPath,
  clearAllCache,
  expandHome,
  getBranchOutputDir,
  getBranchProposalsDir,
  getCacheRoot,
  getCacheStats,
  getDecisionLedgerPath,
  getSessionFilePath,
  getSessionsDir,
  openPathInOs,
  pickLocalFileDialog,
  pickLocalFolderDialog,
  pruneStaleCache,
  repoHash,
  sanitizePathSegment,
  touchRepoCacheMeta
} from './lib/storage-paths'
import type {
  AppliedAiNote,
  AvailableBot,
  BaseRefMode,
  BoundLocalFolder,
  BranchCheckpoint,
  ChangelogBindingRecord,
  ChangelogSourceSummary,
  CommentPdfMark,
  ConcreteRunnerMode,
  FeedbackMeta,
  FullManuscriptComparePayload,
  HunkStatus,
  JobKind,
  LanguageSetting,
  LatexEngineSetting,
  LiveCloudState,
  LiveDirectionKind,
  NonGitFolderHint,
  PaperRepoSummary,
  RefinementJob,
  ReviewDocument,
  ReviewHunk,
  ReviewImageChange,
  RunnerMode,
  SavedHunkState,
  SavedImageState,
  WorktreeSnapshot,
  WorktreeSummary
} from './types'

const execFileAsync = promisify(execFile)
const JOBS_STORAGE_KEY = 'reviseStudio.jobs.v1'
const BOUND_FOLDERS_STORAGE_KEY = 'reviseStudio.boundFolders.v1'
const CHANGELOG_BINDINGS_STORAGE_KEY = 'reviseStudio.changelogBindings.v1'

let activeOrcaApi: OrcaWorkerApi | null = null
let activeStorageApi: OrcaWorkerApi['storage'] | null = null
let activeLiveCollab: LiveCollabManager | null = null
const liveDisabledRepos = new Set<string>()
const activeWorktreeByRepo = new Map<string, string>()
const liveAutoAbsorbTimers = new Map<string, ReturnType<typeof setTimeout>>()
const liveCloudDiffRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
const liveAutoAbsorbPrefs = new Map<string, boolean>()

async function ensureSyncedAnchorForFile(opts: {
  repoRoot: string
  gitCwd: string
  baseCommit: string
  relFile: string
  cloudText: string
  localText: string
}): Promise<string> {
  const cached = readSyncedAnchorText(opts.repoRoot, opts.relFile)
  if (cached !== null) return cached

  if (opts.cloudText.replace(/\r\n/g, '\n') === opts.localText.replace(/\r\n/g, '\n')) {
    writeSyncedAnchorText(opts.repoRoot, opts.relFile, opts.cloudText)
    return opts.cloudText
  }

  for (const ref of [REMOTE_MIRROR_REF, opts.baseCommit]) {
    if (!ref) continue
    try {
      const fromGit = await runGit(opts.gitCwd, ['show', `${ref}:${opts.relFile}`])
      writeSyncedAnchorText(opts.repoRoot, opts.relFile, fromGit)
      return fromGit
    } catch {
      // try next ref
    }
  }

  writeSyncedAnchorText(opts.repoRoot, opts.relFile, opts.cloudText)
  return opts.cloudText
}

function changelogBindingKey(repoRoot: string, branch: string): string {
  return `${repoHash(repoRoot)}::${branch.trim()}`
}

async function loadAllChangelogBindings(): Promise<Record<string, ChangelogBindingRecord>> {
  if (!activeStorageApi) return {}
  try {
    const raw = await activeStorageApi.get(CHANGELOG_BINDINGS_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, ChangelogBindingRecord>
    }
  } catch {
    // ignore
  }
  return {}
}

async function saveAllChangelogBindings(map: Record<string, ChangelogBindingRecord>): Promise<void> {
  if (!activeStorageApi) return
  try {
    await activeStorageApi.set(CHANGELOG_BINDINGS_STORAGE_KEY, toCleanJson(map) as unknown as never)
  } catch {
    // ignore
  }
}

function readChangelogSourcesFromPath(targetPath: string): {
  sources: { name: string; path: string; content: string }[]
  kind: 'file' | 'dir'
  error?: string
} {
  if (!fs.existsSync(targetPath)) {
    return { sources: [], kind: 'file', error: `Path not found: ${targetPath}` }
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(targetPath)
  } catch (err) {
    return { sources: [], kind: 'file', error: err instanceof Error ? err.message : String(err) }
  }

  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(targetPath, 'utf8')
      return {
        kind: 'file',
        sources: [{ name: path.basename(targetPath), path: targetPath, content }]
      }
    } catch (err) {
      return { sources: [], kind: 'file', error: err instanceof Error ? err.message : String(err) }
    }
  }

  if (stat.isDirectory()) {
    try {
      const allMd = fs
        .readdirSync(targetPath, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:md|markdown)$/i.test(e.name))
        .map((e) => e.name)
        .sort(naturalCompareNames)

      const changelogNamed = allMd.filter((n) => /changelog/i.test(n))
      const candidates =
        changelogNamed.length > 0
          ? changelogNamed
          : allMd.filter((n) => !/^(?:readme|license|contributing|code_of_conduct)\.md$/i.test(n))

      const sources: { name: string; path: string; content: string }[] = []
      for (const name of candidates) {
        const full = path.join(targetPath, name)
        try {
          const content = fs.readFileSync(full, 'utf8')
          sources.push({ name, path: full, content })
        } catch {
          // ignore unreadable file
        }
      }
      return { kind: 'dir', sources }
    } catch (err) {
      return { sources: [], kind: 'dir', error: err instanceof Error ? err.message : String(err) }
    }
  }

  return { sources: [], kind: 'file', error: 'Selected path is neither a file nor a directory' }
}

async function resolveChangelogForBranch(
  repoRoot: string,
  branch: string,
  gitCwd: string
): Promise<{ parsed: ParsedChangelog; summary: ChangelogSourceSummary }> {
  const bindings = await loadAllChangelogBindings()
  const key = changelogBindingKey(repoRoot, branch)
  const bound = bindings[key]

  if (bound?.path) {
    const abs = path.resolve(expandHome(bound.path))
    const loaded = readChangelogSourcesFromPath(abs)
    if (loaded.error) {
      return {
        parsed: parseChangelogMarkdown(''),
        summary: {
          mode: 'bound',
          bindingPath: abs,
          bindingKind: bound.kind,
          loadedFiles: [],
          error: loaded.error
        }
      }
    }
    const { parsed, loadedFiles } = mergeParsedChangelogs(loaded.sources)
    return {
      parsed,
      summary: {
        mode: 'bound',
        bindingPath: abs,
        bindingKind: loaded.kind,
        loadedFiles,
        latestDraftCommit: parsed.draftCommit
      }
    }
  }

  // Zero-config standard in-repo changelog locations (100% generic)
  const standardCandidates: { rel: string; kind: 'file' | 'dir' }[] = [
    { rel: 'REVISION_CHANGELOG.md', kind: 'file' },
    { rel: 'CHANGELOG_REVISION.md', kind: 'file' },
    { rel: path.join('.latex-revise', 'changelog.md'), kind: 'file' },
    { rel: path.join('.latex-revise', 'changelogs'), kind: 'dir' }
  ]
  for (const cand of standardCandidates) {
    const abs = path.join(gitCwd, cand.rel)
    if (!fs.existsSync(abs)) continue
    const loaded = readChangelogSourcesFromPath(abs)
    if (!loaded.error && loaded.sources.length > 0) {
      const { parsed, loadedFiles } = mergeParsedChangelogs(loaded.sources)
      const hasAnyItems =
        parsed.tableItems.length > 0 ||
        (parsed.deltaItems?.length ?? 0) > 0 ||
        parsed.decisions.size > 0
      if (hasAnyItems) {
        return {
          parsed,
          summary: {
            mode: 'repo-standard',
            bindingPath: abs,
            bindingKind: loaded.kind,
            loadedFiles,
            latestDraftCommit: parsed.draftCommit
          }
        }
      }
    }
  }

  return {
    parsed: parseChangelogMarkdown(''),
    summary: {
      mode: 'none',
      bindingPath: null,
      loadedFiles: []
    }
  }
}

/** Strip any keys with `undefined` values so Orca's strict JSON IPC validator always accepts payloads. */
function toCleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024
  })
  return stdout
}

function detectPaperInfo(worktreePath: string, repoRoot?: string): {
  paperSlug: string
  roundHint: string
} {
  const base = path.basename(worktreePath)
  const wtMatch = /^(.+)-wt-(R\d+)$/i.exec(base)
  const genericWtMatch = /^(.+)-wt-[^-]+$/i.exec(base)
  const paperSlug = repoRoot
    ? path.basename(repoRoot)
    : wtMatch
      ? wtMatch[1]
      : genericWtMatch
        ? genericWtMatch[1]
        : base
  const roundHint = wtMatch ? wtMatch[2].toUpperCase() : 'R1'
  return { paperSlug, roundHint }
}

function sanitizeBranchFileTag(branch: string): string {
  return sanitizePathSegment(branch, 'branch')
}

function getReviewFilePath(
  repoRoot: string,
  branch: string,
  opts?: { isReadOnly?: boolean }
): string {
  return getSessionFilePath(repoRoot, branch, { isReadOnly: opts?.isReadOnly })
}

function hunkLedgerKey(file: string, newText: string, oldText = '', contextBefore = ''): string {
  return computeHunkStateKey(file, newText, oldText, contextBefore)
}

function hasNonDefaultHunkState(h: ReviewHunk): boolean {
  return (
    h.status !== 'pending' ||
    Boolean(h.draftComment?.trim()) ||
    Boolean(h.latestProposal) ||
    Boolean(h.botChatId) ||
    Boolean(h.acceptedText) ||
    Boolean(h.reopenedAfterEdit) ||
    (h.appliedAiNotes?.length ?? 0) > 0
  )
}

function hasNonDefaultImageState(img: ReviewImageChange): boolean {
  return (
    img.status !== 'pending' ||
    Boolean(img.draftComment?.trim()) ||
    Boolean(img.botChatId) ||
    Boolean(img.reopenedAfterEdit)
  )
}

/**
 * Upsert all current hunks & images into the append/upsert-only branch decision ledger
 * so switching comparison baselines (`merge-base` <-> `main` <-> custom SHA) NEVER loses
 * accepted decisions, acceptedText snapshots, AI notes, or Bot chat bindings.
 */
function syncDocDecisionLedger(doc: ReviewDocument): void {
  const hunkLedger: Record<string, SavedHunkState> = {}
  for (const [k, saved] of Object.entries(doc.savedHunkStates ?? {})) {
    // Migrate legacy ambiguous `${file}::` keys for empty `newText` into disambiguated keys
    if (saved.newText.trim().length === 0 && k === `${saved.file}::`) {
      if (!saved.oldText && !saved.contextBefore) continue
      const migratedKey = hunkLedgerKey(saved.file, saved.newText, saved.oldText ?? '', saved.contextBefore ?? '')
      hunkLedger[migratedKey] = saved
    } else {
      hunkLedger[k] = saved
    }
  }
  for (const h of doc.hunks ?? []) {
    const key = hunkLedgerKey(h.file, h.newText, h.oldText, h.contextBefore)
    // Incoming unabsorbed cloud-to-local hunks are never locally "accepted"; do not poison the ledger for `newText`
    const safeStatus: HunkStatus = h.liveDirection === 'cloud-to-local' ? 'pending' : h.status
    if (hasNonDefaultHunkState({ ...h, status: safeStatus }) || key in hunkLedger) {
      hunkLedger[key] = {
        file: h.file,
        oldText: h.oldText,
        ...(h.liveDirection ? { liveDirection: h.liveDirection } : {}),
        newStart: h.newStart,
        newLines: h.newLines,
        newText: h.newText,
        ...(h.contextBefore ? { contextBefore: h.contextBefore } : {}),
        status: safeStatus,
        ...(h.draftComment ? { draftComment: h.draftComment } : {}),
        ...(h.latestJobId ? { latestJobId: h.latestJobId } : {}),
        ...(h.latestProposal ? { latestProposal: h.latestProposal } : {}),
        ...(h.botChatId ? { botChatId: h.botChatId } : {}),
        ...(h.botChatBotId ? { botChatBotId: h.botChatBotId } : {}),
        ...(h.appliedAiNotes && h.appliedAiNotes.length > 0 ? { appliedAiNotes: h.appliedAiNotes } : {}),
        ...(safeStatus !== 'pending' && h.reopenedAfterEdit ? { reopenedAfterEdit: true } : {}),
        ...(safeStatus === 'accepted' && h.acceptedText !== undefined ? { acceptedText: h.acceptedText } : {}),
        ...(safeStatus === 'accepted' && h.acceptedAt !== undefined ? { acceptedAt: h.acceptedAt } : {}),
        ...(safeStatus === 'accepted' && h.acceptedCommit ? { acceptedCommit: h.acceptedCommit } : {})
      }
    }
  }

  const imageLedger: Record<string, SavedImageState> = { ...(doc.savedImageStates ?? {}) }
  for (const img of doc.imageChanges ?? []) {
    const key = img.file
    if (hasNonDefaultImageState(img) || key in imageLedger) {
      imageLedger[key] = {
        file: img.file,
        status: img.status,
        ...(img.contentHash ? { contentHash: img.contentHash } : {}),
        ...(img.newFileHash !== undefined ? { newFileHash: img.newFileHash } : {}),
        ...(img.reopenedAfterEdit ? { reopenedAfterEdit: true } : {}),
        ...(img.draftComment ? { draftComment: img.draftComment } : {}),
        ...(img.latestJobId ? { latestJobId: img.latestJobId } : {}),
        ...(img.botChatId ? { botChatId: img.botChatId } : {}),
        ...(img.botChatBotId ? { botChatBotId: img.botChatBotId } : {})
      }
    }
  }

  if (Object.keys(hunkLedger).length > 0) doc.savedHunkStates = hunkLedger
  if (Object.keys(imageLedger).length > 0) doc.savedImageStates = imageLedger
}

/**
 * In-memory cache of the latest lean ReviewDocument per canonical worktreePath,
 * enabling `<1 ms` read-only snapshot retrieval when `studio.sessionUpdated` sets `reloadRequired: true`
 * without re-running `git diff`, rewriting disk, or re-broadcasting `studio.sessionUpdated`.
 */
const latestClientDocs = new Map<string, ReviewDocument>()

function writeJsonFileAtomic(targetPath: string, jsonText: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmpPath, jsonText, 'utf8')
    fs.renameSync(tmpPath, targetPath)
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // ignore
    }
    fs.writeFileSync(targetPath, jsonText, 'utf8')
  }
}

interface DecisionLedgerSidecar {
  schemaVersion: 1
  updatedAt: number
  savedHunkStates?: Record<string, SavedHunkState>
  savedImageStates?: Record<string, SavedImageState>
}

function hydrateDocDecisionLedger(filePath: string, doc: ReviewDocument): ReviewDocument {
  const ledgerPath = getDecisionLedgerPath(filePath)
  if (!fs.existsSync(ledgerPath)) return doc
  try {
    const sidecar = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as DecisionLedgerSidecar
    if (sidecar && sidecar.schemaVersion === 1) {
      const mergedHunks = {
        ...(sidecar.savedHunkStates ?? {}),
        ...(doc.savedHunkStates ?? {})
      }
      const mergedImages = {
        ...(sidecar.savedImageStates ?? {}),
        ...(doc.savedImageStates ?? {})
      }
      if (Object.keys(mergedHunks).length > 0) doc.savedHunkStates = mergedHunks
      if (Object.keys(mergedImages).length > 0) doc.savedImageStates = mergedImages
    }
  } catch {
    // Non-fatal sidecar read failure
  }
  return doc
}

function stripDecisionLedgers(doc: ReviewDocument): ReviewDocument {
  const { savedHunkStates: _sh, savedImageStates: _si, ...lean } = doc
  return lean
}

function writeReviewFileAtomic(filePath: string, doc: ReviewDocument): void {
  syncDocDecisionLedger(doc)
  const hunkCount = Object.keys(doc.savedHunkStates ?? {}).length
  const imgCount = Object.keys(doc.savedImageStates ?? {}).length
  if (hunkCount > 0 || imgCount > 0) {
    const sidecar: DecisionLedgerSidecar = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      ...(hunkCount > 0 ? { savedHunkStates: doc.savedHunkStates } : {}),
      ...(imgCount > 0 ? { savedImageStates: doc.savedImageStates } : {})
    }
    try {
      writeJsonFileAtomic(getDecisionLedgerPath(filePath), JSON.stringify(sidecar))
    } catch {
      // Non-fatal ledger persistence failure
    }
  }
  // Keep worker-only decision ledgers out of `.revise-review.json` and use compact JSON
  // so Orca's custom editor file-watcher never pushes multi-hundred-KB ledger bloat into the iframe.
  const diskDoc = stripDecisionLedgers(doc)
  writeJsonFileAtomic(filePath, JSON.stringify(diskDoc))
  if (diskDoc.worktreePath && !diskDoc.customTargetRef && !diskDoc.isReadOnly) {
    latestClientDocs.set(canonicalPath(diskDoc.worktreePath), diskDoc)
  }
}

function findCachedReviewFileForWorktree(
  worktreePath: string,
  preferredPath?: string | null
): { path: string; doc: ReviewDocument } | null {
  if (preferredPath && fs.existsSync(preferredPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(preferredPath, 'utf8')) as ReviewDocument
      if (doc && doc.schemaVersion === 1) {
        return { path: preferredPath, doc: hydrateDocDecisionLedger(preferredPath, doc) }
      }
    } catch {
      // fall through
    }
  }
  const absTarget = canonicalPath(worktreePath)
  const sessionsDir = getSessionsDir()
  let best: { path: string; doc: ReviewDocument; mtimeMs: number } | null = null
  if (fs.existsSync(sessionsDir)) {
    try {
      for (const fname of fs.readdirSync(sessionsDir)) {
        if (!fname.endsWith('.revise-review.json')) continue
        const full = path.join(sessionsDir, fname)
        try {
          const doc = JSON.parse(fs.readFileSync(full, 'utf8')) as ReviewDocument
          if (doc && doc.schemaVersion === 1 && canonicalPath(doc.worktreePath) === absTarget) {
            const mtimeMs = fs.statSync(full).mtimeMs
            if (!best || mtimeMs > best.mtimeMs) {
              best = { path: full, doc, mtimeMs }
            }
          }
        } catch {
          // ignore unreadable session file
        }
      }
    } catch {
      // ignore
    }
  }
  return best ? { path: best.path, doc: hydrateDocDecisionLedger(best.path, best.doc) } : null
}

function hasSavedReviewProgress(doc: ReviewDocument): boolean {
  if (
    doc.hunks.some(
      (h) =>
        h.status !== 'pending' ||
        Boolean(h.latestProposal) ||
        Boolean(h.botChatId) ||
        Boolean(h.draftComment?.trim()) ||
        (h.appliedAiNotes?.length ?? 0) > 0
    )
  ) {
    return true
  }
  if (
    (doc.imageChanges ?? []).some(
      (im) => im.status !== 'pending' || Boolean(im.draftComment?.trim()) || Boolean(im.botChatId)
    )
  ) {
    return true
  }
  if (
    Object.keys(doc.savedHunkStates ?? {}).length > 0 ||
    Object.keys(doc.savedImageStates ?? {}).length > 0
  ) {
    return true
  }
  if ((doc.recentSnapshots?.length ?? 0) > 0) return true
  if (
    (doc.cleanPdfPath && fs.existsSync(doc.cleanPdfPath)) ||
    (doc.diffPdfPath && fs.existsSync(doc.diffPdfPath)) ||
    (doc.originalPdfPath && fs.existsSync(doc.originalPdfPath))
  ) {
    return true
  }
  return false
}

/**
 * Read-only legacy migration helper for users upgrading from v0.1/v0.2 where
 * `*.revise-review.json` lived directly inside the worktree. Never writes back to the repo.
 */
function findLegacyWorktreeReviewFile(worktreePath: string): { path: string; doc: ReviewDocument } | null {
  if (!worktreePath || !fs.existsSync(worktreePath)) return null
  let best: { path: string; doc: ReviewDocument; mtimeMs: number } | null = null
  try {
    for (const fname of fs.readdirSync(worktreePath)) {
      if (!fname.endsWith('.revise-review.json') || fname.startsWith('.branch-')) continue
      const full = path.join(worktreePath, fname)
      try {
        const doc = JSON.parse(fs.readFileSync(full, 'utf8')) as ReviewDocument
        if (doc && doc.schemaVersion === 1) {
          const mtimeMs = fs.statSync(full).mtimeMs
          if (!best || mtimeMs > best.mtimeMs) {
            best = { path: full, doc, mtimeMs }
          }
        }
      } catch {
        // ignore unreadable legacy file
      }
    }
  } catch {
    // ignore
  }
  return best ? { path: best.path, doc: best.doc } : null
}

function readExistingReviewFile(
  worktreePath: string,
  preferredPath?: string | null
): { path: string; doc: ReviewDocument } | null {
  return findCachedReviewFileForWorktree(worktreePath, preferredPath)
}

type BuildReviewOptions = {
  preserveExisting?: boolean
  targetBranch?: string
  baseMode?: BaseRefMode
  customBaseRef?: string
  customTargetRef?: string | null
  reviewFilePathOverride?: string | null
  workspaceMap?: Map<string, string>
  /** When true, awaits Live Cloud reconnection on cold worker startup before emitting ReviewDocument */
  awaitLiveCloud?: boolean
}

function formatShortMirrorTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function buildReviewDocument(
  worktreePath: string,
  preserveExistingOrOpts: boolean | BuildReviewOptions = true
): Promise<{ reviewFilePath: string; document: ReviewDocument }> {
  const opts: BuildReviewOptions =
    typeof preserveExistingOrOpts === 'boolean'
      ? { preserveExisting: preserveExistingOrOpts }
      : preserveExistingOrOpts
  const preserveExisting = opts.preserveExisting ?? true

  const absInput = path.resolve(worktreePath)
  const repoInfo = await inspectRepoBranches(absInput, opts.workspaceMap ?? new Map())
  const repoRoot = repoInfo.repoRoot
  const defaultBranch = repoInfo.defaultBranch

  // Determine target branch & whether we have a writable worktree for it
  let targetBranch = opts.targetBranch?.trim() || ''
  let targetWorktreePath: string | null = null
  let isReadOnly = false

  if (targetBranch) {
    const matched = repoInfo.branches.find((b) => b.name === targetBranch || b.ref === targetBranch)
    if (matched?.worktreePath) {
      targetWorktreePath = matched.worktreePath
      isReadOnly = false
    } else {
      targetWorktreePath = null
      isReadOnly = true
    }
  } else {
    targetWorktreePath = absInput
    const curWt = repoInfo.worktrees.find((w) => w.path === absInput)
    targetBranch = curWt?.branch || (await gitCmd(absInput, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || defaultBranch
    isReadOnly = false
  }

  const liveWorktreePath = targetWorktreePath
  const gitCwd = targetWorktreePath ?? repoRoot
  const { paperSlug } = detectPaperInfo(gitCwd, repoRoot)
  touchRepoCacheMeta(repoRoot)
  if (!isReadOnly && !opts.customTargetRef) {
    activeWorktreeByRepo.set(canonicalPath(repoRoot), gitCwd)
  }

  const branchTag = sanitizeBranchFileTag(targetBranch)
  const mainTex = detectMainTexInDir(gitCwd)
  const { parsed, summary: changelogSource } = await resolveChangelogForBranch(
    repoRoot,
    targetBranch || defaultBranch,
    gitCwd
  )

  const checkpoints = await listBranchCheckpoints(gitCwd, targetBranch || defaultBranch)

  // Always check read-only online mirror status against the real branch worktree
  const remoteMirror = await detectRemoteMirrorStatus({
    storage: activeStorageApi,
    repoRoot,
    worktreePath: gitCwd,
    targetRef: isReadOnly ? targetBranch : 'HEAD',
    mainTex,
    isReadOnly
  }).catch(() => null)

  // Optional explicit right-hand Git ref (tag / commit / online mirror) for read-only A -> B history review
  const customTargetRef =
    typeof opts.customTargetRef === 'string' && opts.customTargetRef.trim()
      ? opts.customTargetRef.trim()
      : undefined
  let resolvedTargetSha: string | null = null
  let targetLabel: string | undefined
  if (customTargetRef) {
    try {
      resolvedTargetSha = (
        await runGit(gitCwd, ['rev-parse', '--verify', `${customTargetRef}^{commit}`])
      ).trim()
    } catch {
      throw new Error(`无法解析目标版本：${customTargetRef}`)
    }
    isReadOnly = true
    const matchedCp = checkpoints.find(
      (c) => c.tag === customTargetRef || c.commit === resolvedTargetSha
    )
    if (matchedCp) {
      targetLabel = `#${matchedCp.passNumber} · ${matchedCp.label}`
    } else if (
      remoteMirror &&
      (customTargetRef === remoteMirror.ref || resolvedTargetSha === remoteMirror.commit)
    ) {
      const stamp = formatShortMirrorTime(remoteMirror.syncedAt)
      targetLabel = stamp ? `线上版 (${stamp})` : `线上版 (${remoteMirror.shortCommit})`
    } else {
      const cleanRef = customTargetRef.replace(/^refs\/(heads|tags)\//, '')
      targetLabel = `${cleanRef} (${resolvedTargetSha.slice(0, 7)})`
    }
  }

  const effectiveTargetRef = resolvedTargetSha ?? (isReadOnly ? targetBranch : 'HEAD')

  // Check cached compiled PDFs for this exact repo + branch
  const branchOutDir = getBranchOutputDir(repoRoot, targetBranch)
  const cachedCleanPdf = path.join(branchOutDir, `${branchTag}_clean.pdf`)
  const cachedDiffPdf = path.join(branchOutDir, `${branchTag}_diff.pdf`)
  const cachedOriginalPdf = path.join(branchOutDir, 'original.pdf')

  const iterationTag = changelogSource.loadedFiles.length > 0 ? parsed.iterationTag : branchTag
  const round = changelogSource.loadedFiles.length > 0 ? parsed.round : branchTag

  const defaultReviewPath = getReviewFilePath(repoRoot, targetBranch, { isReadOnly })
  // CRITICAL: Never overwrite the live writable session JSON when inspecting a read-only A -> B historical target
  const reviewFilePath =
    customTargetRef ? defaultReviewPath : opts.reviewFilePathOverride || defaultReviewPath

  let existing = preserveExisting ? readExistingReviewFile(gitCwd, reviewFilePath) : null
  if (preserveExisting && !isReadOnly) {
    const needsLegacySeed =
      !existing ||
      existing.doc.branch !== targetBranch ||
      !hasSavedReviewProgress(existing.doc)
    if (needsLegacySeed) {
      const legacy = findLegacyWorktreeReviewFile(gitCwd)
      if (legacy && legacy.doc.branch === targetBranch && hasSavedReviewProgress(legacy.doc)) {
        existing = legacy
      }
    }
  }
  const sameComparisonTarget = Boolean(
    existing &&
      !customTargetRef &&
      existing.doc.branch === targetBranch &&
      Boolean(existing.doc.isReadOnly) === isReadOnly
  )

  const desiredBaseMode: BaseRefMode =
    opts.baseMode ?? (sameComparisonTarget ? existing?.doc.baseMode : undefined) ?? 'merge-base'
  const desiredCustomBase =
    desiredBaseMode === 'custom'
      ? opts.customBaseRef !== undefined
        ? opts.customBaseRef
        : sameComparisonTarget
          ? existing?.doc.customBaseRef
          : undefined
      : undefined

  let headCommit = ''
  try {
    headCommit = resolvedTargetSha
      ? resolvedTargetSha.slice(0, 7)
      : (await runGit(gitCwd, ['rev-parse', '--short', isReadOnly ? targetBranch : 'HEAD'])).trim()
  } catch {
    headCommit = ''
  }

  const resolvedBase = await resolveBaseCommit({
    cwd: gitCwd,
    defaultBranch,
    targetRef: effectiveTargetRef,
    baseMode: desiredBaseMode,
    customBaseRef: desiredCustomBase,
    changelogBaseCommit: parsed.baseCommit,
    latestCheckpoint: checkpoints[0] ?? null
  })
  const baseCommit = resolvedBase.baseCommit
  let friendlyBaseLabel = resolvedBase.baseLabel
  if (resolvedBase.baseMode === 'custom') {
    const matchedBaseCp = checkpoints.find(
      (c) => (desiredCustomBase && c.tag === desiredCustomBase) || c.commit === baseCommit
    )
    if (matchedBaseCp) {
      friendlyBaseLabel = `#${matchedBaseCp.passNumber} · ${matchedBaseCp.label} (${baseCommit.slice(0, 7)})`
    } else if (
      remoteMirror &&
      ((desiredCustomBase && desiredCustomBase === remoteMirror.ref) || baseCommit === remoteMirror.commit)
    ) {
      const stamp = formatShortMirrorTime(remoteMirror.syncedAt)
      friendlyBaseLabel = stamp
        ? `线上版 (${stamp} · ${baseCommit.slice(0, 7)})`
        : `线上版 (${baseCommit.slice(0, 7)})`
    }
  }
  const sameBaseAsPrev = Boolean(existing && sameComparisonTarget && existing.doc.baseCommit === baseCommit)

  // Snapshot all existing hunks/images into the durable branch ledger BEFORE rebuilding
  // so switching comparison baselines (`merge-base` <-> `main` <-> custom SHA) never wipes
  // previously accepted items that happen not to appear in the alternate diff.
  let carriedHunkLedger: Record<string, SavedHunkState> | undefined
  let carriedImageLedger: Record<string, SavedImageState> | undefined
  const prevHunkMap = new Map<string, ReviewHunk>()
  const prevImageMap = new Map<string, ReviewImageChange>()
  if (existing && sameComparisonTarget) {
    syncDocDecisionLedger(existing.doc)
    carriedHunkLedger = existing.doc.savedHunkStates ? { ...existing.doc.savedHunkStates } : undefined
    carriedImageLedger = existing.doc.savedImageStates ? { ...existing.doc.savedImageStates } : undefined

    // 1. Hydrate from durable ledger first (survives arbitrary baseline switches)
    for (const [k, s] of Object.entries(carriedHunkLedger ?? {})) {
      prevHunkMap.set(k, {
        hunkId: '',
        file: s.file,
        oldStart: 0,
        oldLines: 0,
        newStart: s.newStart,
        newLines: s.newLines,
        oldText: s.oldText ?? '',
        newText: s.newText,
        ...(s.liveDirection ? { liveDirection: s.liveDirection } : {}),
        contextBefore: s.contextBefore ?? '',
        contextAfter: '',
        wordDiff: [],
        status: s.status,
        feedbackItems: [],
        needsDecision: false,
        draftComment: s.draftComment ?? '',
        latestJobId: s.latestJobId,
        latestProposal: s.latestProposal,
        botChatId: s.botChatId,
        botChatBotId: s.botChatBotId,
        appliedAiNotes: s.appliedAiNotes,
        reopenedAfterEdit: s.reopenedAfterEdit,
        acceptedText: s.acceptedText,
        acceptedAt: s.acceptedAt,
        acceptedCommit: s.acceptedCommit
      })
    }
    for (const [fileKey, s] of Object.entries(carriedImageLedger ?? {})) {
      prevImageMap.set(fileKey, {
        imageId: '',
        file: s.file,
        changeKind: 'modified',
        format: '',
        texRefs: [],
        status: s.status,
        contentHash: s.contentHash,
        newFileHash: s.newFileHash,
        reopenedAfterEdit: s.reopenedAfterEdit,
        draftComment: s.draftComment ?? '',
        latestJobId: s.latestJobId,
        botChatId: s.botChatId,
        botChatBotId: s.botChatBotId
      })
    }

    // 2. Overlay current view's hunks/images (positional hunkId/imageId keys ONLY when baseCommit is identical)
    for (const h of existing.doc.hunks) {
      prevHunkMap.set(hunkLedgerKey(h.file, h.newText, h.oldText, h.contextBefore), h)
      if (sameBaseAsPrev) prevHunkMap.set(h.hunkId, h)
    }
    for (const img of existing.doc.imageChanges ?? []) {
      prevImageMap.set(img.file, img)
      if (sameBaseAsPrev) prevImageMap.set(img.imageId, img)
    }
  }

  const resolvedProj = activeOrcaApi
    ? await resolveProjectBinding(activeOrcaApi, repoRoot, paperSlug).catch(() => ({
        binding: null,
        platform: null
      }))
    : { binding: existing?.doc.remoteBinding ?? null, platform: null }
  const resolvedBinding = resolvedProj.binding

  // Prevent cold-worker fallback to legacy offline Git mode after Orca idle-reap or plugin reload:
  // if this session was using Live Cloud (or `awaitLiveCloud` was requested on a configured binding),
  // reconnect Socket.IO FIRST before computing hunks so the UI never flashes stale offline-mirror state.
  const repoKeyForLive = canonicalPath(repoRoot)
  const shouldEnsureLiveBeforeBuild = Boolean(
    !isReadOnly &&
      !customTargetRef &&
      resolvedBase.baseMode !== 'custom' &&
      process.env.LATEX_REVISE_STUDIO_DISABLE_AUTO_LIVE !== '1' &&
      activeOrcaApi &&
      activeLiveCollab &&
      !liveDisabledRepos.has(repoKeyForLive) &&
      resolvedBinding?.cookieConfigured &&
      (existing?.doc.isLiveCloudBaseline || opts.awaitLiveCloud) &&
      !activeLiveCollab.getState(repoRoot)?.connected
  )
  if (shouldEnsureLiveBeforeBuild && activeOrcaApi && activeLiveCollab && resolvedBinding) {
    const { cookie } = await resolveActiveCookie(activeOrcaApi, resolvedProj.platform).catch(() => ({
      cookie: ''
    }))
    if (cookie) {
      activeLiveCollab.ensureStarted({
        repoRoot,
        baseUrl: resolvedBinding.baseUrl,
        projectId: resolvedBinding.projectId,
        projectUrl: resolvedBinding.projectUrl,
        platformLabel: resolvedBinding.platformLabel,
        cookie,
        ...(liveAutoAbsorbPrefs.has(repoKeyForLive)
          ? { autoAbsorb: liveAutoAbsorbPrefs.get(repoKeyForLive) }
          : {})
      })
      const waitDeadline = Date.now() + 6_500
      while (Date.now() < waitDeadline) {
        const st = activeLiveCollab.getState(repoRoot)
        if (!st || st.connected || (!st.connecting && st.error)) break
        await new Promise((r) => setTimeout(r, 80))
      }
    }
  }

  const liveCloudState = activeLiveCollab?.getState(repoRoot) ?? null
  const liveCloudDocs = activeLiveCollab?.getAllCloudDocs(repoRoot) ?? null
  const hasLiveOnlineDocs = Boolean(
    liveCloudDocs && liveCloudDocs.size > 0 && liveCloudState?.connected
  )
  if (hasLiveOnlineDocs && liveCloudDocs) {
    // Persist latest live cloud snapshot in OS cache so temporary network/cookie loss never regresses to legacy Git merge-base
    writeAllCloudDocSnapshots(repoRoot, liveCloudDocs)
  }
  const cachedCloudSnapshot =
    !hasLiveOnlineDocs && resolvedBinding ? readAllCloudDocSnapshots(repoRoot) : null
  const cloudDocs = hasLiveOnlineDocs
    ? liveCloudDocs
    : cachedCloudSnapshot && cachedCloudSnapshot.docs.size > 0
      ? cachedCloudSnapshot.docs
      : null
  const useLiveCloudBaseline = Boolean(
    !isReadOnly &&
      !customTargetRef &&
      resolvedBase.baseMode !== 'custom' &&
      cloudDocs &&
      cloudDocs.size > 0
  )
  const isOfflineCloudSnapshot = Boolean(useLiveCloudBaseline && !hasLiveOnlineDocs)
  const offlineCloudSnapshotAt =
    isOfflineCloudSnapshot && cachedCloudSnapshot
      ? new Date(cachedCloudSnapshot.updatedAt).toISOString()
      : undefined

  // In Live Cloud mode, compare binary images & auxiliary files against the latest synced remote mirror
  // (or latest milestone checkpoint) rather than an ancient multi-round branch merge-base.
  const effectiveCollectBaseCommit = useLiveCloudBaseline
    ? (remoteMirror?.commit || checkpoints[0]?.commit || baseCommit)
    : baseCommit
  const sameCollectBaseAsPrev = useLiveCloudBaseline
    ? Boolean(existing && sameComparisonTarget && existing.doc.isLiveCloudBaseline)
    : sameBaseAsPrev

  const collected = await collectAllChanges({
    cwd: gitCwd,
    baseCommit: effectiveCollectBaseCommit,
    targetRef: effectiveTargetRef,
    isReadOnly,
    mainTex,
    previousImages: prevImageMap,
    sameBaseCommit: sameCollectBaseAsPrev
  })

  let effectiveRawHunks: RawDiffHunk[] = collected.rawHunks
  const liveDirectionMap = new Map<string, LiveDirectionKind>()
  const liveBaseTextMap = new Map<string, string>()
  if (useLiveCloudBaseline && cloudDocs) {
    const liveHunks: RawDiffHunk[] = []
    const handledFiles = new Set<string>()
    for (const [relFile, cDoc] of cloudDocs.entries()) {
      handledFiles.add(relFile)
      const absLocal = path.join(gitCwd, relFile)
      if (!fs.existsSync(absLocal)) {
        const cachedAnchor = readSyncedAnchorText(repoRoot, relFile)
        const dir: LiveDirectionKind =
          cachedAnchor === null || cachedAnchor === '' ? 'cloud-to-local' : 'local-to-cloud'
        const cleanCloud = cDoc.text.replace(/\r\n/g, '\n').replace(/\n$/, '')
        const lineCount = cleanCloud ? cleanCloud.split('\n').length : 0
        if (lineCount > 0) {
          const rawHunk: RawDiffHunk = {
            file: relFile,
            oldStart: 1,
            oldLines: lineCount,
            newStart: 1,
            newLines: 0,
            oldText: cleanCloud,
            newText: '',
            contextBefore: '',
            contextAfter: '',
            ...(dir === 'local-to-cloud' ? { isDeletedFile: true } : {})
          }
          liveHunks.push(rawHunk)
          liveDirectionMap.set(`${relFile}::1::1`, dir)
        }
        continue
      }
      const localText = fs.readFileSync(absLocal, 'utf8')
      const anchorText = await ensureSyncedAnchorForFile({
        repoRoot,
        gitCwd,
        baseCommit,
        relFile,
        cloudText: cDoc.text,
        localText
      })
      const threeWayItems = buildLiveThreeWayHunks({
        file: relFile,
        baseText: anchorText,
        cloudText: cDoc.text,
        localText
      })
      for (const item of threeWayItems) {
        liveHunks.push(item.rawHunk)
        const key = `${item.rawHunk.file}::${item.rawHunk.oldStart}::${item.rawHunk.newStart}`
        liveDirectionMap.set(key, item.liveDirection)
        if (item.rawHunk.baseText !== undefined) {
          liveBaseTextMap.set(key, item.rawHunk.baseText)
        }
      }
    }
    for (const rh of collected.rawHunks) {
      if (!handledFiles.has(rh.file)) {
        liveHunks.push(rh)
        liveDirectionMap.set(`${rh.file}::${rh.oldStart}::${rh.newStart}`, 'local-to-cloud')
      }
    }
    effectiveRawHunks = liveHunks
    if (isOfflineCloudSnapshot) {
      const snapStamp = formatShortMirrorTime(offlineCloudSnapshotAt)
      friendlyBaseLabel = `🟠 云端离线快照${snapStamp ? ` (${snapStamp})` : ''}`
    } else {
      friendlyBaseLabel = `🟢 云端实时 (${resolvedBinding?.platformLabel || 'Overleaf'})`
    }
  }

  const sameLiveOrGitBase = useLiveCloudBaseline
    ? Boolean(existing && sameComparisonTarget && existing.doc.isLiveCloudBaseline)
    : sameBaseAsPrev

  // Do not let old auto-discovered repo changelog*.md files pollute Live Cloud co-editing unless explicitly bound
  const effectiveParsed =
    useLiveCloudBaseline && changelogSource.mode !== 'bound'
      ? { ...parsed, items: [], verifyWithAdvisor: [] }
      : parsed

  const { hunks: metaHunks, unmatchedDecisions } = attachMetadataToHunks(
    effectiveRawHunks,
    effectiveParsed,
    sameComparisonTarget ? prevHunkMap : undefined,
    { sameBaseCommit: sameLiveOrGitBase }
  )
  let effectiveImageChanges = collected.imageChanges
  let effectiveOtherFiles = collected.otherFiles
  if (useLiveCloudBaseline && !isReadOnly && !customTargetRef && activeOrcaApi) {
    const syncedRawStates = await readLastSyncedRawFileStates(activeOrcaApi.storage, repoRoot)
    if (Object.keys(syncedRawStates).length > 0) {
      effectiveImageChanges = collected.imageChanges
        .filter((im) => {
          const curState = im.changeKind === 'deleted' ? '__DELETED__' : (im.newFileHash || '')
          return !(curState && syncedRawStates[im.file] === curState)
        })
        .map((im, idx) => ({
          ...im,
          imageId: `IMG${String(idx + 1).padStart(2, '0')}`
        }))
      effectiveOtherFiles = collected.otherFiles.filter((of) => {
        if (of.changeKind === 'deleted') return syncedRawStates[of.file] !== '__DELETED__'
        const abs = path.join(gitCwd, of.file)
        if (!fs.existsSync(abs)) return true
        try {
          const sha = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex')
          return syncedRawStates[of.file] !== sha
        } catch {
          return true
        }
      })
    }
  }

  const metaImages = attachMetadataToImageChanges(effectiveImageChanges, effectiveParsed)

  const provenance = await collectProvenanceForDiff({
    cwd: gitCwd,
    baseCommit: effectiveCollectBaseCommit,
    targetRef: effectiveTargetRef,
    isReadOnly,
    hunks: metaHunks,
    images: metaImages,
    changelogDraftCommit: effectiveParsed.draftCommit
  })
  const { hunks, images: finalImageChanges } = mergeGitProvenance(
    metaHunks,
    metaImages,
    provenance
  )

  // Attach v1.0 4-actor provenance, milestone actor summaries, live direction & nearby collaborator cursors
  const provEntries = readProvenanceLedger(repoRoot)
  for (const cp of checkpoints) {
    const summary = summarizeActorsForMilestone(provEntries, cp.tag)
    if (summary.length > 0) {
      cp.actorsSummary = summary
    }
  }
  const targetMilestoneCp = customTargetRef
    ? checkpoints.find((c) => c.tag === customTargetRef || c.commit === resolvedTargetSha)
    : undefined
  const activeCollabs = (liveCloudState?.collaborators ?? []).filter((c) => c.connected && !c.isSelf)

  for (const h of hunks) {
    let liveDir = useLiveCloudBaseline
      ? liveDirectionMap.get(`${h.file}::${h.oldStart}::${h.newStart}`)
      : undefined
    const rawBase =
      useLiveCloudBaseline && liveDir
        ? liveBaseTextMap.get(`${h.file}::${h.oldStart}::${h.newStart}`)
        : undefined
    let precomputedThreeWay: ReturnType<typeof computeThreeWayDiff> | undefined
    if (liveDir === 'bidirectional-conflict' && rawBase !== undefined) {
      const tw = computeThreeWayDiff(rawBase, h.oldText, h.newText)
      if (tw.stats.cloudOnlyCount === 0 && tw.stats.trueConflictCount === 0 && tw.stats.localOnlyCount > 0) {
        liveDir = 'local-to-cloud'
      } else if (tw.stats.localOnlyCount === 0 && tw.stats.trueConflictCount === 0 && tw.stats.cloudOnlyCount > 0) {
        liveDir = 'cloud-to-local'
      } else {
        precomputedThreeWay = tw
      }
    }
    if (liveDir) {
      h.liveDirection = liveDir
    }
    if (liveDir === 'cloud-to-local') {
      // An unabsorbed incoming cloud edit must NEVER inherit `accepted` from an earlier push of the same local paragraph
      // (when previously pushed, `savedHunkStates` keyed on `(file, newText)` stored `status: 'accepted'`, and local `newText` is still identical!)
      h.status = 'pending'
      h.reopenedAfterEdit = undefined
      h.acceptedText = undefined
      h.acceptedAt = undefined
      h.acceptedCommit = undefined
      // Strip local `git log -L` commit provenance from pure incoming cloud edits so old local sync commits aren't misattributed
      h.feedbackItems = h.feedbackItems.filter((f) => f.origin !== 'git-commit')
      // Clean up any legacy empty-string baseTextHash (`811c9dc59e3779b1`) proposal misattached from an unrelated deletion hunk
      if (
        h.oldText.trim() === '' &&
        h.newText.trim() === '' &&
        h.latestProposal?.hunkId &&
        h.latestProposal.hunkId !== h.hunkId
      ) {
        h.latestProposal = undefined
        h.latestJobId = undefined
        h.botChatId = undefined
        h.botChatBotId = undefined
      }
    } else if (useLiveCloudBaseline && (h.status === 'accepted' || h.status === 'reverted')) {
      const prevEntry = prevHunkMap.get(hunkLedgerKey(h.file, h.newText, h.oldText, h.contextBefore))
      const cloudChangedSinceAccept =
        !prevEntry?.oldText ||
        prevEntry.oldText !== h.oldText ||
        (liveDir === 'bidirectional-conflict' && prevEntry.liveDirection !== 'bidirectional-conflict')
      if (cloudChangedSinceAccept) {
        h.status = 'pending'
        h.reopenedAfterEdit = undefined
      }
    }
    const nearby = activeCollabs.filter(
      (c) =>
        c.file === h.file &&
        c.row !== undefined &&
        c.row >= h.oldStart - 12 &&
        c.row <= h.oldStart + Math.max(1, h.oldLines) + 12
    )
    if (nearby.length > 0) {
      h.nearbyCollaborators = nearby
    }

    const candidateProvEntries =
      liveDir === 'cloud-to-local'
        ? provEntries.filter((e) => e.actorKind === 'cloud-collaborator')
        : liveDir === 'local-to-cloud'
          ? provEntries.filter((e) => e.actorKind !== 'cloud-collaborator')
          : provEntries

    const matchedProv = matchProvenanceForHunk({
      entries: candidateProvEntries,
      file: h.file,
      newText: liveDir === 'cloud-to-local' ? h.oldText : h.newText,
      oldText: liveDir === 'cloud-to-local' ? h.newText : h.oldText,
      newStart: liveDir === 'cloud-to-local' ? h.oldStart : h.newStart,
      milestoneTag: targetMilestoneCp?.tag
    })

    if (liveDir === 'bidirectional-conflict') {
      const cDoc = cloudDocs?.get(h.file)
      if (rawBase !== undefined) {
        h.baseText = rawBase
        const threeWay = precomputedThreeWay ?? computeThreeWayDiff(rawBase, h.oldText, h.newText)
        h.threeWayDiff = threeWay.segments
        h.threeWayStats = threeWay.stats
      }
      h.actorKind = 'merged'
      h.actorName = cDoc?.lastEditedBy ? `${cDoc.lastEditedBy} ⇄ 本地修改` : '云端 ⇄ 本地同段修改'
      h.actorColor = cDoc?.lastEditedColor || '#f59e0b'
    } else if (liveDir === 'cloud-to-local') {
      const cloudProv =
        (matchedProv?.actorKind === 'cloud-collaborator' ? matchedProv : null) ??
        provEntries.find(
          (e) =>
            e.file === h.file &&
            e.actorKind === 'cloud-collaborator' &&
            (e.lineHint === undefined || Math.abs(e.lineHint - h.oldStart) <= 15)
        )
      const cDoc = cloudDocs?.get(h.file)
      h.actorKind = 'cloud-collaborator'
      h.actorName = cloudProv?.actorName || cDoc?.lastEditedBy || '线上协作者'
      h.actorColor = cloudProv?.actorColor || cDoc?.lastEditedColor || '#8b5cf6'
      h.actorSummary = cloudProv?.summary || '云端新修改（可一键同步到本地）'
      h.actorTimestamp = cloudProv?.timestamp || cDoc?.lastEditedAt
    } else if (matchedProv) {
      h.actorKind = matchedProv.actorKind
      h.actorName = matchedProv.actorName
      if (matchedProv.actorColor) h.actorColor = matchedProv.actorColor
      if (matchedProv.summary) h.actorSummary = matchedProv.summary
      h.actorTimestamp = matchedProv.timestamp
    } else if (
      (h.appliedAiNotes?.length ?? 0) > 0 ||
      h.sourceKind === 'studio-ai' ||
      h.sourceKind === 'changelog'
    ) {
      const lastAi = h.appliedAiNotes?.[h.appliedAiNotes.length - 1]
      h.actorKind = 'ai-bot'
      h.actorName = lastAi
        ? lastAi.runner === 'orca-bot'
          ? 'AI Bot'
          : lastAi.runner
        : h.feedbackItems[0]?.author || 'AI 修订'
      const sum = lastAi?.comment || h.feedbackItems[0]?.rationale?.slice(0, 90)
      if (sum) h.actorSummary = sum
      if (lastAi?.appliedAt) h.actorTimestamp = lastAi.appliedAt
    } else if (
      !liveDir &&
      h.feedbackItems.some((f) => f.origin === 'git-commit' && /Online sync|线上同步/i.test(f.rationale))
    ) {
      h.actorKind = 'cloud-collaborator'
      h.actorName = '线上修改'
    } else {
      h.actorKind = 'local-author'
      h.actorName = '作者手动修改'
    }
  }

  const worktreeFingerprint = await computeWorktreeFingerprint({
    cwd: gitCwd,
    baseCommit,
    targetRef: effectiveTargetRef,
    isReadOnly,
    mainTex
  })

  const cloudBaselineStamp =
    useLiveCloudBaseline && cloudDocs
      ? computeCloudDocsStamp(cloudDocs, effectiveCollectBaseCommit)
      : null

  const probeDocForOrigStamp = {
    repoRoot,
    worktreePath: gitCwd,
    branch: targetBranch,
    baseCommit,
    mainTex,
    isLiveCloudBaseline: useLiveCloudBaseline
  } as ReviewDocument
  const diskOrigStamp = readOriginalPdfBuiltStamp(probeDocForOrigStamp)

  // Manual PDF ownership: keep existing PDF paths only if they match this branch or came from round outputs,
  // and always preserve pdfBuiltForBranch/Base/Fingerprint so UI can show exact ownership & staleness.
  // In Live Cloud mode, discard legacy pre-v1.4 `original.pdf` compiled from an ancient Git `baseCommit`
  // (`!diskOrigStamp?.startsWith('live-cloud:')`) so switching to Cloud PDF immediately compiles real cloud text.
  const existingClean =
    sameComparisonTarget && existing?.doc.cleanPdfPath && fs.existsSync(existing.doc.cleanPdfPath)
      ? existing.doc.cleanPdfPath
      : fs.existsSync(cachedCleanPdf)
        ? cachedCleanPdf
        : null
  const existingDiff =
    sameComparisonTarget && existing?.doc.diffPdfPath && fs.existsSync(existing.doc.diffPdfPath)
      ? existing.doc.diffPdfPath
      : fs.existsSync(cachedDiffPdf)
        ? cachedDiffPdf
        : null
  const canKeepOrigPdf = useLiveCloudBaseline
    ? Boolean(diskOrigStamp && diskOrigStamp.startsWith('live-cloud:'))
    : sameBaseAsPrev
  const existingOrig =
    canKeepOrigPdf && existing?.doc.originalPdfPath && fs.existsSync(existing.doc.originalPdfPath)
      ? existing.doc.originalPdfPath
      : canKeepOrigPdf && fs.existsSync(cachedOriginalPdf)
        ? cachedOriginalPdf
        : null

  const cleanPdfPath = existingClean
  const diffPdfPath = existingDiff
  const originalPdfPath = existingOrig
  const originalPdfBuiltForStamp = existingOrig ? diskOrigStamp : null

  const pdfBuiltForBranch = sameComparisonTarget
    ? (existing?.doc.pdfBuiltForBranch ?? (cleanPdfPath || diffPdfPath ? targetBranch : null))
    : cleanPdfPath || diffPdfPath
      ? targetBranch
      : null
  const pdfBuiltForBase = sameComparisonTarget
    ? (existing?.doc.pdfBuiltForBase ?? (diffPdfPath ? baseCommit : null))
    : diffPdfPath
      ? baseCommit
      : null
  const pdfBuiltFingerprint = sameComparisonTarget ? (existing?.doc.pdfBuiltFingerprint ?? null) : null

  const doc: ReviewDocument = {
    schemaVersion: 1,
    worktreePath: gitCwd,
    repoRoot,
    defaultBranch,
    targetRef: resolvedTargetSha ?? targetBranch,
    ...(customTargetRef ? { customTargetRef } : {}),
    ...(targetLabel ? { targetLabel } : {}),
    ...(liveWorktreePath ? { liveWorktreePath } : {}),
    isReadOnly,
    baseMode: resolvedBase.baseMode,
    baseLabel: friendlyBaseLabel,
    ...(desiredCustomBase ? { customBaseRef: desiredCustomBase } : {}),
    availableBranches: repoInfo.branches,
    revisionsDir: '',
    paperSlug,
    round,
    iterationTag,
    branch: targetBranch || defaultBranch,
    baseCommit,
    headCommit,
    mainTex,
    cleanPdfPath,
    diffPdfPath,
    originalPdfPath,
    pdfBuiltForBranch,
    pdfBuiltForBase,
    pdfBuiltFingerprint,
    cloudBaselineStamp,
    originalPdfBuiltForStamp,
    worktreeFingerprint,
    changelogPath:
      changelogSource.loadedFiles.length > 0
        ? changelogSource.loadedFiles[changelogSource.loadedFiles.length - 1].path
        : null,
    changelogSource,
    generatedAt: Date.now(),
    hunks,
    imageChanges: finalImageChanges,
    otherFiles: effectiveOtherFiles,
    unmatchedDecisions,
    verifyWithAdvisor: effectiveParsed.verifyWithAdvisor,
    lastCompileSummary: sameComparisonTarget ? existing?.doc.lastCompileSummary : undefined,
    recentSnapshots: sameComparisonTarget ? existing?.doc.recentSnapshots : undefined,
    checkpoints,
    remoteBinding: resolvedBinding,
    remoteMirror,
    liveCloud: liveCloudState,
    isLiveCloudBaseline: useLiveCloudBaseline,
    ...(isOfflineCloudSnapshot ? { isOfflineCloudSnapshot: true } : {}),
    ...(offlineCloudSnapshotAt ? { offlineCloudSnapshotAt } : {}),
    provenanceEntries: provEntries.slice(0, 60),
    ...(carriedHunkLedger ? { savedHunkStates: carriedHunkLedger } : {}),
    ...(carriedImageLedger ? { savedImageStates: carriedImageLedger } : {})
  }

  writeReviewFileAtomic(reviewFilePath, doc)
  // Strip worker-only persistence ledgers from IPC payloads to stay well below Orca's 256 KiB post limit
  const { savedHunkStates: _sh, savedImageStates: _si, ...clientDoc } = doc
  return { reviewFilePath, document: clientDoc }
}

function postSessionUpdatedSafe(
  orca: OrcaWorkerApi,
  payload: {
    worktreePath: string
    document: ReviewDocument
    autoSynced?: boolean
    liveCloudDiffUpdated?: boolean
  }
): void {
  const leanDoc = stripDecisionLedgers(payload.document)
  if (leanDoc.worktreePath && !leanDoc.customTargetRef && !leanDoc.isReadOnly) {
    latestClientDocs.set(canonicalPath(leanDoc.worktreePath), leanDoc)
  }
  const fullEvent = toCleanJson({
    ...payload,
    generatedAt: leanDoc.generatedAt,
    document: leanDoc
  })
  try {
    const byteLen = Buffer.byteLength(JSON.stringify(fullEvent), 'utf8')
    if (byteLen > 235_000) {
      orca.panels.post(
        'studio.sessionUpdated',
        toCleanJson({
          worktreePath: payload.worktreePath,
          generatedAt: leanDoc.generatedAt,
          reloadRequired: true,
          ...(payload.autoSynced ? { autoSynced: true } : {}),
          ...(payload.liveCloudDiffUpdated ? { liveCloudDiffUpdated: true } : {})
        })
      )
      return
    }
  } catch {
    // fallback to normal post
  }
  orca.panels.post('studio.sessionUpdated', fullEvent)
}

function resolveBuildDiffScript(): string | null {
  const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lib/build_diff.sh')
  return fs.existsSync(bundled) ? bundled : null
}

let activeScheduler: ParallelRefinementScheduler | null = null
let activePdfBridge: PdfBridge | null = null
const activeRemoteTimers = new Set<ReturnType<typeof setInterval>>()
const activeFsWatchers = new Set<fs.FSWatcher>()
const activeDebounceTimers = new Set<ReturnType<typeof setTimeout>>()

export default function activate(orca: OrcaWorkerApi): void {
  activeOrcaApi = orca
  activeStorageApi = orca.storage
  const pdfBridge = new PdfBridge()
  activePdfBridge = pdfBridge
  const relay = new PairedServerRelay()

  const scheduleLiveCloudDiffRefresh = (repoKey: string) => {
    const prev = liveCloudDiffRefreshTimers.get(repoKey)
    if (prev) {
      clearTimeout(prev)
      activeDebounceTimers.delete(prev)
    }
    const timer = setTimeout(() => {
      liveCloudDiffRefreshTimers.delete(repoKey)
      activeDebounceTimers.delete(timer)
      const worktreePath = activeWorktreeByRepo.get(repoKey) || repoKey
      if (!fs.existsSync(worktreePath)) return
      const curSession = readExistingReviewFile(
        worktreePath,
        activeReviewFiles.get(path.resolve(worktreePath))
      )
      if (curSession?.doc.isReadOnly || curSession?.doc.customTargetRef) return

      void withWriteLock(worktreePath, async () => {
        const latestSession = readExistingReviewFile(
          worktreePath,
          activeReviewFiles.get(path.resolve(worktreePath))
        )
        if (latestSession?.doc.isReadOnly || latestSession?.doc.customTargetRef) return
        const rebuilt = await buildReviewDocument(worktreePath, {
          preserveExisting: true,
          targetBranch: latestSession?.doc.branch,
          baseMode: latestSession?.doc.baseMode,
          customBaseRef: latestSession?.doc.customBaseRef,
          reviewFilePathOverride: latestSession?.path
        })
        activeReviewFiles.set(path.resolve(rebuilt.document.worktreePath), rebuilt.reviewFilePath)
        const cleanDoc = toCleanJson(rebuilt.document)
        postSessionUpdatedSafe(orca, {
          worktreePath: cleanDoc.worktreePath,
          document: cleanDoc,
          autoSynced: false,
          liveCloudDiffUpdated: true
        })
      }).catch(() => {})
    }, 180)
    liveCloudDiffRefreshTimers.set(repoKey, timer)
    activeDebounceTimers.add(timer)
  }

  const scheduleCloudAutoAbsorb = (repoKey: string, relFile: string) => {
    if (!activeLiveCollab?.isAutoAbsorbEnabled(repoKey)) return
    const idleMs = Math.max(
      150,
      Number(process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_MS ?? 5_000) || 5_000
    )
    const timerKey = `${repoKey}::${relFile}`
    const prevTimer = liveAutoAbsorbTimers.get(timerKey)
    if (prevTimer) {
      clearTimeout(prevTimer)
      activeDebounceTimers.delete(prevTimer)
    }
    const timer = setTimeout(() => {
      liveAutoAbsorbTimers.delete(timerKey)
      activeDebounceTimers.delete(timer)
      const worktreePath = activeWorktreeByRepo.get(repoKey) || repoKey
      if (!fs.existsSync(worktreePath)) return

      // Guard: pause auto-absorb while any AI Bot job is actively running or queued on this worktree
      if (
        activeScheduler &&
        activeScheduler
          .listJobs(worktreePath)
          .some((j) => j.status === 'queued' || j.status === 'running')
      ) {
        scheduleCloudAutoAbsorb(repoKey, relFile)
        return
      }

      void (async () => {
        try {
          await withWriteLock(worktreePath, async () => {
            const cloudText = activeLiveCollab?.getCloudDocText(repoKey, relFile) ?? null
            if (cloudText === null) return
            const absLocal = path.join(worktreePath, relFile)
            if (!fs.existsSync(absLocal)) return
            const localText = fs.readFileSync(absLocal, 'utf8')
            const curSession = readExistingReviewFile(
              worktreePath,
              activeReviewFiles.get(path.resolve(worktreePath))
            )
            if (curSession?.doc.isReadOnly || curSession?.doc.customTargetRef) return

            const baseText = await ensureSyncedAnchorForFile({
              repoRoot: repoKey,
              gitCwd: worktreePath,
              baseCommit: curSession?.doc.baseCommit || 'HEAD',
              relFile,
              cloudText,
              localText
            })
            const rec = reconcileThreeWayDocument({
              baseText,
              cloudText,
              localText,
              autoAbsorbUntouched: true
            })
            if (rec.nextBaseText !== baseText) {
              writeSyncedAnchorText(repoKey, relFile, rec.nextBaseText)
            }
            if (rec.localModified) {
              const finalLocal = localText.includes('\r\n')
                ? rec.nextLocalText.replace(/\n/g, '\r\n')
                : rec.nextLocalText
              fs.writeFileSync(absLocal, finalLocal, 'utf8')
            }
            const rebuilt = await buildReviewDocument(worktreePath, {
              preserveExisting: true,
              targetBranch: curSession?.doc.branch,
              baseMode: curSession?.doc.baseMode,
              customBaseRef: curSession?.doc.customBaseRef,
              reviewFilePathOverride: curSession?.path
            })
            activeReviewFiles.set(path.resolve(rebuilt.document.worktreePath), rebuilt.reviewFilePath)
            const cleanDoc = toCleanJson(rebuilt.document)
            postSessionUpdatedSafe(orca, {
              worktreePath: cleanDoc.worktreePath,
              document: cleanDoc,
              autoSynced: true
            })
          })
        } catch {
          // Non-fatal background auto-absorb error
        }
      })()
    }, idleMs)
    liveAutoAbsorbTimers.set(timerKey, timer)
    activeDebounceTimers.add(timer)
  }

  const liveCollab = new LiveCollabManager({
    onStateChanged: (repoKey, state) => {
      const wt = activeWorktreeByRepo.get(repoKey) || repoKey
      orca.panels.post('studio.liveCloudUpdated', toCleanJson({ worktreePath: wt, liveCloud: state }))
      // Refresh active session whenever live connection transitions to connected so baseline switches immediately
      if (state.connected && fs.existsSync(wt)) {
        const initialDocs = liveCollab.getAllCloudDocs(repoKey)
        if (initialDocs && initialDocs.size > 0) {
          writeAllCloudDocSnapshots(repoKey, initialDocs)
        }
        const cur = readExistingReviewFile(wt, activeReviewFiles.get(path.resolve(wt)))
        if (
          cur &&
          !cur.doc.isReadOnly &&
          !cur.doc.customTargetRef &&
          (!cur.doc.isLiveCloudBaseline || cur.doc.isOfflineCloudSnapshot)
        ) {
          void buildReviewDocument(wt, {
            preserveExisting: true,
            targetBranch: cur.doc.branch,
            baseMode: cur.doc.baseMode,
            customBaseRef: cur.doc.customBaseRef,
            reviewFilePathOverride: cur.path
          })
            .then((rebuilt) => {
              const cleanDoc = toCleanJson(rebuilt.document)
              postSessionUpdatedSafe(orca, {
                worktreePath: cleanDoc.worktreePath,
                document: cleanDoc,
                autoSynced: true
              })
            })
            .catch(() => {})
        }
      }
    },
    onCloudDocUpdated: (repoKey, ev) => {
      writeCloudDocSnapshot(repoKey, ev.file, ev.text)
      const snippet =
        ev.newSnippet ||
        ev.text.split('\n')[Math.max(0, ev.lineHint - 1)]?.slice(0, 200) ||
        ''
      const prov = appendProvenanceEntry(repoKey, {
        file: ev.file,
        actorKind: 'cloud-collaborator',
        actorName: ev.actorName || '线上协作者',
        actorColor: ev.actorColor,
        summary: `云端实时修改 L${ev.lineHint}`,
        oldSnippet: ev.oldSnippet,
        newSnippet: snippet,
        lineHint: ev.lineHint
      })
      liveCollab.recordRecentCloudEdit(repoKey, prov)
      scheduleLiveCloudDiffRefresh(repoKey)
      if (liveCollab.isAutoAbsorbEnabled(repoKey)) {
        scheduleCloudAutoAbsorb(repoKey, ev.file)
      }
    }
  })
  activeLiveCollab = liveCollab

  const maybeAutoConnectLiveCloud = async (doc: ReviewDocument): Promise<void> => {
    if (process.env.LATEX_REVISE_STUDIO_DISABLE_AUTO_LIVE === '1') return
    if (doc.isReadOnly || doc.customTargetRef) return
    const repoRoot = doc.repoRoot || doc.worktreePath
    const repoKey = canonicalPath(repoRoot)
    if (liveDisabledRepos.has(repoKey)) return
    const { binding, platform } = await resolveProjectBinding(orca, repoRoot, doc.paperSlug)
    if (!binding || !binding.cookieConfigured) return
    const { cookie } = await resolveActiveCookie(orca, platform)
    if (!cookie) return
    liveCollab.ensureStarted({
      repoRoot,
      baseUrl: binding.baseUrl,
      projectId: binding.projectId,
      projectUrl: binding.projectUrl,
      platformLabel: binding.platformLabel,
      cookie,
      ...(liveAutoAbsorbPrefs.has(repoKey) ? { autoAbsorb: liveAutoAbsorbPrefs.get(repoKey) } : {})
    })
  }
  // Quietly prune cache entries belonging to deleted repos or expired temp blobs
  try {
    pruneStaleCache()
  } catch {
    // Non-fatal
  }
  const remoteJobToEnv = new Map<string, string>()
  const activeJobPollers = new Map<string, ReturnType<typeof setInterval>>()
  const activeOrigPollers = new Map<string, ReturnType<typeof setInterval>>()

  const stopTimer = (map: Map<string, ReturnType<typeof setInterval>>, key: string) => {
    const t = map.get(key)
    if (t) {
      clearInterval(t)
      activeRemoteTimers.delete(t)
      map.delete(key)
    }
  }

  const watchRemoteJobs = (envName: string, worktreePath: string) => {
    const key = `${envName}|${worktreePath}`
    if (activeJobPollers.has(key)) return
    const prevStates = new Map<string, string>()
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      if (ticks > 420) {
        stopTimer(activeJobPollers, key)
        return
      }
      void (async () => {
        try {
          const res = await relay.request<{ jobs: RefinementJob[] }>(
            envName,
            'studio.getJobs',
            { worktreePath },
            15_000
          )
          const rJobs = res.jobs ?? []
          for (const j of rJobs) remoteJobToEnv.set(j.jobId, envName)

          let changed = false
          let finishedAny = false
          for (const j of rJobs) {
            const prev = prevStates.get(j.jobId)
            if (prev !== j.status) {
              changed = true
              const transitionedFromActive = prev === 'queued' || prev === 'running'
              if (j.status === 'ready' || (transitionedFromActive && j.status === 'failed')) {
                finishedAny = true
                if (transitionedFromActive) {
                  void orca.host
                    .call('notifications.show', {
                      title: j.status === 'ready' ? `${j.hunkId} 的新版本可以看了` : `${j.hunkId} 没有改成`,
                      body:
                        j.status === 'ready'
                          ? j.proposal?.rationale?.slice(0, 120) || '在审阅台里对比后决定是否写入。'
                          : (j.error || '打开审阅台查看原因。').slice(0, 140)
                    })
                    .catch(() => {})
                }
              }
              prevStates.set(j.jobId, j.status)
            }
          }

          if (changed) {
            orca.panels.post('studio.jobsUpdated', toCleanJson({ worktreePath, jobs: rJobs }))
          }
          if (finishedAny) {
            const refreshed = await relay.request<{ document: ReviewDocument; jobs: RefinementJob[] }>(
              envName,
              'studio.refreshSession',
              { worktreePath, preserveDecisions: true },
              25_000
            )
            if (refreshed.document) {
              relay.rememberWorktree(worktreePath, envName, [
                refreshed.document.cleanPdfPath,
                refreshed.document.diffPdfPath,
                refreshed.document.originalPdfPath
              ])
              postSessionUpdatedSafe(orca,
                toCleanJson({ worktreePath, document: refreshed.document })
              )
            }
          }

          const hasActive = rJobs.some((j) => j.status === 'queued' || j.status === 'running')
          if (!hasActive && ticks >= 2) {
            stopTimer(activeJobPollers, key)
          }
        } catch {
          // Transient remote network glitch; retry next tick
        }
      })()
    }, 3_000)
    activeJobPollers.set(key, timer)
    activeRemoteTimers.add(timer)
  }

  const watchRemoteOriginalPdf = (envName: string, worktreePath: string) => {
    const key = `${envName}|${worktreePath}`
    if (activeOrigPollers.has(key)) return
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      if (ticks > 40) {
        stopTimer(activeOrigPollers, key)
        return
      }
      void (async () => {
        try {
          const res = await relay.request<{
            ok: boolean
            started: boolean
            originalPdfPath: string | null
            error?: string
          }>(envName, 'studio.buildOriginalPdf', { worktreePath, force: false }, 20_000)
          if (!res.started) {
            stopTimer(activeOrigPollers, key)
            if (res.originalPdfPath) {
              relay.rememberWorktree(worktreePath, envName, [res.originalPdfPath])
            }
            orca.panels.post(
              'studio.originalPdfUpdated',
              toCleanJson({
                worktreePath,
                ok: res.ok && Boolean(res.originalPdfPath),
                originalPdfPath: res.originalPdfPath,
                summary: res.originalPdfPath ? '原稿 PDF 已生成' : res.error || '原稿 PDF 编译失败'
              })
            )
          }
        } catch {
          // Retry next tick
        }
      })()
    }, 3_000)
    activeOrigPollers.set(key, timer)
    activeRemoteTimers.add(timer)
  }

  const persistJobs = async (jobs: RefinementJob[]) => {
    try {
      await orca.storage.set(JOBS_STORAGE_KEY, toCleanJson(jobs.slice(0, 60)) as unknown as never)
    } catch {
      // Ignore storage errors during shutdown
    }
  }

  const syncJobIntoReviewDoc = (job: RefinementJob): ReviewDocument | null => {
    const existing = readExistingReviewFile(job.worktreePath)
    if (!existing) return null
    const emptyTextHash = hashText('')
    const exactIdMatch = existing.doc.hunks.find(
      (h) =>
        h.hunkId === job.hunkId &&
        (!job.file || h.file === job.file) &&
        (!job.baseTextHash ||
          hashText(h.status === 'reverted' ? h.oldText : h.newText) === job.baseTextHash)
    )
    const hunk =
      exactIdMatch ??
      (job.baseTextHash && job.baseTextHash !== emptyTextHash
        ? existing.doc.hunks.find(
            (h) =>
              h.file === job.file &&
              hashText(h.status === 'reverted' ? h.oldText : h.newText) === job.baseTextHash
          )
        : undefined) ??
      existing.doc.hunks.find((h) => h.hunkId === job.hunkId && (!job.file || h.file === job.file))
    if (hunk) {
      hunk.latestJobId = job.jobId
      if (job.botChatId) {
        hunk.botChatId = job.botChatId
        hunk.botChatBotId = job.botChatBotId
      }
      if (job.proposal) {
        const curHash = hashText(hunk.status === 'reverted' ? hunk.oldText : hunk.newText)
        const isStale = Boolean(
          !job.proposal.structuralMode &&
            job.proposal.baseTextHash &&
            job.proposal.baseTextHash !== curHash
        )
        if (isStale) {
          job.proposal.discarded = true
          if (!job.proposal.warnings.some((w) => w.includes('已失效'))) {
            job.proposal.warnings.push('该改动块在 Bot 处理期间已被外部修改，旧提案已自动失效，请基于最新版本重新发起。')
          }
        } else {
          hunk.latestProposal = job.proposal
        }
      }
      writeReviewFileAtomic(existing.path, existing.doc)
      return existing.doc
    }
    const img = (existing.doc.imageChanges ?? []).find((im) => im.imageId === job.hunkId)
    if (img) {
      img.latestJobId = job.jobId
      if (job.botChatId) {
        img.botChatId = job.botChatId
        img.botChatBotId = job.botChatBotId
      }
      writeReviewFileAtomic(existing.path, existing.doc)
      return existing.doc
    }
    return existing.doc
  }

  const scheduler = new ParallelRefinementScheduler(
    (job) => {
      const updatedDoc = syncJobIntoReviewDoc(job)
      const jobsForWt = scheduler.listJobs(job.worktreePath)
      void persistJobs(scheduler.listJobs())
      orca.panels.post(
        'studio.jobsUpdated',
        toCleanJson({
          worktreePath: job.worktreePath,
          jobs: jobsForWt
        })
      )
      if (updatedDoc) {
        postSessionUpdatedSafe(orca,
          toCleanJson({
            worktreePath: job.worktreePath,
            document: updatedDoc
          })
        )
      }
      if (job.status === 'ready' && job.snapshotRef) {
        // Compute exact delta since pre-job hidden snapshot and refresh worktree review doc automatically
        void (async () => {
          try {
            const cur = readExistingReviewFile(job.worktreePath)
            const prevLocalKeys = new Set(
              (cur?.doc.hunks ?? [])
                .filter((x) => x.liveDirection !== 'cloud-to-local')
                .map((x) => `${x.file}::${x.newText}`)
            )
            const delta = await summarizeSnapshotDelta(job.worktreePath, job.snapshotRef!, cur?.doc.mainTex)
            job.deltaSummary = delta.summary
            const refreshed = await buildReviewDocument(job.worktreePath, {
              preserveExisting: true,
              baseMode: cur?.doc.baseMode,
              customBaseRef: cur?.doc.customBaseRef,
              reviewFilePathOverride: cur?.path
            })
            const repoRootForJob = refreshed.document.repoRoot || refreshed.document.worktreePath
            const botActorLabel = job.runner === 'orca-bot' ? 'AI Bot' : job.runner
            let stampedBot = false
            for (const h of refreshed.document.hunks) {
              const isNewLocalEdit =
                h.liveDirection !== 'cloud-to-local' &&
                !prevLocalKeys.has(`${h.file}::${h.newText}`)
              if (h.hasUncommittedChanges || isNewLocalEdit) {
                appendProvenanceEntry(repoRootForJob, {
                  file: h.file,
                  actorKind: 'ai-bot',
                  actorName: botActorLabel,
                  summary: job.comment.slice(0, 100),
                  oldSnippet: h.oldText,
                  newSnippet: h.newText,
                  lineHint: h.newStart
                })
                if (h.liveDirection !== 'bidirectional-conflict') {
                  h.actorKind = 'ai-bot'
                  h.actorName = botActorLabel
                  h.actorSummary = job.comment.slice(0, 100)
                  h.actorTimestamp = Date.now()
                  stampedBot = true
                }
              }
            }
            const snaps = refreshed.document.recentSnapshots ?? []
            const targetSnap = snaps.find((s) => s.snapshotId === job.snapshotId || s.ref === job.snapshotRef)
            if (targetSnap) {
              targetSnap.deltaSummary = delta.summary
            }
            if (targetSnap || stampedBot) {
              writeReviewFileAtomic(refreshed.reviewFilePath, refreshed.document)
            }
            void persistJobs(scheduler.listJobs())
            orca.panels.post(
              'studio.jobsUpdated',
              toCleanJson({ worktreePath: job.worktreePath, jobs: scheduler.listJobs(job.worktreePath) })
            )
            postSessionUpdatedSafe(orca,
              toCleanJson({ worktreePath: refreshed.document.worktreePath, document: refreshed.document, autoSynced: true })
            )
          } catch {
            // Non-fatal delta refresh error
          }
        })()
      }
      if (job.status === 'ready') {
        void orca.host
          .call('notifications.show', {
            title: job.kind && job.kind !== 'hunk' ? `审阅指令已完成（${job.hunkId}）` : `${job.hunkId} 的新版本可以看了`,
            body: (job.deltaSummary || job.proposal?.rationale || '在审阅台里查看最新改动，不满意可一键回退快照。').slice(0, 120)
          })
          .catch(() => {})
      } else if (job.status === 'failed') {
        void orca.host
          .call('notifications.show', {
            title: `${job.hunkId} 没有改成`,
            body: (job.error || '打开审阅台查看原因。').slice(0, 140)
          })
          .catch(() => {})
      }
    },
    (msg) => orca.log(msg),
    (job) => {
      const existing = readExistingReviewFile(job.worktreePath)
      if (!existing) return null
      const safeTag = job.hunkId.replace(/[^A-Za-z0-9._-]+/g, '_')
      return path.join(
        getBranchProposalsDir(existing.doc.repoRoot || existing.doc.worktreePath, existing.doc.branch),
        `proposal_${safeTag}_${job.jobId}.json`
      )
    }
  )
  activeScheduler = scheduler

  type StudioSettings = {
    language: LanguageSetting
    botNameOrId: string
    runnerMode: RunnerMode
    maxConcurrency: number
    botWaitTimeoutMinutes: number
    latexEngine: LatexEngineSetting
  }

  const readConfig = async (): Promise<StudioSettings> => {
    const rawLang = String((await orca.settings.get('language')) || 'auto')
    const language: LanguageSetting = rawLang === 'en' || rawLang === 'zh-CN' ? rawLang : 'auto'
    const botNameOrId = String((await orca.settings.get('botNameOrId')) || '').trim()
    const rawRunner = String((await orca.settings.get('runnerMode')) || 'auto')
    const runnerMode: RunnerMode =
      rawRunner === 'orca-bot' || rawRunner === 'claude' || rawRunner === 'codex' || rawRunner === 'none'
        ? rawRunner
        : 'auto'
    const rawMax = Number((await orca.settings.get('maxConcurrency')) ?? 3)
    const maxConcurrency = Number.isFinite(rawMax) ? Math.max(1, Math.min(6, rawMax)) : 3
    const rawTimeoutSetting = await orca.settings.get('botWaitTimeoutMinutes')
    const rawTimeout =
      rawTimeoutSetting === undefined || rawTimeoutSetting === null || rawTimeoutSetting === ''
        ? 60
        : Number(rawTimeoutSetting)
    const botWaitTimeoutMinutes = Number.isFinite(rawTimeout)
      ? Math.max(0, Math.min(1440, Math.round(rawTimeout)))
      : 60
    const rawTex = String((await orca.settings.get('latexEngine')) || 'auto')
    const latexEngine: LatexEngineSetting =
      rawTex === 'pdflatex' || rawTex === 'xelatex' || rawTex === 'lualatex' ? rawTex : 'auto'
    return { language, botNameOrId, runnerMode, maxConcurrency, botWaitTimeoutMinutes, latexEngine }
  }

  // Hydrate persisted jobs on startup and recover/resume any interrupted Orca Bot jobs
  const jobsHydrated = Promise.all([
    orca.storage.get(JOBS_STORAGE_KEY).catch(() => null),
    readConfig().catch(() => null)
  ])
    .then(([raw, cfg]) => {
      if (Array.isArray(raw)) {
        scheduler.seedJobs(raw as unknown as RefinementJob[], cfg?.botWaitTimeoutMinutes)
      }
    })
    .catch(() => {})

  const loadBoundFolders = async (): Promise<BoundLocalFolder[]> => {
    try {
      const raw = await orca.storage.get(BOUND_FOLDERS_STORAGE_KEY)
      if (Array.isArray(raw)) {
        return (raw as unknown as BoundLocalFolder[]).filter((x) => Boolean(x && typeof x.path === 'string'))
      }
    } catch {
      // ignore
    }
    return []
  }

  const saveBoundFolders = async (list: BoundLocalFolder[]): Promise<void> => {
    await orca.storage.set(BOUND_FOLDERS_STORAGE_KEY, toCleanJson(list) as unknown as never)
  }

  const resolveConcreteRunner = async (
    cfg: StudioSettings,
    override?: ConcreteRunnerMode
  ): Promise<ConcreteRunnerMode | null> => {
    if (override) return override
    if (cfg.runnerMode === 'none') return null
    if (cfg.runnerMode === 'auto') {
      const det = await detectAvailableAiEngine('auto')
      return det.engine === 'none' ? null : det.engine
    }
    return cfg.runnerMode
  }

  const activeReviewFiles = new Map<string, string>()
  const internalWriteLocks = new Set<string>()
  const sessionWatchers = new Map<
    string,
    { fsWatcher?: fs.FSWatcher; pollTimer: ReturnType<typeof setInterval>; debounceTimer?: ReturnType<typeof setTimeout>; lastFingerprint: string }
  >()

  const withWriteLock = async <T>(worktreePath: string, fn: () => Promise<T> | T): Promise<T> => {
    const key = path.resolve(worktreePath)
    internalWriteLocks.add(key)
    try {
      return await fn()
    } finally {
      const unlockTimer = setTimeout(() => {
        activeDebounceTimers.delete(unlockTimer)
        internalWriteLocks.delete(key)
      }, 1000)
      activeDebounceTimers.add(unlockTimer)
    }
  }

  const readSessionFile = (worktreePath: string) =>
    readExistingReviewFile(worktreePath, activeReviewFiles.get(path.resolve(worktreePath)))

  const stopSessionWatcher = (worktreePath: string) => {
    const key = path.resolve(worktreePath)
    const entry = sessionWatchers.get(key)
    if (!entry) return
    if (entry.fsWatcher) {
      try {
        entry.fsWatcher.close()
      } catch {
        // ignore
      }
      activeFsWatchers.delete(entry.fsWatcher)
    }
    clearInterval(entry.pollTimer)
    activeRemoteTimers.delete(entry.pollTimer)
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      activeDebounceTimers.delete(entry.debounceTimer)
    }
    sessionWatchers.delete(key)
  }

  const startSessionWatcher = (worktreePath: string) => {
    const key = path.resolve(worktreePath)
    if (sessionWatchers.has(key) || !fs.existsSync(key)) return

    const existing = readSessionFile(key)
    const entry: {
      fsWatcher?: fs.FSWatcher
      pollTimer: ReturnType<typeof setInterval>
      debounceTimer?: ReturnType<typeof setTimeout>
      lastFingerprint: string
    } = {
      pollTimer: null as unknown as ReturnType<typeof setInterval>,
      lastFingerprint: existing?.doc.worktreeFingerprint ?? ''
    }

    let checking = false
    const checkAndSync = async () => {
      if (checking || internalWriteLocks.has(key)) return
      checking = true
      try {
        const cur = readSessionFile(key)
        if (!cur || cur.doc.isReadOnly) return
        const fp = await computeWorktreeFingerprint({
          cwd: cur.doc.worktreePath,
          baseCommit: cur.doc.baseCommit,
          targetRef: 'HEAD',
          isReadOnly: false,
          mainTex: cur.doc.mainTex
        })
        const schemaStale =
          !cur.doc.worktreeFingerprint ||
          !Array.isArray(cur.doc.imageChanges) ||
          !Array.isArray(cur.doc.availableBranches)
        if (!schemaStale && entry.lastFingerprint && fp === entry.lastFingerprint) return
        entry.lastFingerprint = fp
        const { reviewFilePath, document } = await buildReviewDocument(cur.doc.worktreePath, {
          preserveExisting: true,
          targetBranch: cur.doc.branch,
          baseMode: cur.doc.baseMode,
          customBaseRef: cur.doc.customBaseRef,
          reviewFilePathOverride: cur.path,
          awaitLiveCloud: true
        })
        activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
        if (!document.customTargetRef) {
          void maybeAutoConnectLiveCloud(document).catch(() => {})
        }
        entry.lastFingerprint = document.worktreeFingerprint ?? fp
        const cleanDoc = toCleanJson(document)
        postSessionUpdatedSafe(orca, {
          worktreePath: cleanDoc.worktreePath,
          document: cleanDoc,
          autoSynced: true
        })
      } catch {
        // Non-fatal background sync error
      } finally {
        checking = false
      }
    }

    const scheduleCheck = () => {
      if (internalWriteLocks.has(key)) return
      if (entry.debounceTimer) {
        clearTimeout(entry.debounceTimer)
        activeDebounceTimers.delete(entry.debounceTimer)
      }
      entry.debounceTimer = setTimeout(() => {
        if (entry.debounceTimer) activeDebounceTimers.delete(entry.debounceTimer)
        entry.debounceTimer = undefined
        void checkAndSync()
      }, 900)
      activeDebounceTimers.add(entry.debounceTimer)
    }

    try {
      const watcher = fs.watch(key, { recursive: true }, (_ev, filename) => {
        if (!filename) {
          scheduleCheck()
          return
        }
        const rel = String(filename).replace(/\\/g, '/')
        if (rel.startsWith('.git/objects') || rel.startsWith('.git/logs')) return
        if (isIgnoredArtifact(rel)) return
        scheduleCheck()
      })
      watcher.on('error', () => {
        // Fallback poll still active
      })
      entry.fsWatcher = watcher
      activeFsWatchers.add(watcher)
    } catch {
      // Recursive fs.watch may not be available on some filesystems; rely on poll
    }

    entry.pollTimer = setInterval(() => {
      void checkAndSync()
    }, 5_000)
    activeRemoteTimers.add(entry.pollTimer)
    sessionWatchers.set(key, entry)
    // Immediately verify freshness on watch startup so stale snapshots (or edits made while closed) sync right away
    void checkAndSync()
  }

  const discoverReposAndWorktrees = async (): Promise<{
    repos: PaperRepoSummary[]
    worktrees: WorktreeSummary[]
    boundFolders: BoundLocalFolder[]
    nonGitFolders: NonGitFolderHint[]
  }> => {
    const workspaceMap = new Map<string, string>()
    const candidateDirs = new Set<string>()
    const nonGitMap = new Map<string, NonGitFolderHint>()

    const registerCandidateDir = (rawDir: string) => {
      if (!rawDir || !fs.existsSync(rawDir)) return
      const abs = path.resolve(rawDir)
      if (fs.existsSync(path.join(abs, '.git'))) {
        if (isLikelyLatexDir(abs)) candidateDirs.add(abs)
      } else {
        const ng = inspectNonGitLatexDir(abs)
        if (ng) nonGitMap.set(abs, ng)
      }
    }

    // 1. From Orca workspaces (git worktrees and open folders)
    try {
      const wsRes = await orca.host.call('workspace.list', {})
      for (const w of wsRes.workspaces) {
        if (w.path && fs.existsSync(w.path)) {
          const abs = path.resolve(w.path)
          workspaceMap.set(abs, w.id)
          if (fs.existsSync(path.join(abs, '.git')) && isLikelyLatexDir(abs)) {
            candidateDirs.add(abs)
          }
        }
      }
    } catch {
      // Non-fatal
    }

    // 2. From Orca projects (including repos that haven't created extra worktrees yet)
    try {
      const projRes = await orca.host.call('project.list', {})
      for (const p of projRes.projects) {
        if (p.path && fs.existsSync(p.path)) {
          const abs = path.resolve(p.path)
          if (fs.existsSync(path.join(abs, '.git')) && isLikelyLatexDir(abs)) {
            candidateDirs.add(abs)
          }
        }
      }
    } catch {
      // Host may be older or mocked without project.list
    }

    // 3. From user-bound local folders / scan roots stored in plugin storage (zero personal hardcoding)
    const boundFolders = await loadBoundFolders()
    for (const bf of boundFolders) {
      const abs = path.resolve(expandHome(bf.path))
      if (!fs.existsSync(abs)) continue
      if (bf.kind === 'paper') {
        registerCandidateDir(abs)
      } else {
        try {
          for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            const child = path.resolve(abs, entry.name)
            if (fs.existsSync(path.join(child, '.git')) && isLikelyLatexDir(child)) {
              candidateDirs.add(child)
            }
          }
        } catch {
          // ignore unreadable scan root
        }
      }
    }

    // 4. Group all discovered directories by their canonical repoRoot
    const reposByRoot = new Map<string, PaperRepoSummary>()
    const seenWorktreePaths = new Set<string>()
    const summaries: WorktreeSummary[] = []

    for (const dir of candidateDirs) {
      let info: Awaited<ReturnType<typeof inspectRepoBranches>>
      try {
        info = await inspectRepoBranches(dir, workspaceMap)
      } catch {
        continue
      }
      if (reposByRoot.has(info.repoRoot)) continue

      const { paperSlug } = detectPaperInfo(info.repoRoot, info.repoRoot)
      const mainTex = detectMainTexInDir(info.repoRoot)

      for (const b of info.branches) {
        if (b.worktreePath) {
          const existing = readExistingReviewFile(b.worktreePath)
          const jobs = scheduler.listJobs(b.worktreePath)
          const hunks = existing?.doc.hunks ?? []
          const images = existing?.doc.imageChanges ?? []
          b.reviewFilePath = existing?.path ?? null
          b.totalHunks = hunks.length
          b.acceptedHunks = hunks.filter((h) => h.status === 'accepted').length
          b.revertedHunks = hunks.filter((h) => h.status === 'reverted').length
          b.imageCount = images.length
          b.runningJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length
          b.readyProposals = hunks.filter(
            (h) => h.latestProposal && !h.latestProposal.appliedAt && !h.latestProposal.discarded
          ).length

          const includeInWorktreeList = Boolean(b.worktreePath) || !b.isDefault || b.isDirty || Boolean(existing)
          if (includeInWorktreeList && !seenWorktreePaths.has(b.worktreePath)) {
            seenWorktreePaths.add(b.worktreePath)
            const bTag = sanitizeBranchFileTag(b.name)
            const outDir = getBranchOutputDir(info.repoRoot, b.name)
            const fallbackClean = path.join(outDir, `${bTag}_clean.pdf`)
            const fallbackDiff = path.join(outDir, `${bTag}_diff.pdf`)
            summaries.push({
              worktreePath: b.worktreePath,
              workspaceId: b.workspaceId,
              paperSlug,
              repoRoot: info.repoRoot,
              defaultBranch: info.defaultBranch,
              isMainWorktree: b.isMainWorktree,
              round: existing?.doc.round ?? bTag,
              iterationTag: existing?.doc.iterationTag ?? bTag,
              branch: existing?.doc.branch ?? b.name,
              revisionsDir: null,
              reviewFilePath: existing?.path ?? null,
              totalHunks: b.totalHunks,
              acceptedHunks: b.acceptedHunks,
              revertedHunks: b.revertedHunks,
              needsDecisionCount: hunks.filter((h) => h.needsDecision && h.status === 'pending').length,
              runningJobs: b.runningJobs,
              readyProposals: b.readyProposals,
              imageCount: images.length,
              otherFileCount: existing?.doc.otherFiles?.length ?? 0,
              cleanPdfPath: existing?.doc.cleanPdfPath ?? (fs.existsSync(fallbackClean) ? fallbackClean : null),
              diffPdfPath: existing?.doc.diffPdfPath ?? (fs.existsSync(fallbackDiff) ? fallbackDiff : null)
            })
          }
        }
      }

      reposByRoot.set(info.repoRoot, {
        repoRoot: info.repoRoot,
        paperSlug,
        defaultBranch: info.defaultBranch,
        revisionsDir: null,
        mainTex,
        branches: info.branches
      })
    }

    const repos = [...reposByRoot.values()].sort((a, b) => a.paperSlug.localeCompare(b.paperSlug))
    summaries.sort((a, b) => {
      if (a.isMainWorktree !== b.isMainWorktree) return a.isMainWorktree ? 1 : -1
      const aHas = a.totalHunks + (a.imageCount ?? 0) > 0
      const bHas = b.totalHunks + (b.imageCount ?? 0) > 0
      if (aHas !== bHas) return bHas ? 1 : -1
      return (
        b.totalHunks + (b.imageCount ?? 0) - (a.totalHunks + (a.imageCount ?? 0)) ||
        a.paperSlug.localeCompare(b.paperSlug) ||
        a.branch.localeCompare(b.branch)
      )
    })
    return {
      repos,
      worktrees: summaries,
      boundFolders,
      nonGitFolders: [...nonGitMap.values()].sort((a, b) => a.name.localeCompare(b.name))
    }
  }

  const discoverWorktrees = async (): Promise<WorktreeSummary[]> => {
    const { worktrees } = await discoverReposAndWorktrees()
    return worktrees
  }

  const openInWideEditor = async (worktreePath: string, reviewFilePath: string): Promise<boolean> => {
    const absWt = path.resolve(worktreePath)
    const absReview = path.resolve(reviewFilePath)
    // If review file happens to live inside an open workspace, use host editor.open directly
    if (absReview.startsWith(`${absWt}${path.sep}`)) {
      const rel = path.relative(absWt, absReview)
      try {
        const wsRes = await orca.host.call('workspace.list', {})
        const ws = wsRes.workspaces.find(
          (w) => w.path === worktreePath || path.resolve(w.path) === absWt
        )
        if (ws) {
          await orca.host.call('workspace.open', { workspaceId: ws.id })
          await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
          return true
        }
      } catch {
        // Fallback to CLI below
      }
    }
    if (!fs.existsSync(reviewFilePath)) {
      return false
    }
    if (process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN === '1') {
      return true
    }
    try {
      const orcaBin = resolveOrcaBin()
      const pluginKey = await resolvePluginKey()
      await execFileAsync(
        orcaBin,
        ['plugin', 'open', pluginKey, '--editor', reviewFilePath],
        { timeout: 15_000 }
      )
      return true
    } catch (err) {
      orca.log(`openInWideEditor failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  orca.panels.handle('studio.listBots', async (input) => {
    const worktreePath = input?.worktreePath
    if (worktreePath) {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        try {
          const remote = await relay.request<{
            ok: boolean
            bots: AvailableBot[]
            selfBotId?: string
            error?: string
          }>(remoteEnv, 'studio.listBots', { worktreePath }, 15_000)
          return toCleanJson(remote)
        } catch (err) {
          return {
            ok: false,
            bots: [],
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    }

    try {
      const cfg = await readConfig()
      const [bots, aiDet] = await Promise.all([
        listAvailableOrcaBots(resolveOrcaBin(), 10_000).catch(() => [] as AvailableBot[]),
        detectAvailableAiEngine(cfg.runnerMode)
      ])
      const selfBot = selectOrcaBotFromList(
        bots.map((b) => ({
          id: b.id,
          name: b.name,
          server: b.serverOn ? { on: b.serverOn, name: b.serverName } : null
        })),
        cfg.botNameOrId
      )
      return toCleanJson({
        ok: true,
        bots,
        ...(selfBot?.id ? { selfBotId: selfBot.id } : {}),
        resolvedAiEngine: aiDet.engine,
        language: cfg.language,
        runnerMode: cfg.runnerMode,
        botNameOrId: cfg.botNameOrId
      })
    } catch (err) {
      return {
        ok: false,
        bots: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  orca.panels.handle('studio.bindFolder', async ({ path: rawPath, kind, pickDialog }) => {
    let targetPath = rawPath ? expandHome(rawPath.trim()) : ''
    if (pickDialog || !targetPath) {
      const picked = await pickLocalFolderDialog('Select a LaTeX paper folder or scan root')
      if (picked.cancelled) return { ok: false, cancelled: true }
      if (!picked.path) return { ok: false, error: picked.error || 'No folder selected' }
      targetPath = picked.path
    }
    const abs = path.resolve(targetPath)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: `Directory not found: ${abs}` }
    }

    // Auto-infer kind if not explicitly provided
    let resolvedKind: 'paper' | 'scan-root' = kind ?? 'paper'
    if (!kind) {
      const directLatexOrGit = fs.existsSync(path.join(abs, '.git')) || isLikelyLatexDir(abs)
      if (!directLatexOrGit) {
        try {
          const hasLatexChild = fs
            .readdirSync(abs, { withFileTypes: true })
            .some((e) => e.isDirectory() && !e.name.startsWith('.') && isLikelyLatexDir(path.join(abs, e.name)))
          if (hasLatexChild) resolvedKind = 'scan-root'
        } catch {
          // keep 'paper'
        }
      }
    }

    const list = await loadBoundFolders()
    const filtered = list.filter((x) => path.resolve(expandHome(x.path)) !== abs)
    const entry: BoundLocalFolder = { path: abs, kind: resolvedKind, addedAt: Date.now() }
    filtered.push(entry)
    await saveBoundFolders(filtered)

    const nonGit = resolvedKind === 'paper' ? inspectNonGitLatexDir(abs) : null
    return toCleanJson({ ok: true, bound: entry, nonGit })
  })

  orca.panels.handle('studio.unbindFolder', async ({ path: rawPath }) => {
    const abs = path.resolve(expandHome(rawPath.trim()))
    const list = await loadBoundFolders()
    const next = list.filter((x) => path.resolve(expandHome(x.path)) !== abs)
    await saveBoundFolders(next)
    return { ok: true }
  })

  orca.panels.handle('studio.initGitRepo', async ({ dirPath, initialBranch }) => {
    const res = await initGitBaselineRepo(expandHome(dirPath), initialBranch || 'main')
    return toCleanJson(res)
  })

  orca.panels.handle('studio.envDoctor', async () => {
    const cfg = await readConfig()
    return toCleanJson(await runEnvDoctor(cfg.runnerMode))
  })

  orca.panels.handle('studio.cacheInfo', async () => {
    return toCleanJson(getCacheStats())
  })

  orca.panels.handle('studio.clearCache', async (input) => {
    if (input?.openFolder) {
      const root = getCacheRoot()
      fs.mkdirSync(root, { recursive: true })
      const opened = await openPathInOs(root)
      return toCleanJson({ ok: opened.ok, stats: getCacheStats(), ...(opened.error ? { error: opened.error } : {}) })
    }
    const { freedBytes, stats } = clearAllCache()
    activeReviewFiles.clear()
    pdfBridge.clear()
    return toCleanJson({ ok: true, freedBytes, stats })
  })

  orca.panels.handle('studio.setPreferences', async ({ language, runnerMode, botNameOrId, latexEngine, botWaitTimeoutMinutes }) => {
    if (language !== undefined) await orca.settings.set('language', language)
    if (runnerMode !== undefined) await orca.settings.set('runnerMode', runnerMode)
    if (botNameOrId !== undefined) await orca.settings.set('botNameOrId', botNameOrId)
    if (latexEngine !== undefined) await orca.settings.set('latexEngine', latexEngine)
    if (botWaitTimeoutMinutes !== undefined && Number.isFinite(Number(botWaitTimeoutMinutes))) {
      await orca.settings.set(
        'botWaitTimeoutMinutes',
        Math.max(0, Math.min(1440, Math.round(Number(botWaitTimeoutMinutes))))
      )
    }
    const cfg = await readConfig()
    const aiDet = await detectAvailableAiEngine(cfg.runnerMode)
    return toCleanJson({
      ok: true,
      settings: {
        language: cfg.language,
        botNameOrId: cfg.botNameOrId,
        runnerMode: cfg.runnerMode,
        resolvedAiEngine: aiDet.engine,
        maxConcurrency: cfg.maxConcurrency,
        botWaitTimeoutMinutes: cfg.botWaitTimeoutMinutes,
        latexEngine: cfg.latexEngine
      }
    })
  })

  orca.panels.handle('studio.discover', async () => {
    const cfg = await readConfig()
    const { repos, worktrees, boundFolders, nonGitFolders } = await discoverReposAndWorktrees()
    const allJobs = [...scheduler.listJobs()]
    const seenWt = new Set(worktrees.map((w) => w.worktreePath))
    const seenRepo = new Set(repos.map((r) => r.repoRoot))

    // Also include repos, worktrees & jobs hosted on paired remote Orca servers
    const envs = await relay.listPairedEnvironments()
    for (const env of envs) {
      try {
        const remote = await relay.request<{
          repos?: PaperRepoSummary[]
          worktrees?: WorktreeSummary[]
          jobs?: RefinementJob[]
        }>(env.name, 'studio.discover', {}, 12_000)
        for (const r of remote.repos ?? []) {
          relay.rememberWorktree(r.repoRoot, env.name, r.branches.map((b) => b.worktreePath))
          if (!seenRepo.has(r.repoRoot)) {
            seenRepo.add(r.repoRoot)
            repos.push({ ...r, remoteEnv: env.name })
          }
        }
        for (const wt of remote.worktrees ?? []) {
          relay.rememberWorktree(wt.worktreePath, env.name, [
            wt.cleanPdfPath,
            wt.diffPdfPath,
            wt.reviewFilePath
          ])
          if (!seenWt.has(wt.worktreePath)) {
            seenWt.add(wt.worktreePath)
            worktrees.push(wt)
          }
        }
        for (const j of remote.jobs ?? []) {
          remoteJobToEnv.set(j.jobId, env.name)
          if (!allJobs.some((x) => x.jobId === j.jobId)) {
            allJobs.push(j)
          }
        }
      } catch {
        // Paired server offline or plugin not loaded there
      }
    }

    const [aiDet, bots] = await Promise.all([
      detectAvailableAiEngine(cfg.runnerMode),
      listAvailableOrcaBots(resolveOrcaBin(), 4_000).catch(() => [] as AvailableBot[])
    ])

    let botServerOn: string | undefined
    if (aiDet.engine === 'orca-bot') {
      try {
        const resolved = await resolveOrcaBotTarget(resolveOrcaBin(), cfg.botNameOrId, 4_000)
        botServerOn = resolved.serverOn
      } catch {
        // Non-fatal
      }
    }
    return toCleanJson({
      worktrees,
      repos,
      jobs: allJobs,
      boundFolders,
      nonGitFolders,
      bots,
      settings: {
        language: cfg.language,
        botNameOrId: cfg.botNameOrId,
        botServerOn,
        runnerMode: cfg.runnerMode,
        resolvedAiEngine: aiDet.engine,
        maxConcurrency: cfg.maxConcurrency,
        botWaitTimeoutMinutes: cfg.botWaitTimeoutMinutes,
        latexEngine: cfg.latexEngine
      }
    })
  })

  orca.panels.handle('studio.openReview', async ({ worktreePath, regenerate, targetBranch, baseMode, customBaseRef, customTargetRef }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const refreshed = await relay.request<{ document: ReviewDocument; jobs: RefinementJob[] }>(
        remoteEnv,
        'studio.refreshSession',
        {
          worktreePath,
          preserveDecisions: !regenerate,
          ...(targetBranch ? { targetBranch } : {}),
          ...(baseMode ? { baseMode } : {}),
          ...(customBaseRef ? { customBaseRef } : {}),
          ...(customTargetRef !== undefined ? { customTargetRef } : {})
        },
        30_000
      )
      const doc = refreshed.document
      const reviewFilePath = getReviewFilePath(doc.repoRoot || doc.worktreePath, doc.branch, {
        isReadOnly: doc.isReadOnly
      })
      writeReviewFileAtomic(reviewFilePath, doc)
      relay.rememberWorktree(doc.worktreePath, remoteEnv, [
        doc.cleanPdfPath,
        doc.diffPdfPath,
        doc.originalPdfPath,
        reviewFilePath
      ])
      const opened = await openInWideEditor(doc.worktreePath, reviewFilePath)
      const cleanDoc = toCleanJson(doc)
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ opened, reviewFilePath, document: cleanDoc })
    }

    await jobsHydrated
    scheduler.reconcileDiskProposals(worktreePath)
    const { reviewFilePath, document } = await buildReviewDocument(worktreePath, {
      preserveExisting: !regenerate,
      targetBranch,
      baseMode,
      customBaseRef,
      customTargetRef
    })
    if (!document.customTargetRef) {
      activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
      void maybeAutoConnectLiveCloud(document).catch(() => {})
    }
    const cleanDoc = toCleanJson(document)
    const opened = await openInWideEditor(document.worktreePath, reviewFilePath)
    postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
    return toCleanJson({ opened, reviewFilePath, document: cleanDoc })
  })

  orca.panels.handle(
    'studio.switchComparison',
    async ({ worktreePath, reviewFilePath, targetBranch, targetWorktreePath, baseMode, customBaseRef, customTargetRef }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(targetWorktreePath || worktreePath)
      if (remoteEnv) {
        const res = await relay.request<{
          ok: boolean
          document?: ReviewDocument
          reviewFilePath?: string
          error?: string
        }>(
          remoteEnv,
          'studio.switchComparison',
          { worktreePath, reviewFilePath, targetBranch, targetWorktreePath, baseMode, customBaseRef, customTargetRef },
          30_000
        )
        if (res.document) {
          relay.rememberWorktree(res.document.worktreePath, remoteEnv, [
            res.document.cleanPdfPath,
            res.document.diffPdfPath,
            res.document.originalPdfPath
          ])
          postSessionUpdatedSafe(orca,
            toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
          )
        }
        return toCleanJson(res)
      }

      try {
        const sourcePath = targetWorktreePath || worktreePath
        const hasCustomTarget = typeof customTargetRef === 'string' && Boolean(customTargetRef.trim())
        const { reviewFilePath: nextPath, document } = await buildReviewDocument(sourcePath, {
          preserveExisting: true,
          targetBranch,
          baseMode,
          customBaseRef,
          customTargetRef,
          reviewFilePathOverride:
            !hasCustomTarget &&
            (!targetWorktreePath || path.resolve(targetWorktreePath) === path.resolve(worktreePath))
              ? reviewFilePath
              : undefined
        })
        if (!hasCustomTarget) {
          activeReviewFiles.set(path.resolve(document.worktreePath), nextPath)
        }
        const cleanDoc = toCleanJson(document)
        postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
        return toCleanJson({ ok: true, document: cleanDoc, reviewFilePath: nextPath })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  orca.panels.handle('studio.createWorktree', async ({ repoRoot, branchName }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(repoRoot)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.createWorktree', { repoRoot, branchName }, 35_000)
      )
    }
    try {
      const { worktreePath: createdPath } = await createWorktreeForBranch(repoRoot, branchName)
      const { reviewFilePath, document } = await buildReviewDocument(createdPath, {
        preserveExisting: true,
        targetBranch: branchName
      })
      activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
      const cleanDoc = toCleanJson(document)
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ ok: true, worktreePath: createdPath, document: cleanDoc, reviewFilePath })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.panels.handle('studio.watchSession', async ({ worktreePath, active }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      // Remote worktrees poll gently via the local remote timer when active
      const key = `watch|${remoteEnv}|${worktreePath}`
      if (!active) {
        stopTimer(activeJobPollers, key)
        return { ok: true }
      }
      if (!activeJobPollers.has(key)) {
        let lastFp = ''
        const timer = setInterval(() => {
          void (async () => {
            try {
              const res = await relay.request<{ document: ReviewDocument; jobs: RefinementJob[] }>(
                remoteEnv,
                'studio.refreshSession',
                { worktreePath, preserveDecisions: true },
                20_000
              )
              const fp = res.document?.worktreeFingerprint ?? ''
              if (lastFp && fp && fp !== lastFp) {
                postSessionUpdatedSafe(orca,
                  toCleanJson({ worktreePath: res.document.worktreePath, document: res.document, autoSynced: true })
                )
              }
              if (fp) lastFp = fp
            } catch {
              // ignore transient network error
            }
          })()
        }, 8_000)
        activeJobPollers.set(key, timer)
        activeRemoteTimers.add(timer)
      }
      return { ok: true }
    }
    if (active) startSessionWatcher(worktreePath)
    else stopSessionWatcher(worktreePath)
    return { ok: true }
  })

  orca.panels.handle('studio.refreshSession', async ({ worktreePath, preserveDecisions = true, targetBranch, baseMode, customBaseRef, customTargetRef, cachedOnly, silent }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      if (cachedOnly && !targetBranch && !baseMode && !customBaseRef && !customTargetRef) {
        const mem = latestClientDocs.get(canonicalPath(worktreePath))
        const disk = mem ? null : readSessionFile(worktreePath)
        const cachedDoc = mem ?? (disk ? stripDecisionLedgers(disk.doc) : null)
        if (cachedDoc) {
          return toCleanJson({
            document: cachedDoc,
            jobs: scheduler.listJobs(cachedDoc.worktreePath)
          })
        }
      }
      const res = await relay.request<{ document: ReviewDocument; jobs: RefinementJob[] }>(
        remoteEnv,
        'studio.refreshSession',
        { worktreePath, preserveDecisions, targetBranch, baseMode, customBaseRef, customTargetRef },
        30_000
      )
      const doc = res.document
      const mirrorPath = getReviewFilePath(doc.repoRoot || doc.worktreePath, doc.branch, {
        isReadOnly: doc.isReadOnly
      })
      try {
        writeReviewFileAtomic(mirrorPath, doc)
      } catch {
        // Non-fatal mirror cache write
      }
      relay.rememberWorktree(worktreePath, remoteEnv, [
        doc.cleanPdfPath,
        doc.diffPdfPath,
        doc.originalPdfPath,
        mirrorPath
      ])
      for (const j of res.jobs ?? []) remoteJobToEnv.set(j.jobId, remoteEnv)
      const cleanDoc = toCleanJson(stripDecisionLedgers(doc))
      if (!silent) {
        postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      }
      return toCleanJson({ document: cleanDoc, jobs: res.jobs ?? [] })
    }

    await jobsHydrated
    scheduler.reconcileDiskProposals(worktreePath)
    if (cachedOnly && !targetBranch && !baseMode && !customBaseRef && !customTargetRef) {
      const mem = latestClientDocs.get(canonicalPath(worktreePath))
      const disk = mem ? null : readSessionFile(worktreePath)
      const cachedDoc = mem ?? (disk ? stripDecisionLedgers(disk.doc) : null)
      if (cachedDoc) {
        const cleanCached = toCleanJson(cachedDoc)
        return toCleanJson({
          document: cleanCached,
          jobs: scheduler.listJobs(cleanCached.worktreePath)
        })
      }
    }
    const prev = readSessionFile(worktreePath)
    const { reviewFilePath, document } = await buildReviewDocument(worktreePath, {
      preserveExisting: preserveDecisions,
      targetBranch: targetBranch ?? (prev?.doc.isReadOnly ? prev.doc.branch : undefined),
      baseMode: baseMode ?? prev?.doc.baseMode,
      customBaseRef: customBaseRef ?? prev?.doc.customBaseRef,
      customTargetRef,
      reviewFilePathOverride: customTargetRef ? undefined : prev?.path,
      awaitLiveCloud: !customTargetRef
    })
    if (!document.customTargetRef) {
      activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
      void maybeAutoConnectLiveCloud(document).catch(() => {})
    }
    const cleanDoc = toCleanJson(document)
    if (!silent) {
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
    }
    return toCleanJson({ document: cleanDoc, jobs: scheduler.listJobs(cleanDoc.worktreePath) })
  })

  orca.panels.handle('studio.getJobs', async (input) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(input?.worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ jobs: RefinementJob[] }>(
        remoteEnv,
        'studio.getJobs',
        input ?? {},
        15_000
      )
      for (const j of res.jobs ?? []) remoteJobToEnv.set(j.jobId, remoteEnv)
      if ((res.jobs ?? []).some((j) => j.status === 'queued' || j.status === 'running') && input?.worktreePath) {
        watchRemoteJobs(remoteEnv, input.worktreePath)
      }
      return toCleanJson(res)
    }
    await jobsHydrated
    scheduler.reconcileDiskProposals(input?.worktreePath)
    return toCleanJson({
      jobs: scheduler.listJobs(input?.worktreePath)
    })
  })

  orca.panels.handle('studio.setHunkStatus', async ({ worktreePath, hunkId, status }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ ok: boolean; status: HunkStatus; document?: ReviewDocument; error?: string }>(
        remoteEnv,
        'studio.setHunkStatus',
        { worktreePath, hunkId, status },
        25_000
      )
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, status, error: '未找到审阅会话文件，请先刷新工作树' }
    if (existing.doc.isReadOnly) {
      return { ok: false, status: 'pending', error: '当前分支为只读预览，请先点顶栏「创建 Worktree」后再修改' }
    }
    const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
    if (!hunk) return { ok: false, status, error: `未找到改动块 ${hunkId}` }

    const prevStatus: HunkStatus = hunk.status
    const texPath = path.join(existing.doc.worktreePath, hunk.file)

    return await withWriteLock(existing.doc.worktreePath, async () => {
      if (status === 'reverted' && prevStatus !== 'reverted') {
        if (hunk.isNewFile) {
          if (fs.existsSync(texPath)) fs.rmSync(texPath, { force: true })
        } else if (hunk.isDeletedFile) {
          fs.mkdirSync(path.dirname(texPath), { recursive: true })
          fs.writeFileSync(texPath, hunk.oldText ? `${hunk.oldText}\n` : '', 'utf8')
        } else {
          if (!fs.existsSync(texPath)) {
            return { ok: false, status: prevStatus, error: `文件不存在：${hunk.file}` }
          }
          const curContent = fs.readFileSync(texPath, 'utf8')
          const res = applyHunkPatchesToText(curContent, [
            {
              hunkId: hunk.hunkId,
              expectedText: hunk.newText,
              replacementText: hunk.oldText,
              hintLine: hunk.newStart,
              contextBefore: hunk.contextBefore,
              contextAfter: hunk.contextAfter
            }
          ])
          if (res.applied.length === 0) {
            return {
              ok: false,
              status: prevStatus,
              error: res.skipped[0]?.reason || '无法安全撤回此块，请在源码核对'
            }
          }
          fs.writeFileSync(texPath, res.nextContent, 'utf8')
        }
      } else if (prevStatus === 'reverted' && status !== 'reverted') {
        if (hunk.isNewFile) {
          fs.mkdirSync(path.dirname(texPath), { recursive: true })
          fs.writeFileSync(texPath, hunk.newText ? `${hunk.newText}\n` : '', 'utf8')
        } else if (hunk.isDeletedFile) {
          if (fs.existsSync(texPath)) fs.rmSync(texPath, { force: true })
        } else if (fs.existsSync(texPath)) {
          const curContent = fs.readFileSync(texPath, 'utf8')
          const res = applyHunkPatchesToText(curContent, [
            {
              hunkId: hunk.hunkId,
              expectedText: hunk.oldText,
              replacementText: hunk.newText,
              hintLine: hunk.newStart,
              contextBefore: hunk.contextBefore,
              contextAfter: hunk.contextAfter
            }
          ])
          if (res.applied.length > 0) {
            fs.writeFileSync(texPath, res.nextContent, 'utf8')
          }
        }
      }

      hunk.status = status
      hunk.reopenedAfterEdit = undefined
      if (status === 'accepted') {
        hunk.acceptedText = hunk.newText
        hunk.acceptedAt = Date.now()
        hunk.acceptedCommit = existing.doc.headCommit || undefined
        hunk.priorRevisionText = undefined
        hunk.priorRevisionLabel = undefined
        hunk.incrementalWordDiff = undefined
      } else if (status === 'reverted') {
        hunk.incrementalWordDiff = undefined
      }
      existing.doc.worktreeFingerprint = await computeWorktreeFingerprint({
        cwd: existing.doc.worktreePath,
        baseCommit: existing.doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: existing.doc.mainTex
      })
      writeReviewFileAtomic(existing.path, existing.doc)
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, status, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.editHunkText', async ({ worktreePath, hunkId, newText }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ ok: boolean; document?: ReviewDocument; error?: string }>(
        remoteEnv,
        'studio.editHunkText',
        { worktreePath, hunkId, newText },
        25_000
      )
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, error: '未找到审阅会话文件，请先刷新工作树' }
    if (existing.doc.isReadOnly) {
      return { ok: false, error: '当前分支为只读预览，请先点顶栏「创建 Worktree」后再编辑' }
    }
    const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
    if (!hunk) return { ok: false, error: `未找到改动块 ${hunkId}` }

    const normalized = newText.replace(/\r\n/g, '\n')
    const expectedText = hunk.status === 'reverted' ? hunk.oldText : hunk.newText
    if (normalized === expectedText && hunk.status !== 'reverted') {
      return toCleanJson({ ok: true, document: existing.doc })
    }

    const texPath = path.join(existing.doc.worktreePath, hunk.file)

    return await withWriteLock(existing.doc.worktreePath, async () => {
      if (hunk.isNewFile) {
        fs.mkdirSync(path.dirname(texPath), { recursive: true })
        fs.writeFileSync(texPath, normalized ? `${normalized}\n` : '', 'utf8')
      } else {
        if (!fs.existsSync(texPath)) {
          return { ok: false, error: `文件不存在：${hunk.file}` }
        }
        const curContent = fs.readFileSync(texPath, 'utf8')
        const res = applyHunkPatchesToText(curContent, [
          {
            hunkId: hunk.hunkId,
            expectedText,
            replacementText: normalized,
            hintLine: hunk.newStart,
            contextBefore: hunk.contextBefore,
            contextAfter: hunk.contextAfter,
            allowAnchoredFallback: true
          }
        ])
        if (res.applied.length === 0) {
          return {
            ok: false,
            error: res.skipped[0]?.reason || '源码内容已变化，请先点顶栏刷新后再编辑'
          }
        }
        fs.writeFileSync(texPath, res.nextContent, 'utf8')
      }

      const prevLines = hunk.newLines
      const nextLines = normalized ? normalized.split('\n').length : 0
      const lineDelta = nextLines - prevLines

      hunk.newText = normalized
      hunk.newLines = nextLines
      hunk.wordDiff = computeWordDiff(hunk.oldText, normalized)
      hunk.reopenedAfterEdit = undefined
      hunk.actorKind = 'local-author'
      hunk.actorName = '我（手动编辑）'
      hunk.actorTimestamp = Date.now()
      appendProvenanceEntry(existing.doc.repoRoot || existing.doc.worktreePath, {
        file: hunk.file,
        actorKind: 'local-author',
        actorName: '我（手动编辑）',
        summary: `手动编辑 ${hunk.hunkId}`,
        oldSnippet: expectedText,
        newSnippet: normalized,
        lineHint: hunk.newStart
      })
      if (hunk.status === 'reverted') {
        hunk.status = 'pending'
      }

      if (lineDelta !== 0) {
        for (const other of existing.doc.hunks) {
          if (other.file === hunk.file && other.hunkId !== hunk.hunkId && other.newStart > hunk.newStart) {
            other.newStart = Math.max(1, other.newStart + lineDelta)
          }
        }
      }

      existing.doc.worktreeFingerprint = await computeWorktreeFingerprint({
        cwd: existing.doc.worktreePath,
        baseCommit: existing.doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: existing.doc.mainTex
      })
      writeReviewFileAtomic(existing.path, existing.doc)
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, document: cleanDoc })
    })
  })

  orca.panels.handle(
    'studio.dispatchRefine',
    async ({ worktreePath, hunkId, comment, structuralMode, runnerOverride, botOverride }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        const res = await relay.request<{ ok: boolean; job?: RefinementJob; error?: string }>(
          remoteEnv,
          'studio.dispatchRefine',
          {
            worktreePath,
            hunkId,
            comment,
            structuralMode,
            ...(runnerOverride ? { runnerOverride } : {}),
            ...(botOverride ? { botOverride } : {})
          },
          30_000
        )
        if (res.ok && res.job) {
          remoteJobToEnv.set(res.job.jobId, remoteEnv)
          watchRemoteJobs(remoteEnv, worktreePath)
        }
        return toCleanJson(res)
      }

      await jobsHydrated
      const existing = readSessionFile(worktreePath)
      if (!existing) return { ok: false, error: 'Review session not found. Please refresh.' }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: 'This branch is read-only. Create an editable worktree first.' }
      }
      const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
      if (!hunk) return { ok: false, error: `Block ${hunkId} not found` }
      const trimmed = comment.trim()
      if (!trimmed) return { ok: false, error: 'Please enter refinement instructions.' }

      const cfg = await readConfig()
      const concreteRunner = await resolveConcreteRunner(cfg, runnerOverride)
      if (!concreteRunner) {
        return {
          ok: false,
          error: 'No AI engine is available. Create an Orca Bot or install Claude Code / Codex CLI, or switch runner mode in Settings.'
        }
      }
      const effCfg: RunnerConfig = {
        botNameOrId: botOverride !== undefined ? botOverride : cfg.botNameOrId,
        runnerMode: concreteRunner,
        maxConcurrency: cfg.maxConcurrency,
        botWaitTimeoutMinutes: cfg.botWaitTimeoutMinutes
      }
      if (hunk.draftComment) {
        hunk.draftComment = ''
        writeReviewFileAtomic(existing.path, existing.doc)
      }

      const job = scheduler.enqueue(existing.doc, hunk, trimmed, effCfg, Boolean(structuralMode))
      return toCleanJson({ ok: true, job })
    }
  )

  orca.panels.handle(
    'studio.dispatchGlobal',
    async ({ worktreePath, instruction, selectedHunkIds, selectedImageIds, runnerOverride, botOverride }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        const res = await relay.request<{
          ok: boolean
          job?: RefinementJob
          snapshot?: WorktreeSnapshot
          document?: ReviewDocument
          error?: string
        }>(
          remoteEnv,
          'studio.dispatchGlobal',
          {
            worktreePath,
            instruction,
            selectedHunkIds,
            selectedImageIds,
            ...(runnerOverride ? { runnerOverride } : {}),
            ...(botOverride ? { botOverride } : {})
          },
          35_000
        )
        if (res.ok && res.job) {
          remoteJobToEnv.set(res.job.jobId, remoteEnv)
          watchRemoteJobs(remoteEnv, worktreePath)
        }
        return toCleanJson(res)
      }

      await jobsHydrated
      const existing = readSessionFile(worktreePath)
      if (!existing) return { ok: false, error: 'Review session not found. Please refresh.' }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: 'This branch is read-only. Create an editable worktree first.' }
      }
      const trimmed = instruction.trim()
      if (!trimmed) return { ok: false, error: 'Please enter an instruction to dispatch.' }

      const cfg = await readConfig()
      const concreteRunner = await resolveConcreteRunner(cfg, runnerOverride)
      if (!concreteRunner) {
        return {
          ok: false,
          error: 'No AI engine is available. Create an Orca Bot or install Claude Code / Codex CLI, or switch runner mode in Settings.'
        }
      }

      const hunksSel = (selectedHunkIds ?? [])
        .map((id) => existing.doc.hunks.find((h) => h.hunkId === id))
        .filter((h): h is ReviewHunk => Boolean(h))
      const imgsSel = (selectedImageIds ?? [])
        .map((id) => (existing.doc.imageChanges ?? []).find((im) => im.imageId === id))
        .filter((im): im is ReviewImageChange => Boolean(im))

      const kind: JobKind =
        imgsSel.length > 0 && hunksSel.length === 0
          ? 'image'
          : hunksSel.length + imgsSel.length > 0
            ? 'batch'
            : 'global'

      // Capture hidden Git snapshot BEFORE the AI touches any files on disk
      let snapshot: WorktreeSnapshot
      try {
        snapshot = await createWorktreeSnapshot(
          existing.doc.worktreePath,
          `${kind}: ${trimmed.slice(0, 80)}`
        )
      } catch (err) {
        return {
          ok: false,
          error: `Failed to capture pre-dispatch rollback snapshot: ${err instanceof Error ? err.message : String(err)}`
        }
      }

      const effCfg: RunnerConfig = {
        botNameOrId: botOverride !== undefined ? botOverride : cfg.botNameOrId,
        runnerMode: concreteRunner,
        maxConcurrency: cfg.maxConcurrency,
        botWaitTimeoutMinutes: cfg.botWaitTimeoutMinutes
      }

      const job = scheduler.enqueueGlobalOrBatch({
        doc: existing.doc,
        instruction: trimmed,
        kind,
        selectedHunks: hunksSel,
        selectedImages: imgsSel,
        config: effCfg,
        snapshotId: snapshot.snapshotId,
        snapshotRef: snapshot.ref
      })
      snapshot.jobId = job.jobId
      existing.doc.recentSnapshots = [snapshot, ...(existing.doc.recentSnapshots ?? [])].slice(0, 12)
      writeReviewFileAtomic(existing.path, existing.doc)
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, job, snapshot, document: cleanDoc })
    }
  )

  orca.panels.handle('studio.listSnapshots', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(await relay.request(remoteEnv, 'studio.listSnapshots', { worktreePath }, 15_000))
    }
    const existing = readSessionFile(worktreePath)
    return toCleanJson({ ok: true, snapshots: existing?.doc.recentSnapshots ?? [] })
  })

  orca.panels.handle('studio.restoreSnapshot', async ({ worktreePath, snapshotId }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        document?: ReviewDocument
        summary?: string
        error?: string
      }>(remoteEnv, 'studio.restoreSnapshot', { worktreePath, snapshotId }, 30_000)
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, error: '未找到审阅会话文件' }
    if (existing.doc.isReadOnly) return { ok: false, error: '只读分支不支持回退快照' }
    const snap = (existing.doc.recentSnapshots ?? []).find((s) => s.snapshotId === snapshotId)
    if (!snap) return { ok: false, error: `未找到快照 ${snapshotId}` }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      const res = await restoreWorktreeSnapshot(existing.doc.worktreePath, snap.ref)
      if (!res.ok) return { ok: false, error: res.error || '回退快照失败' }

      snap.restoredAt = Date.now()
      writeReviewFileAtomic(existing.path, existing.doc)
      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({
        ok: true,
        document: cleanDoc,
        summary: `已回退到快照「${snap.label}」（恢复 ${res.restoredFiles} 个文件，移除 ${res.removedFiles} 个新增文件）`
      })
    })
  })

  orca.panels.handle('studio.cancelJob', async ({ jobId }) => {
    const remoteEnv = remoteJobToEnv.get(jobId)
    if (remoteEnv) {
      return toCleanJson(await relay.request<{ ok: boolean }>(remoteEnv, 'studio.cancelJob', { jobId }, 15_000))
    }
    await jobsHydrated
    return { ok: scheduler.cancel(jobId) }
  })

  orca.panels.handle('studio.discardProposal', async ({ worktreePath, hunkId, jobId }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ ok: boolean; document?: ReviewDocument }>(
        remoteEnv,
        'studio.discardProposal',
        { worktreePath, hunkId, jobId },
        20_000
      )
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    await jobsHydrated
    scheduler.markDiscarded(jobId)
    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: true }
    const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
    if (hunk?.latestProposal && hunk.latestProposal.jobId === jobId) {
      hunk.latestProposal.discarded = true
      writeReviewFileAtomic(existing.path, existing.doc)
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, document: cleanDoc })
    }
    return toCleanJson({ ok: true, document: existing.doc })
  })

  const recompileWorktreePdf = async (
    doc: ReviewDocument,
    reviewFilePath: string
  ): Promise<{
    ok: boolean
    cleanPdfPath: string | null
    diffPdfPath: string | null
    summary: string
    error?: string
  }> => {
    const script = resolveBuildDiffScript()
    if (!script) {
      return {
        ok: false,
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        summary: 'Bundled build_diff.sh script not found',
        error: 'Bundled src/lib/build_diff.sh is missing from the plugin directory.'
      }
    }
    if (doc.isReadOnly) {
      return {
        ok: false,
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        summary: 'Read-only branch cannot compile directly',
        error: 'Create an editable worktree for this branch before compiling PDFs.'
      }
    }
    const cfg = await readConfig()
    const engine = detectLatexEngineForFile(path.join(doc.worktreePath, doc.mainTex), cfg.latexEngine)
    const outDir = getBranchOutputDir(doc.repoRoot || doc.worktreePath, doc.branch)
    const tag = sanitizeBranchFileTag(doc.branch)
    fs.mkdirSync(outDir, { recursive: true })

    const repoRootForPdf = doc.repoRoot || doc.worktreePath
    const cloudDocsForPdf = doc.isLiveCloudBaseline
      ? (liveCollab.getAllCloudDocs(repoRootForPdf) ?? readAllCloudDocSnapshots(repoRootForPdf)?.docs ?? null)
      : null
    const archiveBaseForDiff =
      doc.isLiveCloudBaseline
        ? (doc.remoteMirror?.commit || doc.checkpoints?.[0]?.commit || doc.baseCommit)
        : doc.baseCommit
    const expectedBaseStamp =
      doc.isLiveCloudBaseline && cloudDocsForPdf && cloudDocsForPdf.size > 0
        ? computeCloudDocsStamp(cloudDocsForPdf, archiveBaseForDiff)
        : doc.baseCommit

    let overlayDir: string | null = null
    let targetOverlayDir: string | null = null
    if (doc.isLiveCloudBaseline && cloudDocsForPdf && cloudDocsForPdf.size > 0) {
      overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-cloud-diff-base-'))
      targetOverlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-cloud-diff-target-'))
      for (const [relFile, cDoc] of cloudDocsForPdf.entries()) {
        const cleanRel = relFile.replace(/^\/+/, '')
        if (!cleanRel || cleanRel.includes('..')) continue
        const dest = path.join(overlayDir, cleanRel)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, cDoc.text, 'utf8')

        const absLocal = path.join(doc.worktreePath, cleanRel)
        if (fs.existsSync(absLocal) && /\.(?:tex|bib)$/i.test(cleanRel)) {
          const localText = fs.readFileSync(absLocal, 'utf8')
          const baseText = await ensureSyncedAnchorForFile({
            repoRoot: repoRootForPdf,
            gitCwd: doc.worktreePath,
            baseCommit: doc.baseCommit,
            relFile: cleanRel,
            cloudText: cDoc.text,
            localText
          })
          const targetText = buildThreeWayLatexDiffTarget({
            baseText,
            cloudText: cDoc.text,
            localText
          })
          const tDest = path.join(targetOverlayDir, cleanRel)
          fs.mkdirSync(path.dirname(tDest), { recursive: true })
          fs.writeFileSync(tDest, targetText, 'utf8')
        }
      }
    }

    try {
      const buildArgs = [
        script,
        '--repo',
        doc.worktreePath,
        '--base',
        archiveBaseForDiff,
        ...(overlayDir ? ['--base-overlay', overlayDir] : []),
        ...(targetOverlayDir ? ['--target-overlay', targetOverlayDir] : []),
        '--main',
        doc.mainTex,
        '--out',
        outDir,
        '--tag',
        tag,
        '--engine',
        engine
      ]
      const { stdout, stderr } = await execFileAsync('bash', buildArgs, {
        env: augmentedPathEnv(),
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024
      })
      const combined = `${stdout}\n${stderr}`
      const cleanMatch = /CLEAN_PDF=(.+)/.exec(combined)
      const diffMatch = /DIFF_PDF=(.+)/.exec(combined)
      const cleanStatus = /CLEAN_BUILD_STATUS=(\S+)/.exec(combined)?.[1] ?? 'PASS'
      const diffStatus = /DIFF_BUILD_STATUS=(\S+)/.exec(combined)?.[1] ?? 'PASS'
      const undefRefs = Number(/CLEAN_UNDEF_REFS=(\d+)/.exec(combined)?.[1] ?? 0)
      const undefCites = Number(/CLEAN_UNDEF_CITES=(\d+)/.exec(combined)?.[1] ?? 0)

      if (cleanMatch) doc.cleanPdfPath = cleanMatch[1].trim()
      if (diffMatch) doc.diffPdfPath = diffMatch[1].trim()
      doc.pdfBuiltForBranch = doc.branch
      doc.pdfBuiltForBase = expectedBaseStamp
      doc.cloudBaselineStamp = doc.isLiveCloudBaseline ? expectedBaseStamp : null
      doc.pdfBuiltFingerprint = await computeWorktreeFingerprint({
        cwd: doc.worktreePath,
        baseCommit: doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: doc.mainTex
      })
      doc.worktreeFingerprint = doc.pdfBuiltFingerprint
      doc.lastCompileSummary = {
        ok: cleanStatus === 'PASS',
        cleanStatus,
        diffStatus,
        undefRefs,
        undefCites,
        compiledAt: Date.now()
      }
      pdfBridge.clear()
      writeReviewFileAtomic(reviewFilePath, doc)
      const summary = `Clean: ${cleanStatus} (??=${undefRefs}, [?]=${undefCites}) | Diff: ${diffStatus}`
      orca.panels.post('studio.pdfUpdated', {
        worktreePath: doc.worktreePath,
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        ok: cleanStatus === 'PASS',
        summary
      })
      return {
        ok: cleanStatus === 'PASS',
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        summary
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      doc.lastCompileSummary = {
        ok: false,
        cleanStatus: 'FAILED',
        diffStatus: 'SKIPPED',
        undefRefs: 0,
        undefCites: 0,
        compiledAt: Date.now(),
        logTail: msg.slice(-800)
      }
      fs.writeFileSync(reviewFilePath, JSON.stringify(doc, null, 2), 'utf8')
      return {
        ok: false,
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        summary: '编译失败',
        error: msg.slice(-500)
      }
    } finally {
      if (overlayDir) {
        fs.rmSync(overlayDir, { recursive: true, force: true })
      }
      if (targetOverlayDir) {
        fs.rmSync(targetOverlayDir, { recursive: true, force: true })
      }
    }
  }

  orca.panels.handle('studio.applyProposals', async ({ worktreePath, hunkIds, recompile }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        appliedCount: number
        skipped: { hunkId: string; reason: string }[]
        document?: ReviewDocument
        error?: string
      }>(
        remoteEnv,
        'studio.applyProposals',
        { worktreePath, ...(hunkIds ? { hunkIds } : {}), recompile },
        120_000
      )
      if (res.document) {
        relay.rememberWorktree(worktreePath, remoteEnv, [
          res.document.cleanPdfPath,
          res.document.diffPdfPath,
          res.document.originalPdfPath
        ])
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
        if (recompile) {
          orca.panels.post(
            'studio.pdfUpdated',
            toCleanJson({
              worktreePath: res.document.worktreePath,
              cleanPdfPath: res.document.cleanPdfPath,
              diffPdfPath: res.document.diffPdfPath,
              ok: true,
              summary: '远程编译完成'
            })
          )
        }
      }
      return toCleanJson(res)
    }

    await jobsHydrated
    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return { ok: false, appliedCount: 0, skipped: [], error: '未找到审阅会话文件' }
    }
    if (existing.doc.isReadOnly) {
      return { ok: false, appliedCount: 0, skipped: [], error: '当前分支为只读预览，请先创建 Worktree' }
    }
    const targets = existing.doc.hunks.filter((h) => {
      if (hunkIds && !hunkIds.includes(h.hunkId)) return false
      const p = h.latestProposal
      return Boolean(
        p && !p.appliedAt && !p.discarded && !p.structuralMode && typeof p.proposedText === 'string'
      )
    })

    // Group patches by file for safe bottom-to-top atomic application;
    // hard-block any stale proposal whose source block changed externally.
    const byFile = new Map<string, { hunk: ReviewHunk; patch: HunkPatch }[]>()
    const staleSkipped: { hunkId: string; reason: string }[] = []
    for (const h of targets) {
      const expectedText = h.status === 'reverted' ? h.oldText : h.newText
      const prop = h.latestProposal!
      if (prop.baseTextHash && prop.baseTextHash !== hashText(expectedText)) {
        prop.discarded = true
        staleSkipped.push({
          hunkId: h.hunkId,
          reason: '该改动块在生成提案后已被外部修改，旧提案已自动失效并拦截，请重新发起精修'
        })
        continue
      }
      const list = byFile.get(h.file) ?? []
      list.push({
        hunk: h,
        patch: {
          hunkId: h.hunkId,
          expectedText,
          replacementText: prop.proposedText,
          hintLine: h.newStart,
          contextBefore: h.contextBefore,
          contextAfter: h.contextAfter,
          allowAnchoredFallback: true
        }
      })
      byFile.set(h.file, list)
    }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      let appliedCount = 0
      const skipped: { hunkId: string; reason: string }[] = [...staleSkipped]

      for (const [relFile, items] of byFile.entries()) {
        const absFile = path.join(existing.doc.worktreePath, relFile)
        if (!fs.existsSync(absFile)) {
          for (const it of items) skipped.push({ hunkId: it.hunk.hunkId, reason: '目标文件不存在' })
          continue
        }
        const orig = fs.readFileSync(absFile, 'utf8')
        const res = applyHunkPatchesToText(
          orig,
          items.map((x) => x.patch)
        )
        if (res.applied.length > 0) {
          fs.writeFileSync(absFile, res.nextContent, 'utf8')
        }
        skipped.push(...res.skipped)
        for (const id of res.applied) {
          appliedCount += 1
          const item = items.find((x) => x.hunk.hunkId === id)
          if (item?.hunk.latestProposal) {
            const prevLines = item.hunk.newLines
            const nextText = item.hunk.latestProposal.proposedText.replace(/\r\n/g, '\n')
            const nextLines = nextText ? nextText.split('\n').length : 0
            const lineDelta = nextLines - prevLines
            item.hunk.newText = nextText
            item.hunk.newLines = nextLines
            item.hunk.wordDiff = computeWordDiff(item.hunk.oldText, item.hunk.newText)
            const appliedAt = Date.now()
            item.hunk.latestProposal.appliedAt = appliedAt
            item.hunk.status = 'pending'
            item.hunk.reopenedAfterEdit = undefined
            item.hunk.hasUncommittedChanges = true
            const aiNote: AppliedAiNote = {
              jobId: item.hunk.latestProposal.jobId,
              comment: item.hunk.latestProposal.comment,
              rationale: item.hunk.latestProposal.rationale,
              runner: item.hunk.latestProposal.runner,
              appliedAt
            }
            const existingNotes = item.hunk.appliedAiNotes ?? []
            if (!existingNotes.some((n) => n.jobId === aiNote.jobId)) {
              item.hunk.appliedAiNotes = [...existingNotes, aiNote]
            }
            const botActorLabel = aiNote.runner === 'orca-bot' ? 'AI Bot' : aiNote.runner
            appendProvenanceEntry(existing.doc.repoRoot || existing.doc.worktreePath, {
              file: item.hunk.file,
              actorKind: 'ai-bot',
              actorName: botActorLabel,
              summary: aiNote.comment.slice(0, 100),
              oldSnippet: item.hunk.oldText,
              newSnippet: nextText,
              lineHint: item.hunk.newStart
            })
            const aiFeedback: FeedbackMeta = {
              id: `AI-${item.hunk.appliedAiNotes.length}`,
              author: aiNote.runner === 'orca-bot' ? 'Bot' : aiNote.runner,
              source: aiNote.comment || 'Studio AI Refinement',
              status: 'applied',
              rationale: aiNote.rationale || aiNote.comment,
              needsDecision: false,
              origin: 'studio-ai',
              userInstruction: aiNote.comment
            }
            item.hunk.feedbackItems = [
              ...item.hunk.feedbackItems.filter(
                (f) =>
                  !(
                    f.origin === 'studio-ai' &&
                    f.userInstruction === aiNote.comment &&
                    f.rationale === aiFeedback.rationale
                  )
              ),
              aiFeedback
            ]
            if (item.hunk.sourceKind === 'free-edit' || item.hunk.sourceKind === 'git-commit') {
              item.hunk.sourceKind = 'studio-ai'
            }
            if (lineDelta !== 0) {
              for (const other of existing.doc.hunks) {
                if (
                  other.file === item.hunk.file &&
                  other.hunkId !== item.hunk.hunkId &&
                  other.newStart > item.hunk.newStart
                ) {
                  other.newStart = Math.max(1, other.newStart + lineDelta)
                }
              }
            }
              scheduler.markApplied(item.hunk.latestProposal.jobId)
              appendProvenanceEntry(existing.doc.repoRoot || existing.doc.worktreePath, {
                file: item.hunk.file,
                actorKind: 'ai-bot',
                actorName: aiNote.runner === 'orca-bot' ? 'AI Bot' : aiNote.runner,
                summary: (aiNote.comment || aiNote.rationale || 'AI 提案应用').slice(0, 100),
                oldSnippet: item.patch.expectedText,
                newSnippet: nextText,
                lineHint: item.hunk.newStart
              })
          }
        }
      }

      if (appliedCount > 0) {
        // Drop hunks whose proposed edit restored exact parity with the baseline (e.g. deleting stray blank spaces)
        existing.doc.hunks = existing.doc.hunks.filter((h) => h.oldText !== h.newText)
      }

      existing.doc.worktreeFingerprint = await computeWorktreeFingerprint({
        cwd: existing.doc.worktreePath,
        baseCommit: existing.doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: existing.doc.mainTex
      })
      writeReviewFileAtomic(existing.path, existing.doc)
      if (recompile && appliedCount > 0) {
        await recompileWorktreePdf(existing.doc, existing.path)
      }
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, appliedCount, skipped, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.recompilePdf', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        cleanPdfPath: string | null
        diffPdfPath: string | null
        summary: string
        document?: ReviewDocument
        error?: string
      }>(remoteEnv, 'studio.recompilePdf', { worktreePath }, 120_000)
      relay.rememberWorktree(worktreePath, remoteEnv, [res.cleanPdfPath, res.diffPdfPath])
      orca.panels.post(
        'studio.pdfUpdated',
        toCleanJson({
          worktreePath,
          cleanPdfPath: res.cleanPdfPath,
          diffPdfPath: res.diffPdfPath,
          ok: res.ok,
          summary: res.summary
        })
      )
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return {
        ok: false,
        cleanPdfPath: null,
        diffPdfPath: null,
        summary: '未找到审阅会话文件',
        error: '请先打开工作树审阅台'
      }
    }
    const res = await recompileWorktreePdf(existing.doc, existing.path)
    return toCleanJson({ ...res, document: existing.doc })
  })

  orca.panels.handle('studio.pdfInfo', async ({ pdfPath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(pdfPath)
    if (remoteEnv) {
      try {
        const { info, localPath } = await relay.ensureRemotePdfCached(remoteEnv, pdfPath)
        if (localPath) relay.registerCachedPdf(remoteEnv, pdfPath, localPath)
        return toCleanJson(info)
      } catch (err) {
        return {
          exists: false,
          path: pdfPath,
          pageCount: 0,
          byteLength: 0,
          mtimeMs: 0,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
    return toCleanJson(await pdfBridge.getInfo(pdfPath))
  })
  orca.panels.handle('studio.pdfReadChunk', async ({ pdfPath, offset, length }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(pdfPath)
    if (remoteEnv) {
      return toCleanJson(await relay.readRemotePdfChunk(remoteEnv, pdfPath, offset, length))
    }
    return toCleanJson(pdfBridge.readChunk(pdfPath, offset, length))
  })
  orca.panels.handle('studio.pdfRenderPage', async ({ pdfPath, page, dpi }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(pdfPath)
    if (remoteEnv) {
      const localCached = relay.findExistingCachedPdf(remoteEnv, pdfPath)
      if (localCached) return toCleanJson(await pdfBridge.renderPage(localCached, page, dpi))
      return toCleanJson(await relay.request(remoteEnv, 'studio.pdfRenderPage', { pdfPath, page, dpi }, 30_000))
    }
    return toCleanJson(await pdfBridge.renderPage(pdfPath, page, dpi))
  })
  orca.panels.handle('studio.pdfFindText', async ({ pdfPath, snippets }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(pdfPath)
    if (remoteEnv) {
      const localCached = relay.findExistingCachedPdf(remoteEnv, pdfPath)
      if (localCached) {
        const localHit = await pdfBridge.findTextPage(localCached, snippets)
        if (localHit.ok) return toCleanJson(localHit)
      }
      return toCleanJson(await relay.request(remoteEnv, 'studio.pdfFindText', { pdfPath, snippets }, 30_000))
    }
    return toCleanJson(await pdfBridge.findTextPage(pdfPath, snippets))
  })

  /* ------------------------------------------ collaborator comments + original PDF */

  orca.panels.handle('studio.getComments', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(await relay.request(remoteEnv, 'studio.getComments', { worktreePath }, 25_000))
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, sourcePath: null, comments: [], error: '未找到审阅会话文件' }
    try {
      const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
      const cloudDocs = existing.doc.isLiveCloudBaseline
        ? (liveCollab.getAllCloudDocs(repoRoot) ?? readAllCloudDocSnapshots(repoRoot)?.docs ?? null)
        : null
      const res = await loadReviewComments(existing.doc, cloudDocs)
      return toCleanJson({ ok: true, ...res })
    } catch (err) {
      return { ok: false, sourcePath: null, comments: [], error: err instanceof Error ? err.message : String(err) }
    }
  })

  const originalBuilds = new Map<string, Promise<void>>()
  const locateCache = new Map<string, { key: string; marks: CommentPdfMark[] }>()
  orca.panels.handle('studio.buildOriginalPdf', async ({ worktreePath, force }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        started: boolean
        originalPdfPath: string | null
        error?: string
      }>(remoteEnv, 'studio.buildOriginalPdf', { worktreePath, force }, 30_000)
      if (res.originalPdfPath) {
        relay.rememberWorktree(worktreePath, remoteEnv, [res.originalPdfPath])
      } else if (res.ok && res.started) {
        watchRemoteOriginalPdf(remoteEnv, worktreePath)
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, started: false, originalPdfPath: null, error: '未找到审阅会话文件' }
    const doc = existing.doc
    const repoRoot = doc.repoRoot || doc.worktreePath
    const cloudDocs = doc.isLiveCloudBaseline
      ? (liveCollab.getAllCloudDocs(repoRoot) ?? readAllCloudDocSnapshots(repoRoot)?.docs ?? null)
      : null
    const archiveRef = doc.isLiveCloudBaseline
      ? (doc.remoteMirror?.commit || doc.checkpoints?.[0]?.commit || doc.baseCommit)
      : doc.baseCommit
    const expectedStamp =
      doc.isLiveCloudBaseline && cloudDocs && cloudDocs.size > 0
        ? computeCloudDocsStamp(cloudDocs, archiveRef)
        : doc.baseCommit

    if (!force && originalPdfIsFresh(doc, expectedStamp)) {
      const target = originalPdfTarget(doc)
      if (doc.originalPdfPath !== target || doc.originalPdfBuiltForStamp !== expectedStamp) {
        doc.originalPdfPath = target
        doc.originalPdfBuiltForStamp = expectedStamp
        writeReviewFileAtomic(existing.path, doc)
      }
      return { ok: true, started: false, originalPdfPath: target }
    }
    if (!originalBuilds.has(worktreePath)) {
      const job = (async () => {
        let res: { ok: boolean; pdfPath: string | null; summary: string; builtStamp?: string }
        try {
          const cfg = await readConfig()
          const engine = detectLatexEngineForFile(path.join(doc.worktreePath, doc.mainTex), cfg.latexEngine)
          const freshCloudDocs = doc.isLiveCloudBaseline
            ? (liveCollab.getAllCloudDocs(repoRoot) ?? readAllCloudDocSnapshots(repoRoot)?.docs ?? cloudDocs)
            : null
          const freshStamp =
            doc.isLiveCloudBaseline && freshCloudDocs && freshCloudDocs.size > 0
              ? computeCloudDocsStamp(freshCloudDocs, archiveRef)
              : expectedStamp
          res = await buildOriginalPdf(doc, engine, {
            cloudDocs: freshCloudDocs,
            expectedStamp: freshStamp,
            archiveRef
          })
        } catch (err) {
          res = { ok: false, pdfPath: null, summary: err instanceof Error ? err.message : String(err) }
        }
        pdfBridge.clear()
        const latest = readSessionFile(worktreePath)
        if (latest && res.pdfPath) {
          latest.doc.originalPdfPath = res.pdfPath
          latest.doc.originalPdfBuiltForStamp = res.builtStamp ?? expectedStamp
          writeReviewFileAtomic(latest.path, latest.doc)
        }
        locateCache.delete(worktreePath)
        orca.panels.post(
          'studio.originalPdfUpdated',
          toCleanJson({
            worktreePath,
            ok: res.ok,
            originalPdfPath: res.pdfPath,
            originalPdfBuiltForStamp: res.builtStamp ?? expectedStamp,
            summary: res.summary
          })
        )
      })().finally(() => originalBuilds.delete(worktreePath))
      originalBuilds.set(worktreePath, job)
    }
    return { ok: true, started: true, originalPdfPath: null }
  })

  orca.panels.handle('studio.locateComments', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ ok: boolean; pdfPath: string | null; marks: CommentPdfMark[]; error?: string }>(
        remoteEnv,
        'studio.locateComments',
        { worktreePath },
        90_000
      )
      if (res.pdfPath) relay.rememberWorktree(worktreePath, remoteEnv, [res.pdfPath])
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, pdfPath: null, marks: [], error: '未找到审阅会话文件' }
    const doc = existing.doc
    const pdfPath =
      doc.originalPdfPath && fs.existsSync(doc.originalPdfPath)
        ? doc.originalPdfPath
        : originalPdfTarget(doc)
    if (!fs.existsSync(pdfPath)) return { ok: false, pdfPath: null, marks: [], error: 'Original PDF has not been built yet' }
    try {
      const { sourcePath, comments } = await loadReviewComments(doc)
      const key = [
        fs.statSync(pdfPath).mtimeMs,
        sourcePath ? fs.statSync(sourcePath).mtimeMs : 0,
        doc.baseCommit
      ].join('|')
      const cached = locateCache.get(worktreePath)
      if (cached && cached.key === key) return toCleanJson({ ok: true, pdfPath, marks: cached.marks })
      const marks = await locateCommentsInOriginal(doc, comments, resolvePythonBin(), HELPER_SCRIPT, pdfPath)
      locateCache.set(worktreePath, { key, marks })
      return toCleanJson({ ok: true, pdfPath, marks })
    } catch (err) {
      return { ok: false, pdfPath, marks: [], error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.panels.handle('studio.getImageCompare', async (input) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(input.worktreePath)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.getImageCompare', input, 45_000)
      )
    }
    return toCleanJson(await buildImageCompareAssets(input))
  })

  orca.panels.handle('studio.setImageStatus', async ({ worktreePath, imageId, status }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ ok: boolean; status: HunkStatus; document?: ReviewDocument; error?: string }>(
        remoteEnv,
        'studio.setImageStatus',
        { worktreePath, imageId, status },
        25_000
      )
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, status, error: '未找到审阅会话文件，请先刷新工作树' }
    if (existing.doc.isReadOnly) {
      return { ok: false, status: 'pending', error: '当前分支为只读预览，请先创建 Worktree 再修改图片' }
    }
    const img = (existing.doc.imageChanges ?? []).find((x) => x.imageId === imageId)
    if (!img) return { ok: false, status, error: `未找到图片改动 ${imageId}` }

    const prevStatus = img.status
    return await withWriteLock(existing.doc.worktreePath, async () => {
      if (status === 'reverted' && prevStatus !== 'reverted') {
        const res = await revertImageInWorktree(existing.doc.worktreePath, existing.doc.baseCommit, img)
        if (!res.ok) return { ok: false, status: prevStatus, error: res.error }
      } else if (prevStatus === 'reverted' && status !== 'reverted') {
        const res = await unrevertImageInWorktree(existing.doc.worktreePath, img)
        if (!res.ok) return { ok: false, status: prevStatus, error: res.error }
      }

      img.status = status
      img.reopenedAfterEdit = undefined
      existing.doc.worktreeFingerprint = await computeWorktreeFingerprint({
        cwd: existing.doc.worktreePath,
        baseCommit: existing.doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: existing.doc.mainTex
      })
      writeReviewFileAtomic(existing.path, existing.doc)
      const cleanDoc = toCleanJson(existing.doc)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, status, document: cleanDoc })
    })
  })

  /* ------------------------------------------ Phase 4: Git closeout & multi-platform sync */

  orca.panels.handle('studio.gitCommitWorktree', async ({ worktreePath, message }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        commit?: string
        summary?: string
        document?: ReviewDocument
        error?: string
      }>(remoteEnv, 'studio.gitCommitWorktree', { worktreePath, message }, 30_000)
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, error: '未找到审阅会话文件' }
    if (existing.doc.isReadOnly) return { ok: false, error: '只读分支无法提交，请先创建 Worktree' }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      const res = await commitWorktreeChanges(existing.doc.worktreePath, message)
      if (!res.ok) return res
      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ ...res, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.gitMergeToMain', async ({ worktreePath, commitDirtyFirst, commitMessage }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        summary?: string
        document?: ReviewDocument
        error?: string
      }>(remoteEnv, 'studio.gitMergeToMain', { worktreePath, commitDirtyFirst, commitMessage }, 35_000)
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, error: '未找到审阅会话文件' }
    if (existing.doc.isReadOnly) return { ok: false, error: '只读分支请先确认并创建 Worktree 后再合并' }
    const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
    const defaultBranch = existing.doc.defaultBranch || 'main'

    return await withWriteLock(existing.doc.worktreePath, async () => {
      const res = await mergeBranchIntoDefault({
        repoRoot,
        worktreePath: existing.doc.worktreePath,
        sourceBranch: existing.doc.branch,
        defaultBranch,
        commitDirtyFirst,
        commitMessage
      })
      if (!res.ok) return res
      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ ...res, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.checkpointPass', async ({ worktreePath, label, switchBaseToCheckpoint = true }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        checkpoint?: BranchCheckpoint
        commit?: string
        committedChanges?: boolean
        document?: ReviewDocument
        summary?: string
        error?: string
      }>(
        remoteEnv,
        'studio.checkpointPass',
        {
          worktreePath,
          ...(label?.trim() ? { label: label.trim() } : {}),
          switchBaseToCheckpoint
        },
        35_000
      )
      if (res.document) {
        try {
          const mirrorPath = getReviewFilePath(res.document.repoRoot || res.document.worktreePath, res.document.branch, {
            isReadOnly: res.document.isReadOnly
          })
          writeReviewFileAtomic(mirrorPath, res.document)
        } catch {
          // Non-fatal mirror write
        }
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) return { ok: false, error: '未找到审阅会话文件，请先刷新工作树' }
    if (existing.doc.isReadOnly) {
      return { ok: false, error: '只读分支无法敲定小轮，请先创建 Worktree' }
    }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      try {
        const cleanLabel = (label || '').replace(/[\r\n]+/g, ' ').trim()
        const commitMsg = cleanLabel
          ? `Revise pass checkpoint (${existing.doc.branch}): ${cleanLabel}`
          : `Revise pass checkpoint (${existing.doc.branch})`
        const commitRes = await commitWorktreeChanges(existing.doc.worktreePath, commitMsg)
        let committedChanges = false
        if (commitRes.ok) {
          committedChanges = true
        } else if (commitRes.error !== 'No uncommitted changes in this worktree') {
          return { ok: false, error: commitRes.error || '提交当前小轮改动失败' }
        }

        const checkpoint = await createPassCheckpointTag(
          existing.doc.worktreePath,
          existing.doc.branch,
          'HEAD',
          cleanLabel || undefined
        )
        stampPendingProvenanceToMilestone(
          existing.doc.repoRoot || existing.doc.worktreePath,
          checkpoint.tag
        )
        const nextBaseMode: BaseRefMode = switchBaseToCheckpoint ? 'last-pass' : existing.doc.baseMode
        const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
          preserveExisting: true,
          targetBranch: existing.doc.branch,
          baseMode: nextBaseMode,
          customBaseRef: nextBaseMode === 'custom' ? existing.doc.customBaseRef : undefined,
          reviewFilePathOverride: existing.path
        })
        const cleanDoc = toCleanJson(rebuilt.document)
        postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
        const summary = committedChanges
          ? `已敲定小轮 #${checkpoint.passNumber}（提交并标记 ${checkpoint.shortCommit}）`
          : `已敲定小轮 #${checkpoint.passNumber}（标记当前提交 ${checkpoint.shortCommit}）`
        return toCleanJson({
          ok: true,
          checkpoint,
          commit: checkpoint.shortCommit,
          committedChanges,
          document: cleanDoc,
          summary
        })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
  })

  orca.panels.handle(
    'studio.finishRound',
    async ({ worktreePath, createNextRound = true, nextBranchName, archiveLabel }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        const res = await relay.request<{
          ok: boolean
          mergedCommit?: string
          archiveTag?: string
          nextBranch?: string
          nextWorktreePath?: string
          openedNext?: boolean
          document?: ReviewDocument
          summary?: string
          error?: string
        }>(
          remoteEnv,
          'studio.finishRound',
          {
            worktreePath,
            createNextRound,
            ...(nextBranchName?.trim() ? { nextBranchName: nextBranchName.trim() } : {}),
            ...(archiveLabel?.trim() ? { archiveLabel: archiveLabel.trim() } : {})
          },
          45_000
        )
        if (res.ok && res.document) {
          const mirrorPath = getReviewFilePath(
            res.document.repoRoot || res.document.worktreePath,
            res.document.branch,
            { isReadOnly: res.document.isReadOnly }
          )
          try {
            writeReviewFileAtomic(mirrorPath, res.document)
          } catch {
            // Non-fatal mirror write
          }
          relay.rememberWorktree(res.document.worktreePath, remoteEnv, [
            res.document.cleanPdfPath,
            res.document.diffPdfPath,
            res.document.originalPdfPath,
            mirrorPath
          ])
          let openedNext = res.openedNext
          if (createNextRound && res.nextWorktreePath) {
            openedNext = await openInWideEditor(res.document.worktreePath, mirrorPath)
          }
          postSessionUpdatedSafe(orca,
            toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
          )
          return toCleanJson({ ...res, ...(openedNext !== undefined ? { openedNext } : {}) })
        }
        return toCleanJson(res)
      }

      const existing = readSessionFile(worktreePath)
      if (!existing) return { ok: false, error: '未找到审阅会话文件，请先刷新工作树' }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: '只读分支无法结束大轮，请先创建 Worktree' }
      }

      const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
      const defaultBranch = existing.doc.defaultBranch || 'main'
      const sourceBranch = existing.doc.branch
      const resolvedNextBranch = createNextRound
        ? (nextBranchName || '').trim() || suggestNextRoundBranchName(sourceBranch)
        : ''

      if (createNextRound) {
        if (!resolvedNextBranch || resolvedNextBranch === defaultBranch || resolvedNextBranch === sourceBranch) {
          return {
            ok: false,
            error: `下一大轮分支名不能与当前分支（${sourceBranch}）或主分支（${defaultBranch}）重名`
          }
        }
        try {
          await runGit(repoRoot, ['check-ref-format', '--branch', resolvedNextBranch])
        } catch {
          return { ok: false, error: `分支名不合法：${resolvedNextBranch}` }
        }
        try {
          await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${resolvedNextBranch}`])
          return {
            ok: false,
            error: `分支 ${resolvedNextBranch} 已存在，请换一个新的轮次分支名（例如 ${suggestNextRoundBranchName(resolvedNextBranch)}）`
          }
        } catch {
          // Good: next branch does not exist yet
        }
      }

      return await withWriteLock(existing.doc.worktreePath, async () => {
        try {
          const cleanLabel = (archiveLabel || '').replace(/[\r\n]+/g, ' ').trim()
          if (sourceBranch !== defaultBranch) {
            const mergeRes = await mergeBranchIntoDefault({
              repoRoot,
              worktreePath: existing.doc.worktreePath,
              sourceBranch,
              defaultBranch,
              commitDirtyFirst: true,
              commitMessage: cleanLabel
                ? `Finish round (${sourceBranch}): ${cleanLabel}`
                : `Finish round (${sourceBranch})`
            })
            if (!mergeRes.ok) {
              return { ok: false, error: mergeRes.error || `合并 ${sourceBranch} 到 ${defaultBranch} 失败` }
            }
          } else {
            const commitRes = await commitWorktreeChanges(
              existing.doc.worktreePath,
              cleanLabel ? `Finish round (${sourceBranch}): ${cleanLabel}` : `Finish round (${sourceBranch})`
            )
            if (!commitRes.ok && commitRes.error !== 'No uncommitted changes in this worktree') {
              return { ok: false, error: commitRes.error || '提交当前分支未保存改动失败' }
            }
          }

          const archived = await createRoundArchiveTag(
            repoRoot,
            sourceBranch,
            defaultBranch,
            cleanLabel || undefined
          )
          const mergedShort = archived.commit.slice(0, 7)

          if (createNextRound && resolvedNextBranch) {
            const created = await createWorktreeForBranch(repoRoot, resolvedNextBranch, {
              createBranchFrom: defaultBranch
            })
            const rebuiltNext = await buildReviewDocument(created.worktreePath, {
              preserveExisting: true,
              targetBranch: resolvedNextBranch,
              baseMode: 'merge-base'
            })
            activeReviewFiles.set(path.resolve(rebuiltNext.document.worktreePath), rebuiltNext.reviewFilePath)
            const cleanNextDoc = toCleanJson(rebuiltNext.document)
            const openedNext = await openInWideEditor(rebuiltNext.document.worktreePath, rebuiltNext.reviewFilePath)
            postSessionUpdatedSafe(orca, {
              worktreePath: cleanNextDoc.worktreePath,
              document: cleanNextDoc
            })
            return toCleanJson({
              ok: true,
              mergedCommit: mergedShort,
              archiveTag: archived.tag,
              nextBranch: resolvedNextBranch,
              nextWorktreePath: created.worktreePath,
              openedNext,
              document: cleanNextDoc,
              summary: `已结束 ${sourceBranch}（合入 ${defaultBranch} ${mergedShort}，归档 ${archived.tag}），并开启新大轮 ${resolvedNextBranch}`
            })
          }

          const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
            preserveExisting: true,
            targetBranch: existing.doc.branch,
            baseMode: existing.doc.baseMode,
            customBaseRef: existing.doc.customBaseRef,
            reviewFilePathOverride: existing.path
          })
          const cleanDoc = toCleanJson(rebuilt.document)
          postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
          return toCleanJson({
            ok: true,
            mergedCommit: mergedShort,
            archiveTag: archived.tag,
            document: cleanDoc,
            summary: `已结束 ${sourceBranch}（合入 ${defaultBranch} ${mergedShort}，归档 ${archived.tag}）`
          })
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      })
    }
  )

  orca.panels.handle('studio.getSyncConfig', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(await relay.request(remoteEnv, 'studio.getSyncConfig', { worktreePath }, 20_000))
    }
    try {
      const existing = readSessionFile(worktreePath)
      const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
      const paperSlug = existing?.doc.paperSlug || detectPaperInfo(repoRoot, repoRoot).paperSlug
      const platforms = await loadPlatformConfigs(orca)
      const { binding } = await resolveProjectBinding(orca, repoRoot, paperSlug)
      return toCleanJson({ ok: true, platforms, binding })
    } catch (err) {
      return { ok: false, platforms: [], binding: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.panels.handle('studio.saveSyncConfig', async ({ worktreePath, projectUrl, platformUpdate }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.saveSyncConfig', { worktreePath, projectUrl, platformUpdate }, 25_000)
      )
    }
    try {
      const existing = readSessionFile(worktreePath)
      const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
      const paperSlug = existing?.doc.paperSlug || detectPaperInfo(repoRoot, repoRoot).paperSlug

      if (platformUpdate) {
        await savePlatformConfig(orca, platformUpdate)
      }
      if (projectUrl !== undefined) {
        await saveProjectBindingUrl(orca, repoRoot, projectUrl)
      }

      const platforms = await loadPlatformConfigs(orca)
      const { binding } = await resolveProjectBinding(orca, repoRoot, paperSlug)
      let cleanDoc: ReviewDocument | undefined
      if (existing) {
        existing.doc.remoteBinding = binding
        writeReviewFileAtomic(existing.path, existing.doc)
        void maybeAutoConnectLiveCloud(existing.doc).catch(() => {})
        cleanDoc = toCleanJson(existing.doc)
        postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      }
      return toCleanJson({ ok: true, platforms, binding, ...(cleanDoc ? { document: cleanDoc } : {}) })
    } catch (err) {
      return { ok: false, platforms: [], binding: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.panels.handle('studio.remoteSyncPreflight', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.remoteSyncPreflight', { worktreePath }, 120_000)
      )
    }
    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return {
        ok: false,
        blocked: true,
        blockReason: 'Review session not found. Please refresh.',
        pulledFresh: false,
        upstreamChangedFiles: [],
        newCommentsCount: 0,
        pendingHunksCount: 0,
        pendingImagesCount: 0,
        actions: []
      }
    }
    return toCleanJson(
      await runRemoteSyncPreflight({
        orca,
        doc: existing.doc
      })
    )
  })

  orca.panels.handle('studio.checkOnlineUpdates', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        pulledFresh: boolean
        remoteMirror: ReviewDocument['remoteMirror']
        newCommentsCount: number
        document?: ReviewDocument
        summary?: string
        error?: string
      }>(remoteEnv, 'studio.checkOnlineUpdates', { worktreePath }, 120_000)
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return {
        ok: false,
        pulledFresh: false,
        remoteMirror: null,
        newCommentsCount: 0,
        error: 'Review session not found. Please refresh.'
      }
    }
    const checkRes = await checkOnlineUpdates({ orca, doc: existing.doc })
    if (!checkRes.ok) {
      return toCleanJson(checkRes)
    }
    const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
      preserveExisting: true,
      targetBranch: existing.doc.branch,
      baseMode: existing.doc.baseMode,
      customBaseRef: existing.doc.customBaseRef,
      reviewFilePathOverride: existing.path
    })
    const cleanDoc = toCleanJson(rebuilt.document)
    postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
    return toCleanJson({ ...checkRes, document: cleanDoc })
  })

  orca.panels.handle(
    'studio.mergeOnlineUpdates',
    async ({ worktreePath, allowConflictMarkers = false, switchBaseToCheckpoint = true }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        const res = await relay.request<{
          ok: boolean
          mergedCommit?: string
          checkpoint?: ReviewDocument['checkpoints'] extends Array<infer T> ? T : never
          snapshotId?: string
          hasConflicts?: boolean
          conflictedFiles?: string[]
          requiresCleanWorktree?: boolean
          alreadyUpToDate?: boolean
          summary?: string
          document?: ReviewDocument
          error?: string
        }>(
          remoteEnv,
          'studio.mergeOnlineUpdates',
          { worktreePath, allowConflictMarkers, switchBaseToCheckpoint },
          120_000
        )
        if (res.document) {
          postSessionUpdatedSafe(orca,
            toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
          )
        }
        return toCleanJson(res)
      }

      const existing = readSessionFile(worktreePath)
      if (!existing) {
        return { ok: false, error: 'Review session not found. Please refresh.' }
      }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: '只读对比模式不支持直接合入，请先返回可编辑工作树。' }
      }

      return await withWriteLock(existing.doc.worktreePath, async () => {
        const mergeRes = await mergeOnlineUpdatesIntoWorktree({
          orca,
          repoRoot: existing.doc.repoRoot || existing.doc.worktreePath,
          worktreePath: existing.doc.worktreePath,
          branch: existing.doc.branch,
          mainTex: existing.doc.mainTex,
          allowConflictMarkers
        })
        if (!mergeRes.ok) {
          return toCleanJson(mergeRes)
        }
        if (mergeRes.snapshot) {
          existing.doc.recentSnapshots = [
            mergeRes.snapshot,
            ...(existing.doc.recentSnapshots ?? [])
          ].slice(0, 12)
          writeReviewFileAtomic(existing.path, existing.doc)
        }
        if (mergeRes.checkpoint) {
          const repoRootForMerge = existing.doc.repoRoot || existing.doc.worktreePath
          const changedList = existing.doc.remoteMirror?.changedFiles ?? [existing.doc.mainTex]
          for (const cf of changedList.slice(0, 10)) {
            if (!cf) continue
            appendProvenanceEntry(repoRootForMerge, {
              file: cf,
              actorKind: 'cloud-collaborator',
              actorName: '线上修改',
              summary: mergeRes.checkpoint.label,
              newSnippet: mergeRes.checkpoint.label,
              milestoneTag: mergeRes.checkpoint.tag
            })
          }
        }
        const nextBaseMode =
          mergeRes.checkpoint && switchBaseToCheckpoint ? 'last-pass' : existing.doc.baseMode
        const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
          preserveExisting: true,
          targetBranch: existing.doc.branch,
          baseMode: nextBaseMode,
          customBaseRef: nextBaseMode === 'last-pass' ? undefined : existing.doc.customBaseRef,
          reviewFilePathOverride: existing.path
        })
        const cleanDoc = toCleanJson(rebuilt.document)
        postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
        return toCleanJson({ ...mergeRes, document: cleanDoc })
      })
    }
  )

  orca.panels.handle('studio.remoteSyncPush', async ({ worktreePath, selectedFiles, allowDelete, mergeToMainAfter }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<
        { ok: boolean; pushedCount: number; deletedCount: number; failedFiles: { file: string; error: string }[]; summary: string; document?: ReviewDocument; error?: string }
      >(remoteEnv, 'studio.remoteSyncPush', { worktreePath, selectedFiles, allowDelete, mergeToMainAfter }, 120_000)
      if (res.document) {
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: 'Review session not found', error: 'Review session not found' }
    }
    if (existing.doc.isReadOnly) {
      return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: 'Read-only branch cannot push', error: 'Create an editable worktree first.' }
    }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      const pushRes = await executeRemoteSyncPush({
        orca,
        doc: existing.doc,
        selectedFiles,
        allowDelete
      })
      if (pushRes.ok) {
        const repoRootForSnap = existing.doc.repoRoot || existing.doc.worktreePath
        const hadLiveSnap = Boolean(
          existing.doc.isLiveCloudBaseline || readAllCloudDocSnapshots(repoRootForSnap)
        )
        if (hadLiveSnap) {
          const failedSet = new Set(pushRes.failedFiles.map((f) => f.file))
          for (const relFile of selectedFiles) {
            if (failedSet.has(relFile) || !/\.(?:tex|bib|sty|cls|bst)$/i.test(relFile)) continue
            const absLocal = path.join(existing.doc.worktreePath, relFile)
            if (fs.existsSync(absLocal)) {
              const txt = fs.readFileSync(absLocal, 'utf8')
              writeSyncedAnchorText(repoRootForSnap, relFile, txt)
              writeCloudDocSnapshot(repoRootForSnap, relFile, txt)
            }
          }
        }
      }
      if (pushRes.ok && mergeToMainAfter && existing.doc.branch !== (existing.doc.defaultBranch || 'main')) {
        const mergeRes = await mergeBranchIntoDefault({
          repoRoot: existing.doc.repoRoot || existing.doc.worktreePath,
          worktreePath: existing.doc.worktreePath,
          sourceBranch: existing.doc.branch,
          defaultBranch: existing.doc.defaultBranch || 'main',
          commitDirtyFirst: true,
          commitMessage: `Sync to online LaTeX (${existing.doc.branch})`
        })
        if (mergeRes.ok) {
          pushRes.summary = `${pushRes.summary}；${mergeRes.summary}`
        } else {
          pushRes.summary = `${pushRes.summary}（但本地合并到主分支未完成：${mergeRes.error}）`
        }
      }
      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      postSessionUpdatedSafe(orca, { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ ...pushRes, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.openTexFile', async ({ worktreePath, relPath }) => {
    const absWt = path.resolve(worktreePath)
    try {
      const wsRes = await orca.host.call('workspace.list', {})
      const ws = wsRes.workspaces.find(
        (w) => w.path === worktreePath || path.resolve(w.path) === absWt
      )
      if (ws) {
        await orca.host.call('editor.open', { workspaceId: ws.id, path: relPath })
        return { opened: true }
      }
      return { opened: false, error: '该工作树尚未作为工作区打开，可用 Orca 打开其目录查看源码' }
    } catch (err) {
      return { opened: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.panels.handle('studio.openPdfExternal', async ({ pdfPath }) => {
    let targetPath = pdfPath
    const remoteEnv = await relay.resolveRemoteEnvForPath(pdfPath)
    if (remoteEnv) {
      try {
        const { localPath } = await relay.ensureRemotePdfCached(remoteEnv, pdfPath)
        if (localPath) {
          relay.registerCachedPdf(remoteEnv, pdfPath, localPath)
          targetPath = localPath
        }
      } catch (err) {
        return { opened: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { opened: false, error: 'PDF file not found' }
    }
    const opened = await openPathInOs(targetPath)
    return { opened: opened.ok, ...(opened.error ? { error: opened.error } : {}) }
  })

  orca.panels.handle('studio.bindChangelog', async ({ worktreePath, targetBranch, path: rawPath, pickKind }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      if (!rawPath && pickKind) {
        return {
          ok: false,
          error: `远程主机 ${remoteEnv} 不支持从本机弹窗选目录，请直接粘贴远程主机上的日志文件路径或目录路径。`
        }
      }
      const res = await relay.request<{
        ok: boolean
        cancelled?: boolean
        document?: ReviewDocument
        changelogSource?: ReviewDocument['changelogSource']
        error?: string
      }>(
        remoteEnv,
        'studio.bindChangelog',
        {
          worktreePath,
          ...(targetBranch ? { targetBranch } : {}),
          ...(rawPath ? { path: rawPath } : {})
        },
        30_000
      )
      if (res.document) {
        try {
          const mirrorPath = getReviewFilePath(res.document.repoRoot || res.document.worktreePath, res.document.branch, {
            isReadOnly: res.document.isReadOnly
          })
          writeReviewFileAtomic(mirrorPath, res.document)
        } catch {
          // Non-fatal mirror cache write
        }
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const absInput = path.resolve(worktreePath)
    let chosenPath = rawPath ? path.resolve(expandHome(rawPath.trim())) : ''

    if (!chosenPath && pickKind) {
      const picked =
        pickKind === 'dir'
          ? await pickLocalFolderDialog('Select a folder containing Markdown revision changelogs')
          : await pickLocalFileDialog('Select a Markdown revision changelog (.md)')
      if (picked.cancelled) return { ok: false, cancelled: true }
      if (!picked.path) return { ok: false, error: picked.error || 'No path selected' }
      chosenPath = path.resolve(picked.path)
    }

    if (!chosenPath || !fs.existsSync(chosenPath)) {
      return { ok: false, error: chosenPath ? `Path not found: ${chosenPath}` : 'Please select a file or folder' }
    }

    let kind: 'file' | 'dir' = 'file'
    try {
      const st = fs.statSync(chosenPath)
      if (st.isDirectory()) kind = 'dir'
      else if (st.isFile()) kind = 'file'
      else return { ok: false, error: 'Selected path must be a Markdown file or folder' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    const repoInfo = await inspectRepoBranches(absInput)
    const curWt = repoInfo.worktrees.find((w) => w.path === absInput)
    const resolvedBranch =
      targetBranch?.trim() ||
      curWt?.branch ||
      (await gitCmd(absInput, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() ||
      repoInfo.defaultBranch

    const bindings = await loadAllChangelogBindings()
    bindings[changelogBindingKey(repoInfo.repoRoot, resolvedBranch)] = {
      path: chosenPath,
      kind,
      boundAt: Date.now()
    }
    await saveAllChangelogBindings(bindings)

    const rebuilt = await buildReviewDocument(absInput, {
      preserveExisting: true,
      targetBranch: resolvedBranch
    })
    const cleanDoc = toCleanJson(rebuilt.document)
    postSessionUpdatedSafe(orca, {
      worktreePath: cleanDoc.worktreePath,
      document: cleanDoc
    })
    return toCleanJson({
      ok: true,
      document: cleanDoc,
      changelogSource: cleanDoc.changelogSource ?? null
    })
  })

  orca.panels.handle('studio.clearChangelogBinding', async ({ worktreePath, targetBranch }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{
        ok: boolean
        document?: ReviewDocument
        changelogSource?: ReviewDocument['changelogSource']
        error?: string
      }>(
        remoteEnv,
        'studio.clearChangelogBinding',
        {
          worktreePath,
          ...(targetBranch ? { targetBranch } : {})
        },
        30_000
      )
      if (res.document) {
        try {
          const mirrorPath = getReviewFilePath(res.document.repoRoot || res.document.worktreePath, res.document.branch, {
            isReadOnly: res.document.isReadOnly
          })
          writeReviewFileAtomic(mirrorPath, res.document)
        } catch {
          // Non-fatal mirror cache write
        }
        postSessionUpdatedSafe(orca,
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const absInput = path.resolve(worktreePath)
    const repoInfo = await inspectRepoBranches(absInput)
    const curWt = repoInfo.worktrees.find((w) => w.path === absInput)
    const resolvedBranch =
      targetBranch?.trim() ||
      curWt?.branch ||
      (await gitCmd(absInput, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() ||
      repoInfo.defaultBranch

    const bindings = await loadAllChangelogBindings()
    delete bindings[changelogBindingKey(repoInfo.repoRoot, resolvedBranch)]
    await saveAllChangelogBindings(bindings)

    const rebuilt = await buildReviewDocument(absInput, {
      preserveExisting: true,
      targetBranch: resolvedBranch
    })
    const cleanDoc = toCleanJson(rebuilt.document)
    postSessionUpdatedSafe(orca, {
      worktreePath: cleanDoc.worktreePath,
      document: cleanDoc
    })
    return toCleanJson({
      ok: true,
      document: cleanDoc,
      changelogSource: cleanDoc.changelogSource ?? null
    })
  })

  orca.panels.handle(
    'studio.connectLiveCloud',
    async ({ worktreePath, enabled = true, autoAbsorb }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        return toCleanJson(
          await relay.request(
            remoteEnv,
            'studio.connectLiveCloud',
            { worktreePath, enabled, ...(typeof autoAbsorb === 'boolean' ? { autoAbsorb } : {}) },
            30_000
          )
        )
      }

      const existing = readSessionFile(worktreePath)
      const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
      const repoKey = canonicalPath(repoRoot)
      const paperSlug = existing?.doc.paperSlug || detectPaperInfo(repoRoot, repoRoot).paperSlug

      if (typeof autoAbsorb === 'boolean') {
        liveAutoAbsorbPrefs.set(repoKey, autoAbsorb)
        if (!autoAbsorb) {
          for (const [tk, tv] of liveAutoAbsorbTimers.entries()) {
            if (tk.startsWith(`${repoKey}::`)) {
              clearTimeout(tv)
              activeDebounceTimers.delete(tv)
              liveAutoAbsorbTimers.delete(tk)
            }
          }
        }
      }

    if (!enabled) {
      liveDisabledRepos.add(repoKey)
      liveCollab.stopRepo(repoRoot)
      const rebuilt = existing
        ? await buildReviewDocument(existing.doc.worktreePath, {
            preserveExisting: true,
            targetBranch: existing.doc.branch,
            baseMode: existing.doc.baseMode,
            customBaseRef: existing.doc.customBaseRef,
            reviewFilePathOverride: existing.path
          })
        : null
      const cleanDoc = rebuilt ? toCleanJson(rebuilt.document) : undefined
      if (cleanDoc) {
        postSessionUpdatedSafe(orca, {
          worktreePath: cleanDoc.worktreePath,
          document: cleanDoc
        })
      }
      return toCleanJson({ ok: true, liveCloud: null, ...(cleanDoc ? { document: cleanDoc } : {}) })
    }

    liveDisabledRepos.delete(repoKey)
    const { binding, platform } = await resolveProjectBinding(orca, repoRoot, paperSlug)
    if (!binding) {
      return {
        ok: false,
        liveCloud: null,
        error: '尚未绑定 Overleaf / 在线 LaTeX 项目链接，请先在云端同步设置中粘贴项目链接。'
      }
    }
    const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
    if (!cookie) {
      return {
        ok: false,
        liveCloud: null,
        error: cookieErr || '尚未配置有效 Cookie，请先在云端同步设置中保存凭据。'
      }
    }

    const curLive = liveCollab.getState(repoRoot)
    if (curLive?.connected && typeof autoAbsorb === 'boolean') {
      const updatedState = liveCollab.setAutoAbsorb(repoRoot, autoAbsorb)
      if (autoAbsorb) {
        const docs = liveCollab.getAllCloudDocs(repoRoot)
        if (docs) {
          for (const relFile of docs.keys()) {
            scheduleCloudAutoAbsorb(repoKey, relFile)
          }
        }
      }
      const rebuiltNow = existing
        ? await buildReviewDocument(existing.doc.worktreePath, {
            preserveExisting: true,
            targetBranch: existing.doc.branch,
            baseMode: existing.doc.baseMode,
            customBaseRef: existing.doc.customBaseRef,
            reviewFilePathOverride: existing.path
          })
        : null
      const cleanNow = rebuiltNow ? toCleanJson(rebuiltNow.document) : undefined
      return toCleanJson({
        ok: true,
        liveCloud: updatedState,
        ...(cleanNow ? { document: cleanNow } : {})
      })
    }

    liveCollab.ensureStarted({
      repoRoot,
      baseUrl: binding.baseUrl,
      projectId: binding.projectId,
      projectUrl: binding.projectUrl,
      platformLabel: binding.platformLabel,
      cookie,
      ...(typeof autoAbsorb === 'boolean'
        ? { autoAbsorb }
        : liveAutoAbsorbPrefs.has(repoKey)
          ? { autoAbsorb: liveAutoAbsorbPrefs.get(repoKey) }
          : {})
    })

    // Wait up to 12s for initial joinProject + joinDoc snapshot so caller receives live state right away
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const st = liveCollab.getState(repoRoot)
      if (!st || st.connected || (!st.connecting && st.error)) break
      await new Promise((r) => setTimeout(r, 120))
    }

    const finalState = liveCollab.getState(repoRoot)
    const rebuilt = existing
      ? await buildReviewDocument(existing.doc.worktreePath, {
          preserveExisting: true,
          targetBranch: existing.doc.branch,
          baseMode: existing.doc.baseMode === 'custom' ? 'merge-base' : existing.doc.baseMode,
          reviewFilePathOverride: existing.path
        })
      : null
    const cleanDoc = rebuilt ? toCleanJson(rebuilt.document) : undefined
    if (cleanDoc) {
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
    }
    return toCleanJson({
      ok: Boolean(finalState?.connected),
      liveCloud: finalState,
      ...(cleanDoc ? { document: cleanDoc } : {}),
      ...(finalState?.error ? { error: finalState.error } : {})
    })
  })

  orca.panels.handle(
    'studio.absorbCloudHunk',
    async ({ worktreePath, hunkId, allUntouched, onlyNonConflicting }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        return toCleanJson(
          await relay.request(
            remoteEnv,
            'studio.absorbCloudHunk',
            { worktreePath, hunkId, allUntouched, onlyNonConflicting },
            30_000
          )
        )
      }

      const existing = readSessionFile(worktreePath)
      if (!existing) return { ok: false, absorbedCount: 0, error: '未找到审阅会话文件，请先刷新' }
      if (existing.doc.isReadOnly) {
        return { ok: false, absorbedCount: 0, error: '只读预览模式不支持写入本地文件' }
      }
      const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
      const cloudDocs =
        liveCollab.getAllCloudDocs(repoRoot) ?? readAllCloudDocSnapshots(repoRoot)?.docs ?? null
      if (!cloudDocs) {
        return { ok: false, absorbedCount: 0, error: '实时云端尚未连接，请先连接云端' }
      }

      return await withWriteLock(existing.doc.worktreePath, async () => {
        let absorbedCount = 0
        let customSummary = ''

        if (hunkId && !allUntouched) {
          const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
          if (!hunk) return { ok: false, absorbedCount: 0, error: `未找到改动块 ${hunkId}` }
          const absLocal = path.join(existing.doc.worktreePath, hunk.file)
          const cDoc = cloudDocs.get(hunk.file)
          if (!cDoc) return { ok: false, absorbedCount: 0, error: `云端未找到文档 ${hunk.file}` }

          if (onlyNonConflicting && hunk.baseText !== undefined && fs.existsSync(absLocal)) {
            const partial = mergeNonConflictingCloudIntoLocal(
              hunk.baseText,
              hunk.oldText,
              hunk.newText
            )
            if (partial.absorbedCount <= 0 || partial.nextLocalText === hunk.newText) {
              return {
                ok: false,
                absorbedCount: 0,
                error: '该段所有差异均为双方同句重叠修改，无法自动分拆，请使用「让 Bot 融合三方」或直接双击编辑'
              }
            }
            const curLocal = fs.readFileSync(absLocal, 'utf8')
            const patchedLocal = applyHunkPatchesToText(curLocal, [
              {
                hunkId: hunk.hunkId,
                expectedText: hunk.newText,
                replacementText: partial.nextLocalText,
                hintLine: hunk.newStart,
                contextBefore: hunk.contextBefore,
                contextAfter: hunk.contextAfter,
                allowAnchoredFallback: true
              }
            ])
            if (patchedLocal.applied.length === 0) {
              return {
                ok: false,
                absorbedCount: 0,
                error: patchedLocal.skipped[0]?.reason || '本地文件已变化，请先刷新审阅台'
              }
            }
            fs.writeFileSync(absLocal, patchedLocal.nextContent, 'utf8')

            const prevAnchor = await ensureSyncedAnchorForFile({
              repoRoot,
              gitCwd: existing.doc.worktreePath,
              baseCommit: existing.doc.baseCommit,
              relFile: hunk.file,
              cloudText: cDoc.text,
              localText: patchedLocal.nextContent
            })
            const patchedAnchor = applyHunkPatchesToText(prevAnchor, [
              {
                hunkId: hunk.hunkId,
                expectedText: hunk.baseText,
                replacementText: partial.nextBaseText,
                hintLine: hunk.oldStart,
                contextBefore: hunk.contextBefore,
                contextAfter: hunk.contextAfter,
                allowAnchoredFallback: true
              }
            ])
            const nextAnchor =
              patchedAnchor.applied.length > 0 ? patchedAnchor.nextContent : prevAnchor
            writeSyncedAnchorText(repoRoot, hunk.file, nextAnchor)
            absorbedCount = partial.absorbedCount
            customSummary =
              partial.remainingConflicts > 0
                ? `已无损并入 ${absorbedCount} 处云端新写内容（保留本地修改，仅剩 ${partial.remainingConflicts} 处同句重叠待确认）`
                : `已无损并入 ${absorbedCount} 处云端新写内容，本段已转为纯本地待推修改`
          } else if (!fs.existsSync(absLocal)) {
          fs.mkdirSync(path.dirname(absLocal), { recursive: true })
          fs.writeFileSync(absLocal, cDoc.text, 'utf8')
          writeSyncedAnchorText(repoRoot, hunk.file, cDoc.text)
          absorbedCount = 1
        } else {
          const curLocal = fs.readFileSync(absLocal, 'utf8')
          const isBlankLineCountOnly =
            hunk.oldText === hunk.newText &&
            hunk.oldText.trim() === '' &&
            hunk.oldLines !== hunk.newLines
          const patched = isBlankLineCountOnly
            ? { applied: [] as string[], skipped: [], nextContent: curLocal }
            : applyHunkPatchesToText(curLocal, [
                {
                  hunkId: hunk.hunkId,
                  expectedText: hunk.newText,
                  replacementText: hunk.oldText,
                  hintLine: hunk.newStart,
                  contextBefore: hunk.contextBefore,
                  contextAfter: hunk.contextAfter,
                  allowAnchoredFallback: true
                }
              ])
          if (isBlankLineCountOnly) {
            const eol = curLocal.includes('\r\n') ? '\r\n' : '\n'
            const lines = curLocal.split(/\r?\n/)
            const startIdx = Math.max(0, hunk.newStart - 1)
            const slice = lines.slice(startIdx, startIdx + hunk.newLines)
            const sliceAllBlank = slice.length === hunk.newLines && slice.every((l) => l.trim() === '')
            if (sliceAllBlank) {
              const replacementLines = Array.from({ length: hunk.oldLines }, () => '')
              lines.splice(startIdx, hunk.newLines, ...replacementLines)
              const nextLocal = lines.join(eol)
              fs.writeFileSync(absLocal, nextLocal, 'utf8')
              const baseText = await ensureSyncedAnchorForFile({
                repoRoot,
                gitCwd: existing.doc.worktreePath,
                baseCommit: existing.doc.baseCommit,
                relFile: hunk.file,
                cloudText: cDoc.text,
                localText: nextLocal
              })
              const rec = reconcileThreeWayDocument({
                baseText,
                cloudText: cDoc.text,
                localText: nextLocal,
                autoAbsorbUntouched: false
              })
              writeSyncedAnchorText(repoRoot, hunk.file, rec.nextBaseText)
              absorbedCount = 1
            }
          }
          if (absorbedCount > 0) {
            // Blank-line count diff absorbed surgically above
          } else if (patched.applied.length > 0) {
            fs.writeFileSync(absLocal, patched.nextContent, 'utf8')
            const baseText = await ensureSyncedAnchorForFile({
              repoRoot,
              gitCwd: existing.doc.worktreePath,
              baseCommit: existing.doc.baseCommit,
              relFile: hunk.file,
              cloudText: cDoc.text,
              localText: patched.nextContent
            })
            const rec = reconcileThreeWayDocument({
              baseText,
              cloudText: cDoc.text,
              localText: patched.nextContent,
              autoAbsorbUntouched: false
            })
            writeSyncedAnchorText(repoRoot, hunk.file, rec.nextBaseText)
            absorbedCount = 1
          } else {
            // Fallback to full untouched paragraph reconcile on that file
            const baseText = await ensureSyncedAnchorForFile({
              repoRoot,
              gitCwd: existing.doc.worktreePath,
              baseCommit: existing.doc.baseCommit,
              relFile: hunk.file,
              cloudText: cDoc.text,
              localText: curLocal
            })
            const rec = reconcileThreeWayDocument({
              baseText,
              cloudText: cDoc.text,
              localText: curLocal,
              autoAbsorbUntouched: true
            })
            if (rec.localModified) {
              fs.writeFileSync(absLocal, rec.nextLocalText, 'utf8')
              writeSyncedAnchorText(repoRoot, hunk.file, rec.nextBaseText)
              absorbedCount = Math.max(1, rec.absorbed.length)
            }
          }
        }
      } else {
        for (const [relFile, cDoc] of cloudDocs.entries()) {
          const absLocal = path.join(existing.doc.worktreePath, relFile)
          if (!fs.existsSync(absLocal)) continue
          const curLocal = fs.readFileSync(absLocal, 'utf8')
          const baseText = await ensureSyncedAnchorForFile({
            repoRoot,
            gitCwd: existing.doc.worktreePath,
            baseCommit: existing.doc.baseCommit,
            relFile,
            cloudText: cDoc.text,
            localText: curLocal
          })
          const rec = reconcileThreeWayDocument({
            baseText,
            cloudText: cDoc.text,
            localText: curLocal,
            autoAbsorbUntouched: true
          })
          if (rec.localModified) {
            fs.writeFileSync(absLocal, rec.nextLocalText, 'utf8')
            writeSyncedAnchorText(repoRoot, relFile, rec.nextBaseText)
            absorbedCount += Math.max(1, rec.absorbed.length)
          }
        }
      }

      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      postSessionUpdatedSafe(orca, {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({
        ok: true,
        absorbedCount,
        summary: customSummary || `已同步 ${absorbedCount} 处云端改动到本地工作稿`,
        document: cleanDoc
      })
    })
  })

  orca.panels.handle(
    'studio.pushHunksToCloud',
    async ({ worktreePath, hunkIds = [], imageIds = [], conflictResolution }) => {
      const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
      if (remoteEnv) {
        return toCleanJson(
          await relay.request(
            remoteEnv,
            'studio.pushHunksToCloud',
            { worktreePath, hunkIds, imageIds, conflictResolution },
            60_000
          )
        )
      }

      const existing = readSessionFile(worktreePath)
      if (!existing) {
        return {
          ok: false,
          pushedHunks: 0,
          pushedImages: 0,
          failed: [],
          summary: '未找到审阅会话文件',
          error: '未找到审阅会话文件，请先刷新'
        }
      }
      if (existing.doc.isReadOnly) {
        return {
          ok: false,
          pushedHunks: 0,
          pushedImages: 0,
          failed: [],
          summary: '只读预览模式无法推送到云端',
          error: '请先返回实时协作或切换到可编辑工作树'
        }
      }

      // Conflict resolution: adopt cloud version locally (`use-cloud`)
      if (conflictResolution === 'use-cloud' && hunkIds.length > 0) {
        return await withWriteLock(existing.doc.worktreePath, async () => {
          const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
          let resolved = 0
          const failed: { id: string; error: string }[] = []
          for (const hid of hunkIds) {
            const hunk = existing.doc.hunks.find((h) => h.hunkId === hid)
            if (!hunk) {
              failed.push({ id: hid, error: '未找到该改动块' })
              continue
            }
            const absLocal = path.join(existing.doc.worktreePath, hunk.file)
            if (!fs.existsSync(absLocal)) {
              failed.push({ id: hid, error: `本地文件不存在：${hunk.file}` })
              continue
            }
            const curLocal = fs.readFileSync(absLocal, 'utf8')
            const patched = applyHunkPatchesToText(curLocal, [
              {
                hunkId: hunk.hunkId,
                expectedText: hunk.newText,
                replacementText: hunk.oldText,
                hintLine: hunk.newStart,
                contextBefore: hunk.contextBefore,
                contextAfter: hunk.contextAfter,
                allowAnchoredFallback: true
              }
            ])
            if (patched.applied.length === 0) {
              failed.push({ id: hid, error: patched.skipped[0]?.reason || '无法替换本地段落' })
              continue
            }
            fs.writeFileSync(absLocal, patched.nextContent, 'utf8')
            const cloudText =
              liveCollab.getCloudDocText(repoRoot, hunk.file) ??
              readAllCloudDocSnapshots(repoRoot)?.docs.get(hunk.file)?.text ??
              patched.nextContent
            const baseText = await ensureSyncedAnchorForFile({
              repoRoot,
              gitCwd: existing.doc.worktreePath,
              baseCommit: existing.doc.baseCommit,
              relFile: hunk.file,
              cloudText,
              localText: patched.nextContent
            })
            const rec = reconcileThreeWayDocument({
              baseText,
              cloudText,
              localText: patched.nextContent,
              autoAbsorbUntouched: false
            })
            writeSyncedAnchorText(repoRoot, hunk.file, rec.nextBaseText)
            resolved += 1
          }
          const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
            preserveExisting: true,
            targetBranch: existing.doc.branch,
            baseMode: existing.doc.baseMode,
            customBaseRef: existing.doc.customBaseRef,
            reviewFilePathOverride: existing.path
          })
          const cleanDoc = toCleanJson(rebuilt.document)
          postSessionUpdatedSafe(orca, {
            worktreePath: cleanDoc.worktreePath,
            document: cleanDoc
          })
          return toCleanJson({
            ok: failed.length === 0 && resolved > 0,
            pushedHunks: resolved,
            pushedImages: 0,
            failed,
            summary: `已采用 ${resolved} 处云端版本并更新本地工作稿`,
            document: cleanDoc
          })
        })
      }

      const repoRoot = existing.doc.repoRoot || existing.doc.worktreePath
      const { binding, platform } = await resolveProjectBinding(orca, repoRoot, existing.doc.paperSlug)
      if (!binding) {
        return {
          ok: false,
          pushedHunks: 0,
          pushedImages: 0,
          failed: [],
          summary: '尚未绑定云端项目链接',
          error: '请先在云端同步设置中绑定 Overleaf 项目链接与 Cookie。'
        }
      }
      const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
      if (!cookie) {
        return {
          ok: false,
          pushedHunks: 0,
          pushedImages: 0,
          failed: [],
          summary: '缺少云端 Cookie 凭据',
          error: cookieErr || '请先在云端同步设置中配置有效 Cookie。'
        }
      }

      // Ensure live Socket.IO session is connected for surgical OT push
      if (hunkIds.length > 0 && !liveCollab.getState(repoRoot)?.connected) {
        liveDisabledRepos.delete(canonicalPath(repoRoot))
        liveCollab.ensureStarted({
          repoRoot,
          baseUrl: binding.baseUrl,
          projectId: binding.projectId,
          projectUrl: binding.projectUrl,
          platformLabel: binding.platformLabel,
          cookie
        })
        const deadline = Date.now() + 12_000
        while (Date.now() < deadline) {
          const st = liveCollab.getState(repoRoot)
          if (!st || st.connected || (!st.connecting && st.error)) break
          await new Promise((r) => setTimeout(r, 120))
        }
      }

      return await withWriteLock(existing.doc.worktreePath, async () => {
        let pushedHunks = 0
        let pushedImages = 0
        let deletedImages = 0
        let uploadedImages = 0
        const failed: { id: string; error: string }[] = []

        // Sort selected hunks bottom-to-top per file so earlier line numbers stay invariant
        const targetHunks = hunkIds
          .map((id) => existing.doc.hunks.find((h) => h.hunkId === id))
          .filter((h): h is ReviewHunk => Boolean(h))
          .sort((a, b) => (a.file === b.file ? b.oldStart - a.oldStart : a.file.localeCompare(b.file)))

        for (const hunk of targetHunks) {
          const res = await liveCollab.pushSingleHunk({
            repoRoot,
            file: hunk.file,
            oldText: hunk.oldText,
            newText: hunk.newText,
            contextBefore: hunk.contextBefore,
            contextAfter: hunk.contextAfter,
            oldStart: hunk.oldStart,
            oldLines: hunk.oldLines,
            newLines: hunk.newLines
          })
          if (!res.ok) {
            failed.push({ id: hunk.hunkId, error: res.error || '单条 OT 推送失败' })
            continue
          }
          pushedHunks += 1
          hunk.status = 'accepted'
          hunk.acceptedText = hunk.newText
          hunk.acceptedAt = Date.now()

          // Advance 3-way anchor ONLY for this pushed hunk so unpushed sibling hunks stay pending
          const absLocal = path.join(existing.doc.worktreePath, hunk.file)
          const curLocal = fs.existsSync(absLocal) ? fs.readFileSync(absLocal, 'utf8') : hunk.newText
          const curCloud = res.cloudText ?? liveCollab.getCloudDocText(repoRoot, hunk.file) ?? curLocal
          const prevAnchor = await ensureSyncedAnchorForFile({
            repoRoot,
            gitCwd: existing.doc.worktreePath,
            baseCommit: existing.doc.baseCommit,
            relFile: hunk.file,
            cloudText: curCloud,
            localText: curLocal
          })
          const patchedAnchorRes = applyHunkPatchesToText(prevAnchor, [
            {
              hunkId: hunk.hunkId,
              expectedText: hunk.oldText,
              replacementText: hunk.newText,
              hintLine: hunk.oldStart,
              contextBefore: hunk.contextBefore,
              contextAfter: hunk.contextAfter,
              allowAnchoredFallback: true
            }
          ])
          const intermediateAnchor =
            patchedAnchorRes.applied.length > 0 ? patchedAnchorRes.nextContent : prevAnchor
          const rec = reconcileThreeWayDocument({
            baseText: intermediateAnchor,
            cloudText: curCloud,
            localText: curLocal,
            autoAbsorbUntouched: false
          })
          writeSyncedAnchorText(repoRoot, hunk.file, rec.nextBaseText)
          writeCloudDocSnapshot(repoRoot, hunk.file, curCloud)
        }

        if (imageIds.length > 0) {
          const targetImgs = imageIds
            .map((id) => (existing.doc.imageChanges ?? []).find((im) => im.imageId === id))
            .filter((im): im is ReviewImageChange => Boolean(im))
          if (targetImgs.length > 0) {
            const imgPush = await executeRemoteSyncPush({
              orca,
              doc: existing.doc,
              selectedFiles: targetImgs.map((im) => im.file),
              allowDelete: true
            })
            const failedFileSet = new Set(imgPush.failedFiles.map((f) => f.file))
            for (const im of targetImgs) {
              if (failedFileSet.has(im.file)) {
                const f = imgPush.failedFiles.find((x) => x.file === im.file)
                failed.push({ id: im.imageId, error: f?.error || imgPush.error || '图片上传失败' })
              } else if (imgPush.ok || imgPush.pushedCount > 0 || imgPush.deletedCount > 0) {
                im.status = 'accepted'
                pushedImages += 1
                if (im.changeKind === 'deleted') deletedImages += 1
                else uploadedImages += 1
              } else {
                failed.push({ id: im.imageId, error: imgPush.error || '图片上传失败' })
              }
            }
          }
        }

        writeReviewFileAtomic(existing.path, existing.doc)
        const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
          preserveExisting: true,
          targetBranch: existing.doc.branch,
          baseMode: existing.doc.baseMode,
          customBaseRef: existing.doc.customBaseRef,
          reviewFilePathOverride: existing.path
        })
        const cleanDoc = toCleanJson(rebuilt.document)
        postSessionUpdatedSafe(orca, {
          worktreePath: cleanDoc.worktreePath,
          document: cleanDoc
        })

        const parts: string[] = []
        if (pushedHunks > 0) parts.push(`已实时推送 ${pushedHunks} 处改动到云端`)
        if (uploadedImages > 0) parts.push(`已上传 ${uploadedImages} 张图表到云端`)
        if (deletedImages > 0) parts.push(`已从云端删除 ${deletedImages} 张废弃图表`)
        if (failed.length > 0) parts.push(`${failed.length} 项未成功（${failed[0].error}）`)

        return toCleanJson({
          ok: failed.length === 0 && pushedHunks + pushedImages > 0,
          pushedHunks,
          pushedImages,
          failed,
          summary: parts.join('，') || '没有可推送的改动项',
          ...(failed.length > 0 ? { error: failed[0].error } : {}),
          document: cleanDoc
        })
      })
    }
  )

  orca.panels.handle('studio.getFullManuscriptCompare', async ({ worktreePath, file }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.getFullManuscriptCompare', { worktreePath, file }, 30_000)
      )
    }

    const existing =
      readSessionFile(worktreePath) ?? (await buildReviewDocument(worktreePath, true).then((r) => ({ path: r.reviewFilePath, doc: r.document })))
    const doc = existing.doc
    const repoRoot = doc.repoRoot || doc.worktreePath
    const liveCloudDocs = liveCollab.getAllCloudDocs(repoRoot)
    const liveState = liveCollab.getState(repoRoot)
    const hasLiveOnlineDocs = Boolean(
      liveCloudDocs && liveCloudDocs.size > 0 && liveState?.connected
    )
    const cachedCloudSnapshot =
      !hasLiveOnlineDocs && doc.remoteBinding ? readAllCloudDocSnapshots(repoRoot) : null
    const cloudDocs = hasLiveOnlineDocs
      ? liveCloudDocs
      : cachedCloudSnapshot && cachedCloudSnapshot.docs.size > 0
        ? cachedCloudSnapshot.docs
        : null

    const fileSet = new Set<string>()
    if (doc.mainTex) fileSet.add(doc.mainTex)
    if (cloudDocs) {
      for (const f of cloudDocs.keys()) fileSet.add(f)
    }
    for (const h of doc.hunks) fileSet.add(h.file)
    const availableFiles = [...fileSet]
    const targetFile = file && fileSet.has(file) ? file : (doc.mainTex || availableFiles[0] || 'main.tex')

    const isLive = Boolean(
      doc.isLiveCloudBaseline &&
        !doc.isReadOnly &&
        !doc.customTargetRef &&
        cloudDocs &&
        cloudDocs.has(targetFile)
    )
    const isOfflineCloudSnapshot = Boolean(isLive && !hasLiveOnlineDocs)
    const offlineCloudSnapshotAt =
      isOfflineCloudSnapshot && cachedCloudSnapshot
        ? new Date(cachedCloudSnapshot.updatedAt).toISOString()
        : undefined

    let leftText = ''
    let rightText = ''
    let baseText: string | undefined
    let leftTitle = ''
    let rightTitle = ''

    if (isLive && cloudDocs) {
      leftText = cloudDocs.get(targetFile)?.text ?? ''
      const absLocal = path.join(doc.worktreePath, targetFile)
      rightText = fs.existsSync(absLocal) ? fs.readFileSync(absLocal, 'utf8') : ''
      baseText = await ensureSyncedAnchorForFile({
        repoRoot,
        gitCwd: doc.worktreePath,
        baseCommit: doc.baseCommit,
        relFile: targetFile,
        cloudText: leftText,
        localText: rightText
      })
      if (isOfflineCloudSnapshot) {
        const snapStamp = formatShortMirrorTime(offlineCloudSnapshotAt)
        leftTitle = `🟠 云端离线快照${snapStamp ? ` (${snapStamp})` : ''}`
      } else {
        leftTitle = `🟢 云端实时原稿 (${doc.remoteBinding?.platformLabel || 'Overleaf'})`
      }
      rightTitle = `✍️ 本地工作稿 (${doc.branch})`
    } else {
      leftText = await runGit(doc.worktreePath, ['show', `${doc.baseCommit}:${targetFile}`]).catch(() => '')
      if (doc.customTargetRef || doc.isReadOnly) {
        const tRef = doc.targetRef || doc.customTargetRef || doc.branch
        rightText = await runGit(doc.worktreePath, ['show', `${tRef}:${targetFile}`]).catch(() => '')
      } else {
        const absLocal = path.join(doc.worktreePath, targetFile)
        rightText = fs.existsSync(absLocal) ? fs.readFileSync(absLocal, 'utf8') : ''
      }
      leftTitle = `基准：${doc.baseLabel || doc.baseCommit.slice(0, 7)}`
      rightTitle = doc.targetLabel ? `对比：${doc.targetLabel}` : `工作稿：${doc.branch}`
    }

    return toCleanJson({
      ok: true,
      file: targetFile,
      availableFiles,
      leftTitle,
      rightTitle,
      isLiveCloud: isLive,
      ...(isOfflineCloudSnapshot ? { isOfflineCloudSnapshot: true } : {}),
      ...(offlineCloudSnapshotAt ? { offlineCloudSnapshotAt } : {}),
      isReadOnly: Boolean(doc.isReadOnly),
      leftText,
      rightText,
      ...(baseText !== undefined ? { baseText } : {}),
      collaborators: liveState?.collaborators ?? [],
      recentCloudEdits: (liveState?.recentCloudEdits ?? []).filter((e) => e.file === targetFile)
    } satisfies FullManuscriptComparePayload)
  })

  orca.panels.handle('studio.updateLocalCursor', async ({ worktreePath, file, row, column }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(
        await relay.request(remoteEnv, 'studio.updateLocalCursor', { worktreePath, file, row, column }, 8_000)
      )
    }
    const existing = readSessionFile(worktreePath)
    const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
    liveCollab.updateLocalCursor({ repoRoot, file, row, column })
    return { ok: true }
  })

  orca.commands.register('latex-revise-studio.openReview', async () => {
    const worktrees = await discoverWorktrees()
    if (worktrees.length === 0) {
      return 'No LaTeX repositories found. Open a LaTeX project in Orca or bind a local folder in the LaTeX Revise Studio panel.'
    }
    const target = worktrees[0]
    const { reviewFilePath } = await buildReviewDocument(target.worktreePath, true)
    await openInWideEditor(target.worktreePath, reviewFilePath)
    return `Opened ${target.paperSlug} (${target.branch}) in LaTeX Revise Studio`
  })
}

export function deactivate(): void {
  for (const w of activeFsWatchers) {
    try {
      w.close()
    } catch {
      // ignore
    }
  }
  activeFsWatchers.clear()
  for (const t of liveAutoAbsorbTimers.values()) clearTimeout(t)
  liveAutoAbsorbTimers.clear()
  for (const t of liveCloudDiffRefreshTimers.values()) clearTimeout(t)
  liveCloudDiffRefreshTimers.clear()
  liveAutoAbsorbPrefs.clear()
  for (const t of activeDebounceTimers) clearTimeout(t)
  activeDebounceTimers.clear()
  for (const t of activeRemoteTimers) clearInterval(t)
  activeRemoteTimers.clear()
  activeLiveCollab?.stopAll()
  activeLiveCollab = null
  activeWorktreeByRepo.clear()
  activeScheduler?.dispose()
  activeScheduler = null
  activePdfBridge?.clear()
  activePdfBridge = null
  activeStorageApi = null
  activeOrcaApi = null
}
