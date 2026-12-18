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
  computeWordDiff,
  parseChangelogMarkdown,
  type HunkPatch
} from './lib/diff-engine'
import {
  collectAllChanges,
  computeWorktreeFingerprint,
  createWorktreeForBranch,
  detectMainTexInDir,
  inspectRepoBranches,
  isIgnoredArtifact,
  isLikelyLatexDir,
  resolveBaseCommit,
  runGit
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
  commitWorktreeChanges,
  executeRemoteSyncPush,
  loadPlatformConfigs,
  mergeBranchIntoDefault,
  resolveProjectBinding,
  runRemoteSyncPreflight,
  savePlatformConfig,
  saveProjectBindingUrl
} from './lib/latex-platform-sync'
import { HELPER_SCRIPT, PdfBridge, resolvePythonBin } from './lib/pdf-bridge'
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
  loadReviewComments,
  locateCommentsInOriginal,
  originalPdfIsFresh,
  originalPdfTarget
} from './lib/review-comments'
import type {
  AvailableBot,
  BaseRefMode,
  CommentPdfMark,
  HunkStatus,
  JobKind,
  PaperRepoSummary,
  RefinementJob,
  ReviewDocument,
  ReviewHunk,
  ReviewImageChange,
  RunnerMode,
  WorktreeSnapshot,
  WorktreeSummary
} from './types'

const execFileAsync = promisify(execFile)
const JOBS_STORAGE_KEY = 'reviseStudio.jobs.v1'

/** Strip any keys with `undefined` values so Orca's strict JSON IPC validator always accepts payloads. */
function toCleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function expandHome(p: string): string {
  if (!p) return ''
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024
  })
  return stdout
}

function ensureReviewFileExcludedFromGit(worktreePath: string): void {
  try {
    const gitFile = path.join(worktreePath, '.git')
    if (!fs.existsSync(gitFile)) return
    let gitCommonDir = gitFile
    if (fs.statSync(gitFile).isFile()) {
      const text = fs.readFileSync(gitFile, 'utf8')
      const m = /gitdir:\s*(.+)/.exec(text)
      if (!m) return
      const wtGitDir = path.resolve(worktreePath, m[1].trim())
      const commonFile = path.join(wtGitDir, 'commondir')
      if (fs.existsSync(commonFile)) {
        gitCommonDir = path.resolve(wtGitDir, fs.readFileSync(commonFile, 'utf8').trim())
      } else {
        gitCommonDir = wtGitDir
      }
    }
    const excludePath = path.join(gitCommonDir, 'info', 'exclude')
    fs.mkdirSync(path.dirname(excludePath), { recursive: true })
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
    if (!existing.includes('*.revise-review.json')) {
      const sep = existing.endsWith('\n') || existing === '' ? '' : '\n'
      fs.writeFileSync(excludePath, `${existing}${sep}*.revise-review.json\n`, 'utf8')
    }
  } catch {
    // Non-fatal
  }
}

function detectPaperInfo(worktreePath: string, repoRoot?: string): {
  paperSlug: string
  revisionsDir: string
  roundHint: string
} {
  const base = path.basename(worktreePath)
  const parent = path.dirname(worktreePath)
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
  const revParent = repoRoot ? path.dirname(repoRoot) : parent
  const revisionsDir = path.join(revParent, `${paperSlug}-revisions`)
  return { paperSlug, revisionsDir, roundHint }
}

function findLatestRoundArtifacts(revisionsDir: string, roundHint: string): {
  round: string
  iterationTag: string
  changelogPath: string | null
  cleanPdfPath: string | null
  diffPdfPath: string | null
  originalPdfPath: string | null
  mainTex: string
} {
  let mainTex = 'source/main.tex'
  const profilePath = path.join(revisionsDir, 'profile.yaml')
  if (fs.existsSync(profilePath)) {
    const prof = fs.readFileSync(profilePath, 'utf8')
    const m = /^\s*main_tex\s*:\s*["']?([^"'\n#]+)["']?/m.exec(prof)
    if (m) mainTex = m[1].trim()
  }

  let round = roundHint
  const outputsDir = path.join(revisionsDir, round, 'outputs')
  const searchDirs: string[] = []
  if (fs.existsSync(outputsDir)) {
    searchDirs.push(outputsDir)
  } else if (fs.existsSync(revisionsDir)) {
    const rDirs = fs
      .readdirSync(revisionsDir)
      .filter((d) => /^R\d+$/i.test(d))
      .sort()
      .reverse()
    if (rDirs.length > 0) {
      round = rDirs[0]
      const d = path.join(revisionsDir, round, 'outputs')
      if (fs.existsSync(d)) searchDirs.push(d)
    }
  }

  let changelogPath: string | null = null
  let cleanPdfPath: string | null = null
  let diffPdfPath: string | null = null
  let originalPdfPath: string | null = null
  let iterationTag = `${round}.1`

  if (searchDirs.length > 0) {
    const dir = searchDirs[0]
    const files = fs.readdirSync(dir).sort().reverse()
    const ch = files.find((f) => f.endsWith('_changelog.md'))
    const cl = files.find((f) => f.endsWith('_clean.pdf'))
    const df = files.find((f) => f.endsWith('_diff.pdf'))
    const og = files.find((f) => f.endsWith('_original.pdf'))
    if (ch) {
      changelogPath = path.join(dir, ch)
      const tm = /^(R\d+\.\d+)_changelog\.md$/i.exec(ch)
      if (tm) iterationTag = tm[1]
    }
    if (cl) cleanPdfPath = path.join(dir, cl)
    if (df) diffPdfPath = path.join(dir, df)
    if (og) originalPdfPath = path.join(dir, og)
  }

  return { round, iterationTag, changelogPath, cleanPdfPath, diffPdfPath, originalPdfPath, mainTex }
}

function sanitizeBranchFileTag(branch: string): string {
  return (
    branch
      .replace(/^revise\//i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'branch'
  )
}

function getReviewFilePath(
  worktreePath: string,
  iterationTag: string,
  opts?: { branch?: string; isReadOnly?: boolean; isReviseRound?: boolean }
): string {
  if (opts?.isReadOnly && opts.branch) {
    return path.join(worktreePath, `.branch-${sanitizeBranchFileTag(opts.branch)}.revise-review.json`)
  }
  if (opts?.branch && opts.isReviseRound === false) {
    return path.join(worktreePath, `${sanitizeBranchFileTag(opts.branch)}.revise-review.json`)
  }
  return path.join(worktreePath, `${iterationTag}.revise-review.json`)
}

function readExistingReviewFile(
  worktreePath: string,
  preferredPath?: string | null
): { path: string; doc: ReviewDocument } | null {
  if (preferredPath && fs.existsSync(preferredPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(preferredPath, 'utf8')) as ReviewDocument
      if (doc && doc.schemaVersion === 1) return { path: preferredPath, doc }
    } catch {
      // fall through
    }
  }
  if (!fs.existsSync(worktreePath)) return null
  const candidates = fs
    .readdirSync(worktreePath)
    .filter((f) => f.endsWith('.revise-review.json') && !f.startsWith('.branch-'))
    .sort()
    .reverse()
  const match = candidates[0]
  if (!match) return null
  const full = path.join(worktreePath, match)
  try {
    const doc = JSON.parse(fs.readFileSync(full, 'utf8')) as ReviewDocument
    if (doc && doc.schemaVersion === 1) return { path: full, doc }
  } catch {
    return null
  }
  return null
}

type BuildReviewOptions = {
  preserveExisting?: boolean
  targetBranch?: string
  baseMode?: BaseRefMode
  customBaseRef?: string
  reviewFilePathOverride?: string | null
  workspaceMap?: Map<string, string>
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

  const gitCwd = targetWorktreePath ?? repoRoot
  const { paperSlug, revisionsDir, roundHint } = detectPaperInfo(gitCwd, repoRoot)

  // Match round hint from branch name (e.g. revise/R2 -> R2) when available
  const branchRoundMatch = /^revise\/(R\d+)$/i.exec(targetBranch)
  const isReviseRound = Boolean(branchRoundMatch || /-wt-R\d+$/i.test(path.basename(gitCwd)))
  const effectiveRoundHint = branchRoundMatch ? branchRoundMatch[1].toUpperCase() : roundHint
  const artifacts = isReviseRound
    ? findLatestRoundArtifacts(revisionsDir, effectiveRoundHint)
    : {
        round: sanitizeBranchFileTag(targetBranch),
        iterationTag: sanitizeBranchFileTag(targetBranch),
        changelogPath: null,
        cleanPdfPath: null,
        diffPdfPath: null,
        originalPdfPath: null,
        mainTex: detectMainTexInDir(gitCwd, fs.existsSync(revisionsDir) ? revisionsDir : null)
      }

  const changelogMd =
    artifacts.changelogPath && fs.existsSync(artifacts.changelogPath)
      ? fs.readFileSync(artifacts.changelogPath, 'utf8')
      : ''
  const parsed = parseChangelogMarkdown(changelogMd)

  const mainTex =
    parsed.defaultTexFile ??
    (fs.existsSync(path.join(gitCwd, artifacts.mainTex))
      ? artifacts.mainTex
      : detectMainTexInDir(gitCwd, fs.existsSync(revisionsDir) ? revisionsDir : null))

  const iterationTag = isReviseRound ? parsed.iterationTag || artifacts.iterationTag : sanitizeBranchFileTag(targetBranch)
  const round = isReviseRound ? parsed.round || artifacts.round : sanitizeBranchFileTag(targetBranch)

  const defaultReviewPath = getReviewFilePath(gitCwd, iterationTag, {
    branch: targetBranch,
    isReadOnly,
    isReviseRound
  })
  const reviewFilePath = opts.reviewFilePathOverride || defaultReviewPath

  const existing = preserveExisting ? readExistingReviewFile(gitCwd, reviewFilePath) : null
  const sameComparisonTarget = Boolean(
    existing &&
      existing.doc.branch === targetBranch &&
      Boolean(existing.doc.isReadOnly) === isReadOnly
  )

  const desiredBaseMode: BaseRefMode =
    opts.baseMode ?? (sameComparisonTarget ? existing?.doc.baseMode : undefined) ?? 'merge-base'
  const desiredCustomBase =
    opts.customBaseRef !== undefined
      ? opts.customBaseRef
      : sameComparisonTarget
        ? existing?.doc.customBaseRef
        : undefined

  let headCommit = ''
  try {
    headCommit = (await runGit(gitCwd, ['rev-parse', '--short', isReadOnly ? targetBranch : 'HEAD'])).trim()
  } catch {
    headCommit = ''
  }

  const resolvedBase = await resolveBaseCommit({
    cwd: gitCwd,
    defaultBranch,
    targetRef: isReadOnly ? targetBranch : 'HEAD',
    baseMode: desiredBaseMode,
    customBaseRef: desiredCustomBase,
    changelogBaseCommit: parsed.baseCommit
  })
  const baseCommit = resolvedBase.baseCommit

  const prevHunkMap = new Map<string, ReviewHunk>()
  const prevImageMap = new Map<string, ReviewImageChange>()
  if (existing && sameComparisonTarget) {
    for (const h of existing.doc.hunks) {
      prevHunkMap.set(`${h.file}::${h.newText}`, h)
      prevHunkMap.set(h.hunkId, h)
    }
    for (const img of existing.doc.imageChanges ?? []) {
      prevImageMap.set(img.file, img)
      prevImageMap.set(img.imageId, img)
    }
  }

  const collected = await collectAllChanges({
    cwd: gitCwd,
    baseCommit,
    targetRef: isReadOnly ? targetBranch : 'HEAD',
    isReadOnly,
    mainTex,
    previousImages: prevImageMap
  })

  const { hunks, unmatchedDecisions } = attachMetadataToHunks(
    collected.rawHunks,
    parsed,
    sameComparisonTarget ? prevHunkMap : undefined
  )

  const worktreeFingerprint = await computeWorktreeFingerprint({
    cwd: gitCwd,
    baseCommit,
    targetRef: isReadOnly ? targetBranch : 'HEAD',
    isReadOnly,
    mainTex
  })

  // Manual PDF ownership: keep existing PDF paths only if they match this branch or came from round outputs,
  // and always preserve pdfBuiltForBranch/Base/Fingerprint so UI can show exact ownership & staleness.
  const sameBaseAsPrev = Boolean(existing && existing.doc.baseCommit === baseCommit)
  const cleanPdfPath = sameComparisonTarget
    ? (existing?.doc.cleanPdfPath ?? artifacts.cleanPdfPath)
    : artifacts.cleanPdfPath
  const diffPdfPath = sameComparisonTarget
    ? (existing?.doc.diffPdfPath ?? artifacts.diffPdfPath)
    : artifacts.diffPdfPath
  const originalPdfPath = sameBaseAsPrev
    ? (existing?.doc.originalPdfPath ?? artifacts.originalPdfPath)
    : null

  const pdfBuiltForBranch = sameComparisonTarget
    ? (existing?.doc.pdfBuiltForBranch ?? (cleanPdfPath || diffPdfPath ? targetBranch : null))
    : cleanPdfPath || diffPdfPath
      ? targetBranch
      : null
  const pdfBuiltForBase = sameComparisonTarget
    ? (existing?.doc.pdfBuiltForBase ?? (diffPdfPath ? (parsed.baseCommit || baseCommit) : null))
    : diffPdfPath
      ? (parsed.baseCommit || baseCommit)
      : null
  const pdfBuiltFingerprint = sameComparisonTarget ? (existing?.doc.pdfBuiltFingerprint ?? null) : null

  const doc: ReviewDocument = {
    schemaVersion: 1,
    worktreePath: gitCwd,
    repoRoot,
    defaultBranch,
    targetRef: targetBranch,
    isReadOnly,
    baseMode: resolvedBase.baseMode,
    baseLabel: resolvedBase.baseLabel,
    ...(desiredCustomBase ? { customBaseRef: desiredCustomBase } : {}),
    availableBranches: repoInfo.branches,
    revisionsDir,
    paperSlug,
    round,
    iterationTag,
    branch: targetBranch || `revise/${round}`,
    baseCommit,
    headCommit,
    mainTex,
    cleanPdfPath,
    diffPdfPath,
    originalPdfPath,
    pdfBuiltForBranch,
    pdfBuiltForBase,
    pdfBuiltFingerprint,
    worktreeFingerprint,
    changelogPath: artifacts.changelogPath,
    generatedAt: Date.now(),
    hunks,
    imageChanges: collected.imageChanges,
    otherFiles: collected.otherFiles,
    unmatchedDecisions,
    verifyWithAdvisor: parsed.verifyWithAdvisor,
    lastCompileSummary: sameComparisonTarget ? existing?.doc.lastCompileSummary : undefined,
    recentSnapshots: sameComparisonTarget ? existing?.doc.recentSnapshots : undefined,
    remoteBinding: existing?.doc.remoteBinding
  }

  ensureReviewFileExcludedFromGit(gitCwd)
  fs.writeFileSync(reviewFilePath, JSON.stringify(doc, null, 2), 'utf8')
  return { reviewFilePath, document: doc }
}

function resolveBuildDiffScript(): string | null {
  const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lib/build_diff.sh')
  const candidates = [
    path.join(os.homedir(), '.agents/skills/revise-anchor/scripts/build_diff.sh'),
    path.join(os.homedir(), '.orca/bots/bot/skills/revise-anchor/scripts/build_diff.sh'),
    bundled
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

let activeScheduler: ParallelRefinementScheduler | null = null
let activePdfBridge: PdfBridge | null = null
const activeRemoteTimers = new Set<ReturnType<typeof setInterval>>()
const activeFsWatchers = new Set<fs.FSWatcher>()
const activeDebounceTimers = new Set<ReturnType<typeof setTimeout>>()

export default function activate(orca: OrcaWorkerApi): void {
  const pdfBridge = new PdfBridge()
  activePdfBridge = pdfBridge
  const relay = new PairedServerRelay()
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
              orca.panels.post(
                'studio.sessionUpdated',
                toCleanJson({ worktreePath, document: refreshed.document })
              )
            }
          }

          const hasActive = rJobs.some((j) => j.status === 'queued' || j.status === 'running')
          if (!hasActive && ticks >= 2) {
            stopTimer(activeJobPollers, key)
          }
        } catch {
          // Transient Tailscale glitch; retry next tick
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
    const hunk = existing.doc.hunks.find((h) => h.hunkId === job.hunkId)
    if (!hunk) return existing.doc
    hunk.latestJobId = job.jobId
    if (job.botChatId) {
      hunk.botChatId = job.botChatId
      hunk.botChatBotId = job.botChatBotId
    }
    if (job.proposal) {
      hunk.latestProposal = job.proposal
    }
    fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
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
        orca.panels.post(
          'studio.sessionUpdated',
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
            const delta = await summarizeSnapshotDelta(job.worktreePath, job.snapshotRef!, cur?.doc.mainTex)
            job.deltaSummary = delta.summary
            const refreshed = await buildReviewDocument(job.worktreePath, {
              preserveExisting: true,
              baseMode: cur?.doc.baseMode,
              customBaseRef: cur?.doc.customBaseRef,
              reviewFilePathOverride: cur?.path
            })
            const snaps = refreshed.document.recentSnapshots ?? []
            const targetSnap = snaps.find((s) => s.snapshotId === job.snapshotId || s.ref === job.snapshotRef)
            if (targetSnap) {
              targetSnap.deltaSummary = delta.summary
              fs.writeFileSync(refreshed.reviewFilePath, JSON.stringify(refreshed.document, null, 2), 'utf8')
            }
            void persistJobs(scheduler.listJobs())
            orca.panels.post(
              'studio.jobsUpdated',
              toCleanJson({ worktreePath: job.worktreePath, jobs: scheduler.listJobs(job.worktreePath) })
            )
            orca.panels.post(
              'studio.sessionUpdated',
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
      return path.join(
        existing.doc.revisionsDir,
        existing.doc.round,
        'proposals',
        `proposal_${job.hunkId}_${job.jobId}.json`
      )
    }
  )
  activeScheduler = scheduler

  // Hydrate persisted jobs on startup and recover/resume any interrupted Orca Bot jobs
  const jobsHydrated = orca.storage
    .get(JOBS_STORAGE_KEY)
    .then((raw) => {
      if (Array.isArray(raw)) scheduler.seedJobs(raw as unknown as RefinementJob[])
    })
    .catch(() => {})

  const readConfig = async (): Promise<
    RunnerConfig & { manuscriptsRoot: string; syncPullScript: string; cstcloudConfigPath: string }
  > => {
    const botNameOrId = String((await orca.settings.get('botNameOrId')) || '').trim()
    const rawRunner = String((await orca.settings.get('runnerMode')) || 'orca-bot')
    const runnerMode: RunnerMode =
      rawRunner === 'claude' || rawRunner === 'codex' ? rawRunner : 'orca-bot'
    const rawMax = Number((await orca.settings.get('maxConcurrency')) ?? 3)
    const maxConcurrency = Number.isFinite(rawMax) ? Math.max(1, Math.min(6, rawMax)) : 3
    const manuscriptsRoot = expandHome(String((await orca.settings.get('manuscriptsRoot')) || ''))
    const syncPullScript = expandHome(String((await orca.settings.get('syncPullScript')) || ''))
    const cstcloudConfigPath = expandHome(String((await orca.settings.get('cstcloudConfigPath')) || ''))
    return { botNameOrId, runnerMode, maxConcurrency, manuscriptsRoot, syncPullScript, cstcloudConfigPath }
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
          reviewFilePathOverride: cur.path
        })
        activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
        entry.lastFingerprint = document.worktreeFingerprint ?? fp
        const cleanDoc = toCleanJson(document)
        orca.panels.post('studio.sessionUpdated', {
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
  }> => {
    const cfg = await readConfig()
    const workspaceMap = new Map<string, string>()
    const candidateDirs = new Set<string>()

    // 1. From Orca workspaces (any git repo/worktree that looks like a LaTeX paper)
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
      // Fall back to filesystem scan
    }

    // 2. Scan manuscripts mirror root(s) for ALL LaTeX git repos & worktrees (not restricted to *-wt-R*)
    const scanRoots = [
      cfg.manuscriptsRoot,
      path.join(os.homedir(), 'ResearchOS/03_Code_Mirrors/manuscripts')
    ].filter((r) => Boolean(r) && fs.existsSync(r))

    for (const root of scanRoots) {
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (entry.name.startsWith('.') || entry.name.endsWith('-revisions')) continue
          const full = path.resolve(root, entry.name)
          if (fs.existsSync(path.join(full, '.git')) && isLikelyLatexDir(full)) {
            candidateDirs.add(full)
          }
        }
      } catch {
        // ignore unreadable root
      }
    }

    // 3. Group all discovered directories by their canonical repoRoot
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

      const { paperSlug, revisionsDir } = detectPaperInfo(info.repoRoot, info.repoRoot)
      const revDirExists = fs.existsSync(revisionsDir) ? revisionsDir : null
      const mainTex = detectMainTexInDir(info.repoRoot, revDirExists)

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

          const includeInWorktreeList =
            !b.isDefault || b.isDirty || Boolean(existing) || info.branches.length === 1
          if (includeInWorktreeList && !seenWorktreePaths.has(b.worktreePath)) {
            seenWorktreePaths.add(b.worktreePath)
            const wtInfo = detectPaperInfo(b.worktreePath, info.repoRoot)
            const branchRoundMatch = /^revise\/(R\d+)$/i.exec(b.name)
            const isRev = Boolean(branchRoundMatch || /-wt-R\d+$/i.test(path.basename(b.worktreePath)))
            const artifacts = isRev
              ? findLatestRoundArtifacts(revisionsDir, branchRoundMatch ? branchRoundMatch[1].toUpperCase() : wtInfo.roundHint)
              : {
                  round: sanitizeBranchFileTag(b.name),
                  iterationTag: sanitizeBranchFileTag(b.name),
                  cleanPdfPath: null,
                  diffPdfPath: null
                }
            summaries.push({
              worktreePath: b.worktreePath,
              workspaceId: b.workspaceId,
              paperSlug,
              repoRoot: info.repoRoot,
              defaultBranch: info.defaultBranch,
              isMainWorktree: b.isMainWorktree,
              round: existing?.doc.round ?? artifacts.round,
              iterationTag: existing?.doc.iterationTag ?? artifacts.iterationTag,
              branch: existing?.doc.branch ?? b.name,
              revisionsDir: revDirExists,
              reviewFilePath: existing?.path ?? null,
              totalHunks: b.totalHunks,
              acceptedHunks: b.acceptedHunks,
              revertedHunks: b.revertedHunks,
              needsDecisionCount: hunks.filter((h) => h.needsDecision && h.status === 'pending').length,
              runningJobs: b.runningJobs,
              readyProposals: b.readyProposals,
              imageCount: images.length,
              otherFileCount: existing?.doc.otherFiles?.length ?? 0,
              cleanPdfPath: existing?.doc.cleanPdfPath ?? artifacts.cleanPdfPath,
              diffPdfPath: existing?.doc.diffPdfPath ?? artifacts.diffPdfPath
            })
          }
        }
      }

      reposByRoot.set(info.repoRoot, {
        repoRoot: info.repoRoot,
        paperSlug,
        defaultBranch: info.defaultBranch,
        revisionsDir: revDirExists,
        mainTex,
        branches: info.branches
      })
    }

    const repos = [...reposByRoot.values()].sort((a, b) => a.paperSlug.localeCompare(b.paperSlug))
    summaries.sort((a, b) => {
      if (a.isMainWorktree !== b.isMainWorktree) return a.isMainWorktree ? 1 : -1
      return a.paperSlug.localeCompare(b.paperSlug) || a.branch.localeCompare(b.branch)
    })
    return { repos, worktrees: summaries }
  }

  const discoverWorktrees = async (): Promise<WorktreeSummary[]> => {
    const { worktrees } = await discoverReposAndWorktrees()
    return worktrees
  }

  const openInWideEditor = async (worktreePath: string, reviewFilePath: string): Promise<boolean> => {
    const absWt = path.resolve(worktreePath)
    const rel = path.relative(absWt, reviewFilePath)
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
      // Fallback to orca CLI open --editor
    }
    if (!fs.existsSync(reviewFilePath)) {
      return false
    }
    try {
      const orcaBin = resolveOrcaBin()
      await execFileAsync(
        orcaBin,
        ['plugin', 'open', 'local.latex-revise-studio', '--editor', reviewFilePath],
        { timeout: 15_000 }
      )
      return true
    } catch (err) {
      orca.log(`openInWideEditor fallback failed: ${err instanceof Error ? err.message : String(err)}`)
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
      const bots = await listAvailableOrcaBots(resolveOrcaBin(), 10_000)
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
        ...(selfBot?.id ? { selfBotId: selfBot.id } : {})
      })
    } catch (err) {
      return {
        ok: false,
        bots: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  orca.panels.handle('studio.discover', async () => {
    const cfg = await readConfig()
    const { repos, worktrees } = await discoverReposAndWorktrees()
    const allJobs = [...scheduler.listJobs()]
    const seenWt = new Set(worktrees.map((w) => w.worktreePath))
    const seenRepo = new Set(repos.map((r) => r.repoRoot))

    // Also include repos, worktrees & jobs hosted on paired Orca servers (e.g. Tailscale Mac mini)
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
        // Paired server offline or plugin not loaded in dev mode there
      }
    }

    let botServerOn: string | undefined
    if (cfg.runnerMode === 'orca-bot') {
      try {
        const resolved = await resolveOrcaBotTarget(resolveOrcaBin(), cfg.botNameOrId, 4_000)
        botServerOn = resolved.serverOn
      } catch {
        // Non-fatal: remote server may be offline right now
      }
    }
    return toCleanJson({
      worktrees,
      repos,
      jobs: allJobs,
      settings: {
        botNameOrId: cfg.botNameOrId,
        botServerOn,
        runnerMode: cfg.runnerMode,
        maxConcurrency: cfg.maxConcurrency
      }
    })
  })

  orca.panels.handle('studio.openReview', async ({ worktreePath, regenerate, targetBranch, baseMode, customBaseRef }) => {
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
          ...(customBaseRef ? { customBaseRef } : {})
        },
        30_000
      )
      const doc = refreshed.document
      const reviewFilePath = getReviewFilePath(doc.worktreePath, doc.iterationTag, {
        branch: doc.branch,
        isReadOnly: doc.isReadOnly
      })
      relay.rememberWorktree(doc.worktreePath, remoteEnv, [
        doc.cleanPdfPath,
        doc.diffPdfPath,
        doc.originalPdfPath,
        reviewFilePath
      ])
      const opened = await openInWideEditor(doc.worktreePath, reviewFilePath)
      const cleanDoc = toCleanJson(doc)
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ opened, reviewFilePath, document: cleanDoc })
    }

    await jobsHydrated
    scheduler.reconcileDiskProposals(worktreePath)
    const { reviewFilePath, document } = await buildReviewDocument(worktreePath, {
      preserveExisting: !regenerate,
      targetBranch,
      baseMode,
      customBaseRef
    })
    activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
    const cleanDoc = toCleanJson(document)
    const opened = await openInWideEditor(document.worktreePath, reviewFilePath)
    orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
    return toCleanJson({ opened, reviewFilePath, document: cleanDoc })
  })

  orca.panels.handle(
    'studio.switchComparison',
    async ({ worktreePath, reviewFilePath, targetBranch, targetWorktreePath, baseMode, customBaseRef }) => {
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
          { worktreePath, reviewFilePath, targetBranch, targetWorktreePath, baseMode, customBaseRef },
          30_000
        )
        if (res.document) {
          relay.rememberWorktree(res.document.worktreePath, remoteEnv, [
            res.document.cleanPdfPath,
            res.document.diffPdfPath,
            res.document.originalPdfPath
          ])
          orca.panels.post(
            'studio.sessionUpdated',
            toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
          )
        }
        return toCleanJson(res)
      }

      try {
        const sourcePath = targetWorktreePath || worktreePath
        const { reviewFilePath: nextPath, document } = await buildReviewDocument(sourcePath, {
          preserveExisting: true,
          targetBranch,
          baseMode,
          customBaseRef,
          reviewFilePathOverride:
            !targetWorktreePath || path.resolve(targetWorktreePath) === path.resolve(worktreePath)
              ? reviewFilePath
              : undefined
        })
        activeReviewFiles.set(path.resolve(document.worktreePath), nextPath)
        const cleanDoc = toCleanJson(document)
        orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
                orca.panels.post(
                  'studio.sessionUpdated',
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

  orca.panels.handle('studio.refreshSession', async ({ worktreePath, preserveDecisions = true, targetBranch, baseMode, customBaseRef }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<{ document: ReviewDocument; jobs: RefinementJob[] }>(
        remoteEnv,
        'studio.refreshSession',
        { worktreePath, preserveDecisions, targetBranch, baseMode, customBaseRef },
        30_000
      )
      relay.rememberWorktree(worktreePath, remoteEnv, [
        res.document.cleanPdfPath,
        res.document.diffPdfPath,
        res.document.originalPdfPath
      ])
      for (const j of res.jobs ?? []) remoteJobToEnv.set(j.jobId, remoteEnv)
      const cleanDoc = toCleanJson(res.document)
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ document: cleanDoc, jobs: res.jobs ?? [] })
    }

    await jobsHydrated
    scheduler.reconcileDiskProposals(worktreePath)
    const prev = readSessionFile(worktreePath)
    const { reviewFilePath, document } = await buildReviewDocument(worktreePath, {
      preserveExisting: preserveDecisions,
      targetBranch: targetBranch ?? (prev?.doc.isReadOnly ? prev.doc.branch : undefined),
      baseMode: baseMode ?? prev?.doc.baseMode,
      customBaseRef: customBaseRef ?? prev?.doc.customBaseRef,
      reviewFilePathOverride: prev?.path
    })
    activeReviewFiles.set(path.resolve(document.worktreePath), reviewFilePath)
    const cleanDoc = toCleanJson(document)
    orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      existing.doc.worktreeFingerprint = await computeWorktreeFingerprint({
        cwd: existing.doc.worktreePath,
        baseCommit: existing.doc.baseCommit,
        targetRef: 'HEAD',
        isReadOnly: false,
        mainTex: existing.doc.mainTex
      })
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
        worktreePath: cleanDoc.worktreePath,
        document: cleanDoc
      })
      return toCleanJson({ ok: true, document: cleanDoc })
    })
  })

  orca.panels.handle(
    'studio.dispatchRefine',
    async ({ worktreePath, hunkId, comment, structuralMode, runnerOverride }) => {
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
            ...(runnerOverride ? { runnerOverride } : {})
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
      if (!existing) return { ok: false, error: '未找到审阅会话文件' }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: '当前分支为只读预览，请先点顶栏「创建 Worktree」后再派发精修' }
      }
      const hunk = existing.doc.hunks.find((h) => h.hunkId === hunkId)
      if (!hunk) return { ok: false, error: `未找到改动块 ${hunkId}` }
      const trimmed = comment.trim()
      if (!trimmed) return { ok: false, error: '请输入你的二次优化意见' }

      const cfg = await readConfig()
      const effCfg: RunnerConfig = {
        botNameOrId: cfg.botNameOrId,
        runnerMode: runnerOverride ?? cfg.runnerMode,
        maxConcurrency: cfg.maxConcurrency
      }
      if (hunk.draftComment) {
        hunk.draftComment = ''
        fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      }

      const job = scheduler.enqueue(existing.doc, hunk, trimmed, effCfg, Boolean(structuralMode))
      return toCleanJson({ ok: true, job })
    }
  )

  orca.panels.handle(
    'studio.dispatchGlobal',
    async ({ worktreePath, instruction, selectedHunkIds, selectedImageIds, runnerOverride }) => {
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
            ...(runnerOverride ? { runnerOverride } : {})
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
      if (!existing) return { ok: false, error: '未找到审阅会话文件，请先刷新工作树' }
      if (existing.doc.isReadOnly) {
        return { ok: false, error: '当前分支为只读预览，请先点顶栏「创建 Worktree」后再派发指令' }
      }
      const trimmed = instruction.trim()
      if (!trimmed) return { ok: false, error: '请输入要派发给 Bot 的修改指令' }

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

      // Capture hidden Git snapshot BEFORE the Bot touches any files on disk
      let snapshot: WorktreeSnapshot
      try {
        snapshot = await createWorktreeSnapshot(
          existing.doc.worktreePath,
          `${kind}: ${trimmed.slice(0, 80)}`
        )
      } catch (err) {
        return {
          ok: false,
          error: `创建派发前安全快照失败：${err instanceof Error ? err.message : String(err)}`
        }
      }

      const cfg = await readConfig()
      const effCfg: RunnerConfig = {
        botNameOrId: cfg.botNameOrId,
        runnerMode: runnerOverride ?? cfg.runnerMode,
        maxConcurrency: cfg.maxConcurrency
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const rebuilt = await buildReviewDocument(existing.doc.worktreePath, {
        preserveExisting: true,
        targetBranch: existing.doc.branch,
        baseMode: existing.doc.baseMode,
        customBaseRef: existing.doc.customBaseRef,
        reviewFilePathOverride: existing.path
      })
      const cleanDoc = toCleanJson(rebuilt.document)
      orca.panels.post('studio.sessionUpdated', {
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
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
        summary: '未找到 build_diff.sh 脚本',
        error: '未找到 revise-anchor/scripts/build_diff.sh'
      }
    }
    if (doc.isReadOnly) {
      return {
        ok: false,
        cleanPdfPath: doc.cleanPdfPath,
        diffPdfPath: doc.diffPdfPath,
        summary: '只读分支无法直接编译，请先创建 Worktree',
        error: '当前为只读分支预览，请先点击顶栏「创建 Worktree」后再编译 PDF'
      }
    }
    const useRevisionsOut = Boolean(doc.revisionsDir && fs.existsSync(doc.revisionsDir) && /^R\d+$/i.test(doc.round))
    const branchHash = crypto.createHash('sha1').update(`${doc.worktreePath}|${doc.branch}`).digest('hex').slice(0, 10)
    const outDir = useRevisionsOut
      ? path.join(doc.revisionsDir, doc.round, 'outputs')
      : path.join(os.tmpdir(), 'latex-revise-studio', 'builds', `${doc.paperSlug}-${branchHash}`)
    fs.mkdirSync(outDir, { recursive: true })

    try {
      const { stdout, stderr } = await execFileAsync(
        'bash',
        [
          script,
          '--repo',
          doc.worktreePath,
          '--base',
          doc.baseCommit,
          '--main',
          doc.mainTex,
          '--out',
          outDir,
          '--tag',
          doc.iterationTag
        ],
        { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 }
      )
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
      doc.pdfBuiltForBase = doc.baseCommit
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
      fs.writeFileSync(reviewFilePath, JSON.stringify(doc, null, 2), 'utf8')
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      return Boolean(p && !p.appliedAt && !p.discarded && !p.structuralMode && p.proposedText)
    })

    // Group patches by file for safe bottom-to-top atomic application
    const byFile = new Map<string, { hunk: ReviewHunk; patch: HunkPatch }[]>()
    for (const h of targets) {
      const list = byFile.get(h.file) ?? []
      list.push({
        hunk: h,
        patch: {
          hunkId: h.hunkId,
          expectedText: h.status === 'reverted' ? h.oldText : h.newText,
          replacementText: h.latestProposal!.proposedText,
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
      const skipped: { hunkId: string; reason: string }[] = []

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
            item.hunk.latestProposal.appliedAt = Date.now()
            item.hunk.status = 'pending'
            item.hunk.reopenedAfterEdit = undefined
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      if (recompile && appliedCount > 0) {
        await recompileWorktreePdf(existing.doc, existing.path)
      }
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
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
      const res = await loadReviewComments(existing.doc)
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
    if (!force && originalPdfIsFresh(doc)) {
      const target = originalPdfTarget(doc)
      if (doc.originalPdfPath !== target) {
        doc.originalPdfPath = target
        fs.writeFileSync(existing.path, JSON.stringify(doc, null, 2), 'utf8')
      }
      return { ok: true, started: false, originalPdfPath: target }
    }
    if (!originalBuilds.has(worktreePath)) {
      const job = (async () => {
        let res: { ok: boolean; pdfPath: string | null; summary: string }
        try {
          res = await buildOriginalPdf(doc)
        } catch (err) {
          res = { ok: false, pdfPath: null, summary: err instanceof Error ? err.message : String(err) }
        }
        const latest = readSessionFile(worktreePath)
        if (latest && res.pdfPath) {
          latest.doc.originalPdfPath = res.pdfPath
          fs.writeFileSync(latest.path, JSON.stringify(latest.doc, null, 2), 'utf8')
        }
        locateCache.delete(worktreePath)
        orca.panels.post(
          'studio.originalPdfUpdated',
          toCleanJson({ worktreePath, ok: res.ok, originalPdfPath: res.pdfPath, summary: res.summary })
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
    const pdfPath = originalPdfTarget(doc)
    if (!fs.existsSync(pdfPath)) return { ok: false, pdfPath: null, marks: [], error: '原稿 PDF 还没有生成' }
    try {
      const { sourcePath, comments } = await loadReviewComments(doc)
      const key = [
        fs.statSync(pdfPath).mtimeMs,
        sourcePath ? fs.statSync(sourcePath).mtimeMs : 0,
        doc.baseCommit
      ].join('|')
      const cached = locateCache.get(worktreePath)
      if (cached && cached.key === key) return toCleanJson({ ok: true, pdfPath, marks: cached.marks })
      const marks = await locateCommentsInOriginal(doc, comments, resolvePythonBin(), HELPER_SCRIPT)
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
      const cleanDoc = toCleanJson(existing.doc)
      orca.panels.post('studio.sessionUpdated', {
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
        orca.panels.post(
          'studio.sessionUpdated',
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
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
      return toCleanJson({ ...res, document: cleanDoc })
    })
  })

  orca.panels.handle('studio.getSyncConfig', async ({ worktreePath }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      return toCleanJson(await relay.request(remoteEnv, 'studio.getSyncConfig', { worktreePath }, 20_000))
    }
    try {
      const cfg = await readConfig()
      const existing = readSessionFile(worktreePath)
      const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
      const paperSlug = existing?.doc.paperSlug || detectPaperInfo(repoRoot, repoRoot).paperSlug
      const platforms = await loadPlatformConfigs(orca, cfg.cstcloudConfigPath)
      const { binding } = await resolveProjectBinding(orca, repoRoot, paperSlug, cfg.cstcloudConfigPath)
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
      const cfg = await readConfig()
      const existing = readSessionFile(worktreePath)
      const repoRoot = existing?.doc.repoRoot || path.resolve(worktreePath)
      const paperSlug = existing?.doc.paperSlug || detectPaperInfo(repoRoot, repoRoot).paperSlug

      if (platformUpdate) {
        await savePlatformConfig(orca, platformUpdate, cfg.cstcloudConfigPath)
      }
      if (projectUrl !== undefined) {
        await saveProjectBindingUrl(orca, repoRoot, projectUrl)
      }

      const platforms = await loadPlatformConfigs(orca, cfg.cstcloudConfigPath)
      const { binding } = await resolveProjectBinding(orca, repoRoot, paperSlug, cfg.cstcloudConfigPath)
      let cleanDoc: ReviewDocument | undefined
      if (existing) {
        existing.doc.remoteBinding = binding
        fs.writeFileSync(existing.path, JSON.stringify(existing.doc, null, 2), 'utf8')
        cleanDoc = toCleanJson(existing.doc)
        orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
    const cfg = await readConfig()
    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return {
        ok: false,
        blocked: true,
        blockReason: '未找到审阅会话文件',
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
        doc: existing.doc,
        syncPullScript: cfg.syncPullScript,
        cstcloudConfigPath: cfg.cstcloudConfigPath
      })
    )
  })

  orca.panels.handle('studio.remoteSyncPush', async ({ worktreePath, selectedFiles, allowDelete, mergeToMainAfter }) => {
    const remoteEnv = await relay.resolveRemoteEnvForPath(worktreePath)
    if (remoteEnv) {
      const res = await relay.request<
        { ok: boolean; pushedCount: number; deletedCount: number; failedFiles: { file: string; error: string }[]; summary: string; document?: ReviewDocument; error?: string }
      >(remoteEnv, 'studio.remoteSyncPush', { worktreePath, selectedFiles, allowDelete, mergeToMainAfter }, 120_000)
      if (res.document) {
        orca.panels.post(
          'studio.sessionUpdated',
          toCleanJson({ worktreePath: res.document.worktreePath, document: res.document })
        )
      }
      return toCleanJson(res)
    }

    const cfg = await readConfig()
    const existing = readSessionFile(worktreePath)
    if (!existing) {
      return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: '未找到审阅会话文件', error: '未找到审阅会话文件' }
    }
    if (existing.doc.isReadOnly) {
      return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: '只读分支不可直接推送', error: '请先创建 Worktree' }
    }

    return await withWriteLock(existing.doc.worktreePath, async () => {
      const pushRes = await executeRemoteSyncPush({
        orca,
        doc: existing.doc,
        selectedFiles,
        allowDelete,
        cstcloudConfigPath: cfg.cstcloudConfigPath
      })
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
      orca.panels.post('studio.sessionUpdated', { worktreePath: cleanDoc.worktreePath, document: cleanDoc })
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
      return { opened: false, error: 'PDF 文件不存在' }
    }
    try {
      await execFileAsync('open', [targetPath], { timeout: 5000 })
      return { opened: true }
    } catch (err) {
      return { opened: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.commands.register('latex-revise-studio.openReview', async () => {
    const worktrees = await discoverWorktrees()
    if (worktrees.length === 0) {
      return '未发现修订工作树（*-wt-R* 或 revise/R* 分支）。'
    }
    const target = worktrees[0]
    const { reviewFilePath } = await buildReviewDocument(target.worktreePath, true)
    await openInWideEditor(target.worktreePath, reviewFilePath)
    return `已打开 ${target.paperSlug} (${target.iterationTag}) 宽屏审阅台`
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
  for (const t of activeDebounceTimers) clearTimeout(t)
  activeDebounceTimers.clear()
  for (const t of activeRemoteTimers) clearInterval(t)
  activeRemoteTimers.clear()
  activeScheduler?.dispose()
  activeScheduler = null
  activePdfBridge?.clear()
  activePdfBridge = null
}
