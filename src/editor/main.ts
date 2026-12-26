import type { EditorSession } from 'orca/frame'
import { resolveLocale, t, type Locale } from '../i18n'
import {
  alignFullManuscriptParagraphs,
  computeThreeWayDiff,
  computeWordDiff,
  foldLatexCommentLines,
  hashText
} from '../lib/diff-engine'
import type {
  AvailableBot,
  BaseRefMode,
  CommentPdfMark,
  ConcreteRunnerMode,
  FeedbackMeta,
  FullManuscriptComparePayload,
  ImageCompareAssets,
  LanguageSetting,
  LiveCollaboratorCursor,
  PdfNormalizedRect,
  PlatformCredentialConfig,
  PlatformKind,
  ProvenanceActorKind,
  ProvenanceEntry,
  RefinementJob,
  RemoteProjectBinding,
  RemoteSyncPreflightResult,
  ReviewComment,
  ReviewDocument,
  ReviewHunk,
  ReviewImageChange
} from '../types'
import { icon } from './icons'
import {
  computeBlockCursorOffsets,
  escapeHtml,
  renderDiffInlineHtml,
  renderDiffSideHtml,
  renderInlineCollaboratorCursorHtml,
  renderNoteWithMath,
  renderProseWithMath,
  renderThreeWayInlineHtml,
  renderThreeWaySideHtml
} from './math'
import {
  computeClientPixelDiff,
  ContinuousPdfViewer,
  renderPdfFirstPageToDataUrl
} from './pdf-viewer'
import { startReviewSession } from './sync'

type FilterKind = 'all' | 'pending' | 'decision' | 'images' | 'active'
type ActorFilterKind = 'all' | ProvenanceActorKind
type StreamViewMode = 'cards' | 'full'
type DiffViewMode = 'inline' | 'split'
type ImageCompareMode = 'side' | 'swipe' | 'diff'
type TypographyMode = 'prose' | 'code'
type PdfKind = 'original' | 'diff' | 'clean'
type PaneMode = 'split' | 'review-only' | 'pdf-only'

let session: EditorSession<ReviewDocument> | null = null
let currentDoc: ReviewDocument | null = null
let jobs: RefinementJob[] = []
let filter: FilterKind = 'all'
let actorFilter: ActorFilterKind = 'all'
let fileFilter = 'all'
const CARD_WINDOW_STEP = 40
let renderedCardsLimit = CARD_WINDOW_STEP
let lastRenderedWorktree = ''
let cardsSentinelObserver: IntersectionObserver | null = null
let pendingSessionReplaceTimer: number | null = null
let pendingSessionReplaceDoc: ReviewDocument | null = null
let reloadSessionInFlight = false
let pendingReloadAutoSynced = false
let isImeComposing = false
let lastReviewScrollAt = 0
let deferredBackgroundRender = false
let deferredBackgroundRenderTimer: number | null = null
let streamViewMode: StreamViewMode = 'cards'
let hideComments = false
let showTimelineBar = true
let isConnectingLive = false
const pushingHunkIds = new Set<string>()
const pushingImageIds = new Set<string>()
let isBatchPushingCloud = false
let fullCompareData: FullManuscriptComparePayload | null = null
let fullCompareFile: string | null = null
let fullCompareLoading = false
let fullCompareError: string | null = null
let fullOnlyDiffs = false
let fullDiffJumpCursor = -1
let pendingFullScrollLine: number | null = null
let pendingFullScrollCollabId: string | null = null
let fullLiveRefreshTimer: number | null = null
let cardsLiveCursorTimer: number | null = null
let liveKeepAliveTimer: number | null = null
let manualLiveDisconnect = false
let diffMode: DiffViewMode = 'inline'
let typoMode: TypographyMode = 'prose'
let focusedHunkId: string | null = null
const openComposerIds = new Set<string>()
const composerOptsOpen = new Set<string>()
const composerStructural = new Set<string>()
const composerRunner = new Map<string, string>()
const openRationaleIds = new Set<string>()
const expandedAcceptedIds = new Set<string>()
const expandedAcceptedImgIds = new Set<string>()
const expandedLongDiffIds = new Set<string>()
const hunkDiffScopeMode = new Map<string, 'incremental' | 'full'>()
const editingHunkIds = new Set<string>()
const inlineEditDrafts = new Map<string, string>()
const savingEditIds = new Set<string>()
const DRAFTS_STORAGE_KEY = 'reviseStudio.commentDrafts.v1'
const commentDrafts = new Map<string, string>()
let availableBots: AvailableBot[] = []
let selfBotId: string | null = null
let botsLoaded = false
let botsLoading = false
let mentionState: {
  targetKey: string
  startOffset: number
  query: string
  activeIdx: number
} | null = null
let showNotesDrawer = false
let showCommentsDrawer = false
let comments: ReviewComment[] = []
let commentPdfMarks: CommentPdfMark[] = []
let commentMarksForPath: string | null = null
let pendingCommentReveal: string | null = null
let originalBuilding = false
let isCompiling = false
let isApplying = false
let draftSaveTimer: number | null = null
let toastTimer: number | null = null
let activeJobPollTimer: number | null = null

let paneMode: PaneMode = 'split'
let splitPercent = 52

let pdfViewer: ContinuousPdfViewer | null = null
let pdfKind: PdfKind = 'diff'
let pdfAutoFollow = true
let pdfWarmTint = true
let pdfCurrentPage = 1
let pdfPageCount = 0
let pdfZoom = 1.0
let pdfLoading = false
let pdfSyncing = false

const pdfMatchCache = new Map<string, { page: number; rects: PdfNormalizedRect[] }>()

let watchedWorktreePath: string | null = null
let isSwitchingBranch = false
let isCreatingWorktree = false
let showOtherFiles = false
let openCompareMenu: 'base' | 'target' | null = null
let customBaseInputDraft = ''
let customTargetInputDraft = ''
let isCheckingOnline = false
let isMergingOnline = false
let dismissedOnlineMirrorCommit: string | null = null
let savedLiveBaseBeforePreview: { baseMode: BaseRefMode; customBaseRef?: string } | null = null
const GLOBAL_BAR_DISMISSED_KEY = 'reviseStudio.globalBarDismissed.v1'
const GLOBAL_PILL_POS_KEY = 'reviseStudio.globalPillPos.v1'
let showSnapshotsDrawer = false
let globalBarExpanded = false
let globalBarDismissed = (() => {
  try {
    return window.localStorage.getItem(GLOBAL_BAR_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
})()
let globalPillPos: { x: number; y: number } | null = (() => {
  try {
    const raw = window.localStorage.getItem(GLOBAL_PILL_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown }
    if (typeof parsed?.x === 'number' && typeof parsed?.y === 'number' && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      return { x: parsed.x, y: parsed.y }
    }
    return null
  } catch {
    return null
  }
})()
let suppressGlobalPillClickUntil = 0
let globalInstructionDraft = ''

function saveGlobalBarPrefs(): void {
  try {
    if (globalBarDismissed) window.localStorage.setItem(GLOBAL_BAR_DISMISSED_KEY, '1')
    else window.localStorage.removeItem(GLOBAL_BAR_DISMISSED_KEY)
    if (globalPillPos) window.localStorage.setItem(GLOBAL_PILL_POS_KEY, JSON.stringify(globalPillPos))
    else window.localStorage.removeItem(GLOBAL_PILL_POS_KEY)
  } catch {
    // ignore storage errors in restricted frames
  }
}
let isDispatchingGlobal = false
let isRestoringSnapshot = false
const selectedHunkIds = new Set<string>()
const selectedImageIds = new Set<string>()

// Cloud sync & Git closeout state (Overleaf-first + encrypted keyring default)
let languageSetting: LanguageSetting = 'auto'
let resolvedAiEngine: ConcreteRunnerMode | 'none' = 'orca-bot'

function uiLocale(): Locale {
  const hostLang = typeof navigator !== 'undefined' ? navigator.language : 'en'
  return resolveLocale(languageSetting, hostLang)
}

function L(zh: string, en: string): string {
  return uiLocale() === 'zh-CN' ? zh : en
}

let showSyncModal = false
let showSyncSettingsSection = false
let syncPlatforms: PlatformCredentialConfig[] = []
let syncBinding: RemoteProjectBinding | null = null
let syncProjectUrlDraft = ''
let syncActivePlatformId = 'overleaf'
let syncCookieModeDraft: 'file' | 'inline' = 'inline'
let syncCookieFileDraft = ''
let syncInlineCookieDraft = ''
let syncPreflight: RemoteSyncPreflightResult | null = null
let syncPreflightBusy = false
let syncPushBusy = false
let syncPushError: string | null = null
let syncPushFailedFiles: Array<{ file: string; error: string }> = []
let syncSavingConfig = false
let syncAllowDelete = false
let syncMergeAfter = false
const syncSelectedFiles = new Set<string>()
let isGitClosing = false
let showChangelogModal = false
let changelogPathDraft = ''
let changelogBusy = false
let showRoundModal = false
let roundPassLabelDraft = ''
let roundSwitchToPassBase = true
let roundCreateNext = true
let roundNextBranchDraft = ''
let roundArchiveLabelDraft = ''
let roundBusy = false

// Persistent shell nodes: the PDF.js page stack is mounted once and never rebuilt.
let shellMounted = false
let topbarHostEl: HTMLElement | null = null
let compareBarHostEl: HTMLElement | null = null
let timelineBarHostEl: HTMLElement | null = null
let studioBannerHostEl: HTMLElement | null = null
let notesDrawerHostEl: HTMLElement | null = null
let workspaceEl: HTMLElement | null = null
let reviewPaneEl: HTMLElement | null = null
let reviewStreamHostEl: HTMLElement | null = null
let globalBarHostEl: HTMLElement | null = null
let syncModalHostEl: HTMLElement | null = null
let changelogModalHostEl: HTMLElement | null = null
let roundModalHostEl: HTMLElement | null = null
let dialogModalHostEl: HTMLElement | null = null

type ActiveDialogState =
  | {
      kind: 'confirm'
      title: string
      message: string
      confirmLabel: string
      cancelLabel: string
      danger?: boolean
      resolve: (ok: boolean) => void
    }
  | {
      kind: 'prompt'
      title: string
      message: string
      value: string
      placeholder?: string
      confirmLabel: string
      cancelLabel: string
      resolve: (val: string | null) => void
    }

let activeDialog: ActiveDialogState | null = null

function closeActiveDialog(confirmed: boolean): void {
  const dlg = activeDialog
  if (!dlg) return
  activeDialog = null
  if (dialogModalHostEl) {
    dialogModalHostEl.hidden = true
    dialogModalHostEl.innerHTML = ''
  }
  if (dlg.kind === 'confirm') {
    dlg.resolve(confirmed)
  } else {
    dlg.resolve(confirmed ? dlg.value : null)
  }
}

function renderActiveDialog(): void {
  if (!dialogModalHostEl) return
  if (!activeDialog) {
    dialogModalHostEl.hidden = true
    dialogModalHostEl.innerHTML = ''
    return
  }
  const dlg = activeDialog
  const msgHtml = escapeHtml(dlg.message).replace(/\n/g, '<br>')
  const inputHtml =
    dlg.kind === 'prompt'
      ? `<input type="text" class="sync-input" data-dialog-prompt-input value="${escapeHtml(dlg.value)}" placeholder="${escapeHtml(dlg.placeholder || '')}" />`
      : ''
  const confirmCls = dlg.kind === 'confirm' && dlg.danger ? 'btn danger' : 'btn primary'
  dialogModalHostEl.hidden = false
  dialogModalHostEl.innerHTML =
    `<div class="sync-modal dialog-modal" role="alertdialog" aria-modal="true" aria-label="${escapeHtml(dlg.title)}">` +
    `<div class="sync-modal-head"><strong>${escapeHtml(dlg.title)}</strong>${iconBtn('x', dlg.cancelLabel, 'data-dialog-cancel')}</div>` +
    `<div class="sync-modal-body">` +
    `<p class="dialog-msg">${msgHtml}</p>` +
    inputHtml +
    `</div>` +
    `<div class="sync-modal-foot"><span></span><div class="action-group">` +
    `<button type="button" class="btn quiet" data-dialog-cancel>${escapeHtml(dlg.cancelLabel)}</button>` +
    `<button type="button" class="${confirmCls}" data-dialog-confirm>${escapeHtml(dlg.confirmLabel)}</button>` +
    `</div></div></div>`

  requestAnimationFrame(() => {
    if (dlg.kind === 'prompt') {
      const inp = dialogModalHostEl?.querySelector('input[data-dialog-prompt-input]') as HTMLInputElement | null
      inp?.focus()
      inp?.select()
    } else {
      const btn = dialogModalHostEl?.querySelector('button[data-dialog-confirm]') as HTMLButtonElement | null
      btn?.focus()
    }
  })
}

function showConfirmDialog(opts: {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  if (activeDialog) closeActiveDialog(false)
  return new Promise<boolean>((resolve) => {
    activeDialog = {
      kind: 'confirm',
      title: opts.title,
      message: opts.message,
      confirmLabel: opts.confirmLabel || L('确定', 'Confirm'),
      cancelLabel: opts.cancelLabel || L('取消', 'Cancel'),
      danger: opts.danger,
      resolve
    }
    renderActiveDialog()
  })
}

function showPromptDialog(opts: {
  title: string
  message: string
  defaultValue?: string
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
}): Promise<string | null> {
  if (activeDialog) closeActiveDialog(false)
  return new Promise<string | null>((resolve) => {
    activeDialog = {
      kind: 'prompt',
      title: opts.title,
      message: opts.message,
      value: opts.defaultValue ?? '',
      placeholder: opts.placeholder,
      confirmLabel: opts.confirmLabel || L('确定', 'Confirm'),
      cancelLabel: opts.cancelLabel || L('取消', 'Cancel'),
      resolve
    }
    renderActiveDialog()
  })
}
let comparePopoverEl: HTMLElement | null = null
let splitResizerEl: HTMLElement | null = null
let dividerSyncBtnEl: HTMLButtonElement | null = null
let pdfPaneEl: HTMLElement | null = null
let pdfStatusBarEl: HTMLElement | null = null
let pdfScrollHostEl: HTMLElement | null = null
let pdfFloatingBarEl: HTMLElement | null = null
let edgeRestoreLeftEl: HTMLButtonElement | null = null
let edgeRestoreRightEl: HTMLButtonElement | null = null
let snapHintPillEl: HTMLElement | null = null
let toastEl: HTMLElement | null = null
let shortcutsPopoverEl: HTMLElement | null = null
let commentPopoverEl: HTMLElement | null = null
let mentionPopoverEl: HTMLElement | null = null

function syncWorktreeWatcher(nextPath: string | null, isReadOnly = false): void {
  const desired = nextPath && !isReadOnly ? nextPath : null
  if (desired === watchedWorktreePath) return
  if (watchedWorktreePath) {
    void orca.plugin.request('studio.watchSession', { worktreePath: watchedWorktreePath, active: false }).catch(() => {})
  }
  watchedWorktreePath = desired
  if (desired) {
    void orca.plugin.request('studio.watchSession', { worktreePath: desired, active: true }).catch(() => {})
  }
}

function isOriginalPdfStaleAgainstCloud(doc: ReviewDocument | null): boolean {
  if (!doc || !doc.isLiveCloudBaseline || !doc.cloudBaselineStamp) return false
  return doc.originalPdfBuiltForStamp !== doc.cloudBaselineStamp
}

function getPdfStaleNotice(): string | null {
  if (!currentDoc) return null
  if (pdfKind === 'original') {
    if (originalBuilding) {
      return currentDoc.isLiveCloudBaseline
        ? L('正在按最新云端实时原稿重编 PDF，通常十几秒…', 'Recompiling PDF from latest Live Cloud manuscript…')
        : L('正在编译原稿 PDF，通常十几秒…', 'Compiling baseline PDF…')
    }
    if (isOriginalPdfStaleAgainstCloud(currentDoc)) {
      return L(
        '云端原稿已有新修改，当前「云端原稿 PDF」尚未重编',
        'Live Cloud manuscript has new edits; Cloud Original PDF has not been recompiled yet'
      )
    }
    return null
  }
  const activePdf = getActivePdfPath()
  if (!activePdf) return null
  if (currentDoc.pdfBuiltForBranch && currentDoc.pdfBuiltForBranch !== currentDoc.branch) {
    return `当前 PDF 属于分支 ${currentDoc.pdfBuiltForBranch}，与当前 ${currentDoc.branch} 不同，请点顶栏「编译 PDF」`
  }
  const expectedBase = currentDoc.isLiveCloudBaseline
    ? (currentDoc.cloudBaselineStamp || currentDoc.baseCommit)
    : currentDoc.baseCommit
  if (currentDoc.pdfBuiltForBase && currentDoc.pdfBuiltForBase !== expectedBase && pdfKind === 'diff') {
    return currentDoc.isLiveCloudBaseline
      ? L(
          '云端实时原稿已有新修改，点「立即编译」可按最新云端原稿更新红蓝对比 PDF',
          'Live Cloud manuscript updated — click Recompile to refresh Diff PDF against latest cloud baseline'
        )
      : `当前 Diff PDF 对应基线 ${currentDoc.pdfBuiltForBase.slice(0, 7)}，已切换基线，请点「编译 PDF」更新`
  }
  if (
    currentDoc.pdfBuiltFingerprint &&
    currentDoc.worktreeFingerprint &&
    currentDoc.pdfBuiltFingerprint !== currentDoc.worktreeFingerprint
  ) {
    return `工作树已有新改动，当前 PDF 尚未重编（手动模式 · 需要时点顶栏「编译 PDF」）`
  }
  return null
}

function renderPdfStatusBar(): void {
  if (!pdfStatusBarEl) return
  const msg = getPdfStaleNotice()
  if (!msg) {
    pdfStatusBarEl.hidden = true
    pdfStatusBarEl.innerHTML = ''
    return
  }
  pdfStatusBarEl.hidden = false
  const actionBtn =
    pdfKind === 'original'
      ? `<button class="btn quiet sm" data-action="rebuild-original-pdf"${originalBuilding ? ' disabled' : ''}>${originalBuilding ? L('编译中…', 'Compiling…') : L('重编云端原稿', 'Recompile Cloud PDF')}</button>`
      : !currentDoc?.isReadOnly
        ? `<button class="btn quiet sm" data-action="recompile-pdf"${isCompiling ? ' disabled' : ''}>${isCompiling ? '编译中…' : '立即编译'}</button>`
        : ''
  pdfStatusBarEl.innerHTML =
    `<span class="pdf-stale-text">${icon(originalBuilding && pdfKind === 'original' ? 'loader' : 'alert', 13, originalBuilding && pdfKind === 'original' ? 'spin' : '')}<span>${escapeHtml(msg)}</span></span>` +
    actionBtn
}

/* ------------------------------------------------------------------ helpers */

function getActivePdfPath(): string | null {
  if (!currentDoc) return null
  if (pdfKind === 'original') return currentDoc.originalPdfPath ?? null
  return pdfKind === 'diff'
    ? (currentDoc.diffPdfPath ?? currentDoc.cleanPdfPath)
    : (currentDoc.cleanPdfPath ?? currentDoc.diffPdfPath)
}

function commentsForHunk(hunkId: string): ReviewComment[] {
  return comments.filter((c) => c.hunkId === hunkId)
}

async function loadComments(): Promise<void> {
  if (!currentDoc?.worktreePath) return
  try {
    const res = await orca.plugin.request('studio.getComments', { worktreePath: currentDoc.worktreePath })
    comments = res.ok ? res.comments : []
  } catch {
    comments = []
  }
  commentMarksForPath = null
  requestBackgroundRender()
  if (pdfKind === 'original') void applyCommentMarks()
}

/** Paint collaborator comments on the original PDF; other PDFs carry no marks. */
async function applyCommentMarks(): Promise<void> {
  if (!pdfViewer || !currentDoc) return
  const path = getActivePdfPath()
  if (pdfKind !== 'original' || !path) {
    pdfViewer.setCommentMarks([], null)
    return
  }
  if (commentMarksForPath !== path) {
    try {
      const res = await orca.plugin.request(
        'studio.locateComments',
        { worktreePath: currentDoc.worktreePath },
        { timeoutMs: 100_000 }
      )
      commentPdfMarks = res.ok ? res.marks : []
      commentMarksForPath = path
    } catch {
      commentPdfMarks = []
    }
  }
  if (pdfKind !== 'original') return
  pdfViewer.setCommentMarks(commentPdfMarks, (ids, el) => showCommentPopover(ids, el))
  if (pendingCommentReveal) {
    const id = pendingCommentReveal
    pendingCommentReveal = null
    if (!pdfViewer.revealCommentMark(id)) showToast('这条批注在原稿 PDF 里没有找到位置。')
  }
}

async function requestOriginalPdf(force = false): Promise<void> {
  if (!currentDoc || !pdfViewer) return
  try {
    const res = await orca.plugin.request('studio.buildOriginalPdf', {
      worktreePath: currentDoc.worktreePath,
      force
    })
    if (!res.ok) {
      originalBuilding = false
      renderPdfStatusBar()
      if (!currentDoc.originalPdfPath) {
        void pdfViewer.showMessage(`原稿 PDF 无法生成：${res.error || '未知原因'}`)
      } else {
        showToast(`云端原稿 PDF 重编失败：${res.error || '未知原因'}`, 'error')
      }
      return
    }
    if (res.originalPdfPath) {
      currentDoc.originalPdfPath = res.originalPdfPath
      if (currentDoc.cloudBaselineStamp) {
        currentDoc.originalPdfBuiltForStamp = currentDoc.cloudBaselineStamp
      }
      originalBuilding = false
      renderPdfStatusBar()
      await ensurePdfLoaded(force)
      return
    }
    originalBuilding = true
    renderPdfStatusBar()
    if (!currentDoc.originalPdfPath) {
      void pdfViewer.showMessage(
        currentDoc.isLiveCloudBaseline
          ? L('正在按最新云端实时原稿编译 PDF，通常十几秒…', 'Compiling PDF from Live Cloud manuscript…')
          : L('正在编译改动之前的原稿，通常十几秒…', 'Compiling baseline manuscript PDF…')
      )
    }
  } catch (err) {
    originalBuilding = false
    renderPdfStatusBar()
    void pdfViewer.showMessage(`原稿 PDF 无法生成：${err instanceof Error ? err.message : String(err)}`)
  }
}

function getLatestJobForHunk(h: ReviewHunk): RefinementJob | undefined {
  if (h.latestJobId) {
    const byId = jobs.find((j) => j.jobId === h.latestJobId)
    if (byId) return byId
  }
  const curText = h.status === 'reverted' ? h.oldText : h.newText
  if (curText.trim().length === 0) return undefined
  const curHash = hashText(curText)
  return jobs.find(
    (j) => j.hunkId === h.hunkId && (!j.baseTextHash || j.baseTextHash === curHash)
  )
}

function readyProposal(h: ReviewHunk) {
  return h.latestProposal && !h.latestProposal.appliedAt && !h.latestProposal.discarded
    ? h.latestProposal
    : null
}

function isRunning(h: ReviewHunk): boolean {
  const s = getLatestJobForHunk(h)?.status
  return s === 'running' || s === 'queued'
}

function syncActiveJobHeartbeat(): void {
  const hasActive = Boolean(
    currentDoc?.worktreePath && jobs.some((j) => j.status === 'queued' || j.status === 'running')
  )
  if (!hasActive) {
    if (activeJobPollTimer !== null) {
      window.clearInterval(activeJobPollTimer)
      activeJobPollTimer = null
    }
    return
  }
  if (activeJobPollTimer !== null) return
  activeJobPollTimer = window.setInterval(() => {
    const wt = currentDoc?.worktreePath
    if (!wt) return
    void orca.plugin
      .request('studio.getJobs', { worktreePath: wt })
      .then((res) => {
        if (!currentDoc || currentDoc.worktreePath !== wt) return
        applyIncomingJobs(res.jobs)
        requestBackgroundRender()
      })
      .catch(() => {
        // Transient worker wake/network hiccup; next heartbeat retries
      })
  }, 12_000)
}

const notifiedJobTerminalStatus = new Map<string, string>()

function applyIncomingJobs(nextJobs: RefinementJob[]): void {
  const prevById = new Map(jobs.map((j) => [j.jobId, j]))
  jobs = nextJobs
  for (const j of nextJobs) {
    const prev = prevById.get(j.jobId)
    if (
      j.status === 'failed' &&
      prev &&
      prev.status !== 'failed' &&
      notifiedJobTerminalStatus.get(j.jobId) !== 'failed'
    ) {
      notifiedJobTerminalStatus.set(j.jobId, 'failed')
      showToast(
        `Bot 任务（${j.hunkId}）失败：${(j.error || '未知错误').slice(0, 160)}`,
        'error'
      )
    } else if (
      j.status === 'ready' &&
      j.kind &&
      j.kind !== 'hunk' &&
      prev &&
      prev.status !== 'ready' &&
      notifiedJobTerminalStatus.get(j.jobId) !== 'ready'
    ) {
      notifiedJobTerminalStatus.set(j.jobId, 'ready')
      showToast(`Bot 已完成 ${j.hunkId}：${(j.proposal?.rationale || '工作树已更新').slice(0, 100)}`)
    }
  }
  if (currentDoc) {
    for (const h of currentDoc.hunks) {
      const latest = nextJobs.find((j) => j.hunkId === h.hunkId)
      if (
        latest?.status === 'ready' &&
        latest.proposal &&
        !latest.proposal.appliedAt &&
        !latest.proposal.discarded &&
        h.latestProposal?.jobId !== latest.jobId
      ) {
        h.latestJobId = latest.jobId
        h.latestProposal = latest.proposal
      }
    }
  }
  syncActiveJobHeartbeat()
}

const imageAssetsCache = new Map<string, ImageCompareAssets>()
const imageAssetsLoading = new Set<string>()
const imageCompareModes = new Map<string, ImageCompareMode>()
const imageSwipePercents = new Map<string, number>()
const openImageComposerIds = new Set<string>()
const imageCommentDrafts = new Map<string, string>()
const dispatchingImageIds = new Set<string>()

function imageCacheKey(doc: ReviewDocument, img: ReviewImageChange): string {
  return `${doc.worktreePath}|${doc.baseCommit}|${doc.branch}|${img.imageId}|${img.contentHash || ''}`
}

async function ensureImageAssetsLoaded(img: ReviewImageChange): Promise<void> {
  if (!currentDoc) return
  const key = imageCacheKey(currentDoc, img)
  if (imageAssetsCache.has(key) || imageAssetsLoading.has(key)) return
  imageAssetsLoading.add(key)
  try {
    const raw = await orca.plugin.request('studio.getImageCompare', {
      worktreePath: currentDoc.worktreePath,
      imageId: img.imageId,
      file: img.file,
      ...(img.oldFile ? { oldFile: img.oldFile } : {}),
      changeKind: img.changeKind,
      baseCommit: currentDoc.baseCommit,
      targetRef: currentDoc.targetRef || currentDoc.branch,
      isReadOnly: Boolean(currentDoc.isReadOnly)
    })
    const hydrated: ImageCompareAssets = { ...raw }
    // Zero-PyMuPDF path: render vector PDF figures directly with bundled PDF.js
    if (hydrated.ok && (hydrated.oldPdfBase64 || hydrated.newPdfBase64)) {
      if (hydrated.oldPdfBase64 && !hydrated.oldDataUrl) {
        try {
          const r = await renderPdfFirstPageToDataUrl(hydrated.oldPdfBase64)
          hydrated.oldDataUrl = r.dataUrl
          hydrated.oldWidth = r.width
          hydrated.oldHeight = r.height
          hydrated.oldPages = r.pages
        } catch {
          // ignore
        }
      }
      if (hydrated.newPdfBase64 && !hydrated.newDataUrl) {
        try {
          const r = await renderPdfFirstPageToDataUrl(hydrated.newPdfBase64)
          hydrated.newDataUrl = r.dataUrl
          hydrated.newWidth = r.width
          hydrated.newHeight = r.height
          hydrated.newPages = r.pages
        } catch {
          // ignore
        }
      }
      // Drop raw PDF buffers once rasterized to keep memory lean
      hydrated.oldPdfBase64 = null
      hydrated.newPdfBase64 = null
    }
    // Zero-PyMuPDF client-side Canvas pixel diff
    if (hydrated.ok && hydrated.clientDiffRequired && hydrated.oldDataUrl && hydrated.newDataUrl && !hydrated.diffDataUrl) {
      try {
        const diff = await computeClientPixelDiff(hydrated.oldDataUrl, hydrated.newDataUrl)
        hydrated.diffDataUrl = diff.diffDataUrl
        hydrated.diffPercent = diff.diffPercent
        hydrated.oldWidth = hydrated.oldWidth ?? diff.oldWidth
        hydrated.oldHeight = hydrated.oldHeight ?? diff.oldHeight
        hydrated.newWidth = hydrated.newWidth ?? diff.newWidth
        hydrated.newHeight = hydrated.newHeight ?? diff.newHeight
      } catch {
        // Non-fatal: side-by-side and swipe still render cleanly
      }
    }
    imageAssetsCache.set(key, hydrated)
  } catch (err) {
    imageAssetsCache.set(key, {
      ok: false,
      imageId: img.imageId,
      file: img.file,
      format: img.format,
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    imageAssetsLoading.delete(key)
    render()
  }
}

function matchesImageFilter(img: ReviewImageChange, kind: FilterKind): boolean {
  switch (kind) {
    case 'images':
      return true
    case 'all':
      return true
    case 'pending':
      return img.status === 'pending'
    case 'decision':
      return (Boolean(img.needsDecision) && img.status === 'pending') || Boolean(img.reopenedAfterEdit)
    case 'active': {
      const j = jobs.find((x) => x.hunkId === img.imageId)
      return Boolean(j && (j.status === 'queued' || j.status === 'running' || j.status === 'failed'))
    }
  }
}

function formatBytes(n?: number): string {
  if (n === undefined) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function renderImageCardHtml(doc: ReviewDocument, img: ReviewImageChange): string {
  const id = escapeHtml(img.imageId)
  const key = imageCacheKey(doc, img)
  const assets = imageAssetsCache.get(key)
  const loading = imageAssetsLoading.has(key)
  if (!assets && !loading) {
    void ensureImageAssetsLoaded(img)
  }

  const ro = Boolean(doc.isReadOnly)
  const hasBoth = Boolean(assets?.oldDataUrl && assets?.newDataUrl)
  const defaultMode: ImageCompareMode = hasBoth ? 'side' : 'side'
  const mode = imageCompareModes.get(img.imageId) ?? defaultMode
  const swipePct = imageSwipePercents.get(img.imageId) ?? 50
  const kindText =
    img.changeKind === 'added'
      ? '新增图片'
      : img.changeKind === 'deleted'
        ? '删除图片'
        : img.changeKind === 'renamed'
          ? '重命名图片'
          : '图片已更新'

  const badges: string[] = [
    `<span class="tag-pill ${img.changeKind === 'deleted' ? 'danger' : img.changeKind === 'added' ? 'info' : 'neutral'}">${kindText}</span>`,
    `<span class="tag-pill neutral">${escapeHtml(img.format.toUpperCase())}</span>`
  ]
  if (img.isUntracked) badges.push(`<span class="tag-pill info">未跟踪</span>`)
  else if (img.hasUncommittedChanges && !doc.isLiveCloudBaseline) {
    badges.push(`<span class="tag-pill warn">${t(uiLocale(), 'ed.uncommittedBadge')}</span>`)
  }
  if (img.reopenedAfterEdit) badges.push(`<span class="state warn"><span class="dot"></span>已更新·待复核</span>`)
  if (assets?.diffPercent !== undefined && hasBoth) {
    badges.push(`<span class="tag-pill neutral">像素变化 ${assets.diffPercent}%</span>`)
  }
  if (img.status === 'accepted') badges.push(`<span class="state ok"><span class="dot"></span>已采纳</span>`)
  else if (img.status === 'reverted') badges.push(`<span class="state danger"><span class="dot"></span>已撤回原图</span>`)

  const modeBar = hasBoth
    ? `<div class="seg text img-mode-seg" role="group" aria-label="图片对比模式">` +
      `<button class="seg-btn ${mode === 'side' ? 'active' : ''}" data-action="img-mode" data-img="${id}" data-mode="side">并排</button>` +
      `<button class="seg-btn ${mode === 'swipe' ? 'active' : ''}" data-action="img-mode" data-img="${id}" data-mode="swipe">卷帘滑块</button>` +
      `<button class="seg-btn ${mode === 'diff' ? 'active' : ''}" data-action="img-mode" data-img="${id}" data-mode="diff">差异高亮</button>` +
      `</div>`
    : ''

  let visualBody = ''
  if (!assets || loading) {
    visualBody = `<div class="img-loading">${icon('loader', 14, 'spin')}正在渲染图片对比…</div>`
  } else if (!assets.ok) {
    visualBody = `<div class="job-error">图片渲染失败：${escapeHtml(assets.error || '格式暂不支持预览')}</div>`
  } else if (mode === 'swipe' && hasBoth) {
    visualBody =
      `<div class="img-swipe-stage" data-swipe-stage="${id}" style="--swipe:${swipePct}%">` +
      `<img class="img-swipe-base" src="${assets.newDataUrl}" alt="新图" draggable="false" />` +
      `<div class="img-swipe-overlay"><img src="${assets.oldDataUrl}" alt="原图" draggable="false" /></div>` +
      `<div class="img-swipe-divider"><span class="img-swipe-handle">⇔</span></div>` +
      `<span class="img-badge-corner left">原稿</span><span class="img-badge-corner right">当前</span>` +
      `<input class="img-swipe-range" type="range" min="0" max="100" value="${swipePct}" data-img-swipe="${id}" aria-label="拖动卷帘对比原图与新图" />` +
      `</div>`
  } else if (mode === 'diff' && assets.diffDataUrl) {
    visualBody =
      `<div class="img-diff-single">` +
      `<div class="img-col-label">像素差异高亮（洋红色为变化区域 · 变化占比 ${assets.diffPercent ?? 0}%）</div>` +
      `<div class="img-frame"><img src="${assets.diffDataUrl}" alt="像素差异图" /></div>` +
      `</div>`
  } else {
    const oldMeta = [
      assets.oldWidth && assets.oldHeight ? `${assets.oldWidth}×${assets.oldHeight}` : '',
      assets.oldPages && assets.oldPages > 1 ? `${assets.oldPages}页` : '',
      formatBytes(img.oldSizeBytes)
    ]
      .filter(Boolean)
      .join(' · ')
    const newMeta = [
      assets.newWidth && assets.newHeight ? `${assets.newWidth}×${assets.newHeight}` : '',
      assets.newPages && assets.newPages > 1 ? `${assets.newPages}页` : '',
      formatBytes(img.newSizeBytes)
    ]
      .filter(Boolean)
      .join(' · ')
    visualBody =
      `<div class="img-side-grid">` +
      `<div class="img-col"><div class="img-col-label">原稿${oldMeta ? `<span>${escapeHtml(oldMeta)}</span>` : ''}</div>` +
      (assets.oldDataUrl
        ? `<div class="img-frame"><img src="${assets.oldDataUrl}" alt="原图" /></div>`
        : `<div class="img-placeholder">原稿中无此图</div>`) +
      `</div>` +
      `<div class="img-col"><div class="img-col-label">当前版本${newMeta ? `<span>${escapeHtml(newMeta)}</span>` : ''}</div>` +
      (assets.newDataUrl
        ? `<div class="img-frame"><img src="${assets.newDataUrl}" alt="新图" /></div>`
        : `<div class="img-placeholder">当前版本已删除</div>`) +
      `</div></div>`
  }

  const refsHtml =
    img.texRefs.length > 0
      ? `<div class="img-refs"><span class="img-refs-label">引用位置</span>` +
        img.texRefs
          .map(
            (r) =>
              `<button class="img-ref-chip" data-action="img-jump-ref" data-file="${escapeHtml(r.file)}" data-snippet="${escapeHtml(r.snippet)}" title="${escapeHtml(r.snippet)}">` +
              `${escapeHtml(r.file.split('/').pop() || r.file)}:L${r.line}</button>`
          )
          .join('') +
        `</div>`
      : `<div class="img-refs"><span class="img-refs-label">未在 .tex 中检测到直接 \\includegraphics 引用</span></div>`

  const imgJob = jobs.find((j) => j.worktreePath === doc.worktreePath && j.hunkId === img.imageId)
  const imgJobRunning = imgJob?.status === 'queued' || imgJob?.status === 'running'
  if (imgJob?.status === 'queued') badges.push(`<span class="state run"><span class="dot"></span>${L('排队中', 'Queued')}</span>`)
  else if (imgJob?.status === 'running') badges.push(`<span class="state run"><span class="dot"></span>${L('Bot 改图中', 'AI running')}</span>`)
  else if (imgJob?.status === 'failed') badges.push(`<span class="state danger"><span class="dot"></span>${L('改图失败', 'Failed')}</span>`)

  const canPushImgCloud = Boolean(!ro && doc.remoteBinding?.cookieConfigured && img.status !== 'reverted')
  const imgPushing = pushingImageIds.has(img.imageId)
  const isDeletedImg = img.changeKind === 'deleted'
  const isAcceptedImg = img.status === 'accepted'
  const pushImgBtn = canPushImgCloud
    ? `<button class="btn ${isAcceptedImg ? 'quiet' : isDeletedImg ? 'danger' : 'primary'}" data-action="push-img-cloud" data-img="${id}"${imgPushing ? ' disabled' : ''}>${
        imgPushing
          ? `${icon('loader', 13, 'spin')}${isDeletedImg ? L('云端删除中…', 'Deleting…') : L('上传中…', 'Uploading…')}`
          : isDeletedImg
            ? `${icon('trash', 13)}${isAcceptedImg ? L('同步从云端删除', 'Delete on Cloud') : L('采纳并从云端删除', 'Accept & Delete on Cloud')}`
            : `${icon('cloudUpload', 13)}${isAcceptedImg ? L('同步上传云端', 'Upload to Cloud') : L('采纳并上传云端', 'Accept & Upload')}`
      }</button>`
    : ''
  const acceptBtn =
    img.status === 'accepted'
      ? `<button class="btn is-on" data-action="set-img-status" data-img="${id}" data-status="pending"${ro ? ' disabled' : ''}>${icon('check', 14)}已采纳</button>`
      : `<button class="btn" data-action="set-img-status" data-img="${id}" data-status="accepted"${ro ? ' disabled' : ''}>${icon('check', 14)}${canPushImgCloud ? '仅本地采纳' : '采纳'}</button>`
  const revertBtn =
    img.status === 'reverted'
      ? `<button class="btn is-off-danger" data-action="set-img-status" data-img="${id}" data-status="pending"${ro ? ' disabled' : ''}>${icon('undo', 14)}恢复新图</button>`
      : `<button class="btn quiet" data-action="set-img-status" data-img="${id}" data-status="reverted"${ro ? ' disabled' : ''}>${icon('undo', 14)}撤回原图</button>`
  const commentBtn = `<button class="btn quiet" data-action="toggle-img-composer" data-img="${id}"${ro ? ' disabled' : ''}>${icon('message', 14)}叫 Bot 改图</button>`
  const stopImgJobBtn =
    imgJobRunning && imgJob
      ? `<button class="btn quiet" data-action="cancel-job" data-job="${escapeHtml(imgJob.jobId)}">停止 Bot</button>`
      : ''

  const imgJobBannerHtml =
    imgJobRunning && imgJob
      ? `<div class="job-running">${icon('loader', 13, 'spin')}<span>${L('Bot 正在处理改图：', 'Bot revising figure: ')}${escapeHtml(imgJob.comment.slice(0, 80))}</span></div>`
      : imgJob?.status === 'failed' && imgJob.error
        ? `<div class="job-error">${L('Bot 没有完成这次改图：', 'Figure revision failed: ')}${escapeHtml(imgJob.error)}</div>`
        : ''

  const imgDraft = imageCommentDrafts.get(img.imageId) ?? img.draftComment ?? ''
  const imgChipsHtml = renderMentionChipsHtml(imgDraft)
  const composerHtml = openImageComposerIds.has(img.imageId)
    ? `<div class="composer">` +
      `<textarea data-img-comment-input="${id}" aria-label="${id} 的改图意见" placeholder="描述希望如何修改或重画这张图（输入 @ 可联动绘图/代码 Bot，按 ⌘↵ 发送）…">${escapeHtml(imgDraft)}</textarea>` +
      `<div class="composer-mentions" data-mention-chips="img:${id}"${imgChipsHtml ? '' : ' hidden'}>${imgChipsHtml}</div>` +
      `<div class="composer-foot">` +
      `<div class="action-group">` +
      iconBtn('atSign', '@ 其他 Bot 协作改图（输入 @ 也可唤起）', `data-action="insert-mention" data-mention-target="img:${id}"`) +
      `<span class="inline-edit-hint">派发前会自动存安全快照，不满意可一键回退</span>` +
      `</div>` +
      `<div class="action-group">` +
      `<button class="btn quiet" data-action="toggle-img-composer" data-img="${id}">取消</button>` +
      `<button class="btn primary" data-action="dispatch-img-refine" data-img="${id}"${dispatchingImageIds.has(img.imageId) ? ' disabled' : ''}>${
        dispatchingImageIds.has(img.imageId) ? `${icon('loader', 13, 'spin')}派发中…` : `${icon('send', 13)}派发给 Bot`
      }</button>` +
      `</div></div></div>`
    : ''

  const selectedImg = selectedImageIds.has(img.imageId)
  const imgRefs = Array.from(new Set((img.feedbackItems ?? []).map((f) => f.id)))
    .map((x) => escapeHtml(x))
    .join(' ')
  const imgRationaleHtml = renderRationaleItemsHtml(
    `img:${img.imageId}`,
    img.feedbackItems ?? [],
    Boolean(img.needsDecision && img.status === 'pending')
  )
  const isImgCollapsed =
    img.status === 'accepted' &&
    !expandedAcceptedImgIds.has(img.imageId) &&
    !imgJobRunning &&
    !openImageComposerIds.has(img.imageId) &&
    !img.reopenedAfterEdit
  const imgCollapseBtn =
    img.status === 'accepted' && !img.reopenedAfterEdit
      ? iconBtn(
          isImgCollapsed ? 'chevronDown' : 'chevronUp',
          isImgCollapsed ? L('展开已采纳图表卡片', 'Expand accepted figure') : L('收起已采纳图表卡片', 'Collapse accepted figure'),
          `data-action="toggle-img-collapse" data-img="${id}"`
        )
      : ''

  return (
    `<article class="hunk-card image-card${isImgCollapsed ? ' collapsed' : ''}${img.status === 'reverted' ? ' reverted' : ''}${selectedImg ? ' batch-selected' : ''}" data-image-card="${id}">` +
    `<div class="hunk-header"${img.status === 'accepted' ? ` data-action="toggle-img-collapse" data-img="${id}"` : ''}>` +
    `<div class="hunk-meta">` +
    (!ro
      ? `<label class="batch-check" title="勾选以打包派发给 Bot"><input type="checkbox" data-select-img="${id}"${selectedImg ? ' checked' : ''} /></label>`
      : '') +
    `<span class="hunk-id img-id">${icon('image', 13)}${id}</span>` +
    (imgRefs ? `<span class="hunk-refs">${imgRefs}</span>` : '') +
    `<span class="hunk-lines" title="${escapeHtml(img.file)}">${escapeHtml(img.oldFile ? `${img.oldFile} → ${img.file}` : img.file)}</span>` +
    badges.join('') +
    `</div>` +
    `<div class="hunk-tools">${!isImgCollapsed ? modeBar : ''}${imgCollapseBtn}</div>` +
    `</div>` +
    `<div class="hunk-body">` +
    imgRationaleHtml +
    visualBody +
    refsHtml +
    imgJobBannerHtml +
    `<div class="hunk-actions"><div class="action-group">${pushImgBtn}${acceptBtn}${revertBtn}${commentBtn}${stopImgJobBtn}</div></div>` +
    composerHtml +
    `</div></article>`
  )
}

function matchesFilter(h: ReviewHunk, kind: FilterKind): boolean {
  switch (kind) {
    case 'images':
      return false
    case 'pending':
      return h.status === 'pending'
    case 'decision':
      return (h.needsDecision && h.status === 'pending') || Boolean(h.reopenedAfterEdit)
    case 'active':
      return (
        Boolean(readyProposal(h)) ||
        isRunning(h) ||
        getLatestJobForHunk(h)?.status === 'failed'
      )
    default:
      return true
  }
}

function filterHunksWithoutFile(doc: ReviewDocument): ReviewHunk[] {
  return doc.hunks.filter(
    (h) => matchesFilter(h, filter) && (actorFilter === 'all' || h.actorKind === actorFilter)
  )
}

function filterHunks(doc: ReviewDocument): ReviewHunk[] {
  const base = filterHunksWithoutFile(doc)
  if (fileFilter === 'all') return base
  if (!doc.hunks.some((h) => h.file === fileFilter)) return base
  return base.filter((h) => h.file === fileFilter)
}

function iconBtn(
  name: Parameters<typeof icon>[0],
  label: string,
  attrs: string,
  opts: { pressed?: boolean; disabled?: boolean; badge?: number; spin?: boolean } = {}
): string {
  const pressed = opts.pressed === undefined ? '' : ` aria-pressed="${opts.pressed}"`
  const badge = opts.badge ? `<span class="badge">${opts.badge}</span>` : ''
  return `<button class="icon-btn" ${attrs} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"${pressed}${opts.disabled ? ' disabled' : ''}>${icon(name, 15, opts.spin ? 'spin' : '')}${badge}</button>`
}

function showToast(msg: string, kind: 'info' | 'error' = 'info'): void {
  if (!toastEl) return
  toastEl.className = `toast${kind === 'error' ? ' error' : ''}`
  toastEl.innerHTML = `<span>${escapeHtml(msg)}</span>${iconBtn('x', '关闭提示', 'data-action="dismiss-toast"')}`
  toastEl.hidden = false
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(
    () => {
      if (toastEl) toastEl.hidden = true
    },
    kind === 'error' ? 7000 : 4000
  )
}

function hunkContentIdentity(h: ReviewHunk): string {
  if (h.contentHash) return `${h.file}::#${h.contentHash}`
  if (h.newText.trim().length > 0 || h.oldText.trim().length > 0) {
    return `${h.file}::${hashText(`${h.oldText}\0${h.newText}`)}`
  }
  return `${h.file}::EMPTY::${h.oldLines}:${h.newLines}::${hashText(`${h.contextBefore}\0${h.contextAfter}`)}`
}

function pdfMatchKeyForHunk(pdfPath: string, kind: PdfKind, hunk: ReviewHunk): string {
  return `${pdfPath}|${kind}|${hunkContentIdentity(hunk)}`
}

function draftKey(worktreePath: string, hunkId: string): string {
  return `${worktreePath}::${hunkId}`
}

/**
 * Remap all client-side hunkId-indexed UI states (`focusedHunkId`, `selectedHunkIds`,
 * `openComposerIds`, `commentDrafts`, `editingHunkIds`, `inlineEditDrafts`, `comments`, etc.)
 * by content identity whenever earlier hunks are pushed/absorbed and `H02 -> H01` renumbering occurs.
 */
function reconcileClientHunkIds(prevDoc: ReviewDocument | null, nextDoc: ReviewDocument): void {
  if (!prevDoc || prevDoc === nextDoc || !nextDoc.worktreePath) return
  if (prevDoc.worktreePath !== nextDoc.worktreePath || prevDoc.hunks.length === 0) return

  const bySig = new Map<string, ReviewHunk[]>()
  for (const nh of nextDoc.hunks) {
    const sig = hunkContentIdentity(nh)
    const bucket = bySig.get(sig)
    if (bucket) bucket.push(nh)
    else bySig.set(sig, [nh])
  }

  const claimedNext = new Set<ReviewHunk>()
  const idMap = new Map<string, string>()

  // Pass 1: exact content identity match (closest line tie-breaker)
  for (const ph of prevDoc.hunks) {
    const sig = hunkContentIdentity(ph)
    const candidates = bySig.get(sig)?.filter((c) => !claimedNext.has(c))
    if (candidates && candidates.length > 0) {
      let best = candidates[0]
      let bestDist = Math.abs(best.newStart - ph.newStart)
      for (const c of candidates.slice(1)) {
        const d = Math.abs(c.newStart - ph.newStart)
        if (d < bestDist) {
          bestDist = d
          best = c
        }
      }
      claimedNext.add(best)
      idMap.set(ph.hunkId, best.hunkId)
    }
  }

  // Pass 2: same-paragraph in-place edit fallback (e.g. inline edit or partial cloud absorb on that block)
  for (const ph of prevDoc.hunks) {
    if (idMap.has(ph.hunkId)) continue
    let best: ReviewHunk | null = null
    let bestDist = Number.POSITIVE_INFINITY
    for (const nh of nextDoc.hunks) {
      if (claimedNext.has(nh) || nh.file !== ph.file) continue
      const d = Math.abs(nh.newStart - ph.newStart)
      if (d <= 4 && d < bestDist) {
        bestDist = d
        best = nh
      }
    }
    if (best) {
      claimedNext.add(best)
      idMap.set(ph.hunkId, best.hunkId)
    }
  }

  const anyRenumberedOrRemoved =
    prevDoc.hunks.length !== nextDoc.hunks.length ||
    prevDoc.hunks.some((ph) => idMap.get(ph.hunkId) !== ph.hunkId)
  if (!anyRenumberedOrRemoved) return

  const remapSet = (s: Set<string>) => {
    if (s.size === 0) return
    const nextItems: string[] = []
    for (const oldId of s) {
      const mapped = idMap.get(oldId)
      if (mapped) nextItems.push(mapped)
    }
    s.clear()
    for (const nid of nextItems) s.add(nid)
  }
  const remapMap = <T>(m: Map<string, T>) => {
    if (m.size === 0) return
    const nextEntries: Array<[string, T]> = []
    for (const [oldId, val] of m.entries()) {
      const mapped = idMap.get(oldId)
      if (mapped) nextEntries.push([mapped, val])
    }
    m.clear()
    for (const [nid, val] of nextEntries) m.set(nid, val)
  }

  remapSet(selectedHunkIds)
  remapSet(openComposerIds)
  remapSet(composerOptsOpen)
  remapSet(composerStructural)
  remapSet(expandedAcceptedIds)
  remapSet(expandedLongDiffIds)
  remapSet(editingHunkIds)
  if (openRationaleIds.size > 0) {
    const nextRat: string[] = []
    for (const key of openRationaleIds) {
      if (key.startsWith('img:')) {
        nextRat.push(key)
      } else {
        const mapped = idMap.get(key)
        if (mapped) nextRat.push(mapped)
      }
    }
    openRationaleIds.clear()
    for (const k of nextRat) openRationaleIds.add(k)
  }

  remapMap(composerRunner)
  remapMap(hunkDiffScopeMode)
  remapMap(inlineEditDrafts)

  // Remap per-hunk comment drafts for this worktree
  const prefix = `${nextDoc.worktreePath}::`
  const wtDrafts: Array<[string, string]> = []
  for (const [k, val] of commentDrafts.entries()) {
    if (k.startsWith(prefix)) {
      const oldId = k.slice(prefix.length)
      const mapped = idMap.get(oldId)
      if (mapped && val) wtDrafts.push([`${prefix}${mapped}`, val])
      commentDrafts.delete(k)
    }
  }
  for (const [nk, val] of wtDrafts) {
    commentDrafts.set(nk, val)
  }
  if (wtDrafts.length > 0) persistDraftsSoon()

  if (mentionState && !mentionState.targetKey.startsWith('img:') && mentionState.targetKey !== 'global') {
    const mappedTarget = idMap.get(mentionState.targetKey)
    if (mappedTarget) mentionState.targetKey = mappedTarget
    else closeMentionPopover()
  }

  for (const c of comments) {
    if (c.hunkId) {
      c.hunkId = idMap.get(c.hunkId)
    }
  }

  if (focusedHunkId) {
    const mappedFocus = idMap.get(focusedHunkId)
    if (mappedFocus) {
      focusedHunkId = mappedFocus
    } else if (nextDoc.hunks.length > 0) {
      const prevIdx = prevDoc.hunks.findIndex((h) => h.hunkId === focusedHunkId)
      const slotIdx = prevIdx >= 0 ? Math.min(prevIdx, nextDoc.hunks.length - 1) : 0
      focusedHunkId = nextDoc.hunks[slotIdx]?.hunkId ?? nextDoc.hunks[0].hunkId
    } else {
      focusedHunkId = null
    }
  }

  // Carry over already-resolved pdfPageHint by content identity onto nextDoc.hunks
  const prevByNewId = new Map<string, ReviewHunk>()
  for (const ph of prevDoc.hunks) {
    const nid = idMap.get(ph.hunkId)
    if (nid) prevByNewId.set(nid, ph)
  }
  for (const nh of nextDoc.hunks) {
    if (!nh.pdfPageHint) {
      const matchedPrev = prevByNewId.get(nh.hunkId)
      if (matchedPrev?.pdfPageHint) nh.pdfPageHint = matchedPrev.pdfPageHint
    }
  }
}

function applyCommentDrafts(doc: ReviewDocument): void {
  if (!doc.worktreePath) return
  reconcileClientHunkIds(currentDoc, doc)
  for (const h of doc.hunks) {
    const key = draftKey(doc.worktreePath, h.hunkId)
    if (commentDrafts.has(key)) {
      h.draftComment = commentDrafts.get(key) ?? ''
    } else if (h.draftComment) {
      commentDrafts.set(key, h.draftComment)
    }
  }
}

async function hydrateCommentDrafts(): Promise<void> {
  try {
    const raw = await orca.storage.get(DRAFTS_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string' && v.length > 0 && !commentDrafts.has(k)) {
          commentDrafts.set(k, v)
        }
      }
    }
  } catch {
    // Ignore storage unavailability; in-memory drafts still work.
  }
}

function persistDraftsSoon(): void {
  if (draftSaveTimer !== null) window.clearTimeout(draftSaveTimer)
  draftSaveTimer = window.setTimeout(() => {
    draftSaveTimer = null
    // Persist drafts in plugin storage instead of dirtying Orca's `.revise-review.json`
    // editor buffer, so background worker writes never trigger unsaved-file conflicts.
    const payload: Record<string, string> = {}
    for (const [k, v] of commentDrafts.entries()) {
      if (v.length > 0) payload[k] = v
    }
    void orca.storage.set(DRAFTS_STORAGE_KEY, payload).catch(() => {})
  }, 350)
}

/* ----------------------------------------------------------- @Bot mentions */

async function ensureBotsLoaded(force = false): Promise<void> {
  if ((botsLoaded && !force) || botsLoading) return
  botsLoading = true
  try {
    const wt = currentDoc?.worktreePath
    const res = await orca.plugin.request('studio.listBots', wt ? { worktreePath: wt } : {})
    if (res.ok) {
      const prevLocale = uiLocale()
      const prevAi = resolvedAiEngine
      availableBots = res.bots || []
      selfBotId = res.selfBotId ?? null
      if (res.language) languageSetting = res.language
      if (res.resolvedAiEngine) resolvedAiEngine = res.resolvedAiEngine
      botsLoaded = true
      if (uiLocale() !== prevLocale || resolvedAiEngine !== prevAi) {
        requestBackgroundRender()
      }
      if (mentionState) {
        const ta = findMentionTextarea(mentionState.targetKey)
        if (ta) renderMentionPopover(ta)
      }
      for (const hid of openComposerIds) {
        const h = currentDoc?.hunks.find((x) => x.hunkId === hid)
        if (h) updateMentionChips(hid, h.draftComment)
      }
      for (const imgId of openImageComposerIds) {
        const draft = imageCommentDrafts.get(imgId) ?? currentDoc?.imageChanges?.find((im) => im.imageId === imgId)?.draftComment ?? ''
        updateMentionChips(`img:${imgId}`, draft)
      }
      updateMentionChips('global', globalInstructionDraft)
    }
  } catch {
    // Non-fatal: mention menu will retry on next open
  } finally {
    botsLoading = false
  }
}

function getCollaboratorBots(): AvailableBot[] {
  return availableBots.filter((b) => b.id !== selfBotId)
}

function filterMentionBots(query: string): AvailableBot[] {
  const q = query.trim().toLowerCase()
  const list = getCollaboratorBots()
  if (!q) return list
  return list.filter(
    (b) =>
      b.name.toLowerCase().includes(q) ||
      (b.serverName || '').toLowerCase().includes(q) ||
      (b.serverOn || '').toLowerCase().includes(q) ||
      (b.agent || '').toLowerCase().includes(q) ||
      (b.specialty || '').toLowerCase().includes(q)
  )
}

function findMentionedBotsInText(text: string): AvailableBot[] {
  if (!text || !text.includes('@')) return []
  const candidates = [...getCollaboratorBots()].sort((a, b) => b.name.length - a.name.length)
  const lower = text.toLowerCase()
  const found: { bot: AvailableBot; index: number }[] = []
  const occupied: [number, number][] = []
  for (const bot of candidates) {
    const needle = `@${bot.name}`.toLowerCase()
    let from = 0
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from)
      if (idx === -1) break
      const end = idx + needle.length
      const prevChar = idx > 0 ? text[idx - 1] : ''
      const prevOk = !prevChar || !/[A-Za-z0-9_.-]/.test(prevChar)
      const overlaps = occupied.some(([s, e]) => idx < e && end > s)
      if (prevOk && !overlaps) {
        occupied.push([idx, end])
        found.push({ bot, index: idx })
        break
      }
      from = idx + 1
    }
  }
  found.sort((a, b) => a.index - b.index)
  return found.map((x) => x.bot)
}

function renderMentionChipsHtml(text: string): string {
  const mentioned = findMentionedBotsInText(text)
  if (mentioned.length === 0) return ''
  return (
    `<span>将联动咨询</span>` +
    mentioned
      .map((b) => {
        const host = b.serverName || b.serverOn || '本机'
        return `<span class="mention-chip">@${escapeHtml(b.name)}<span class="mention-chip-host">${escapeHtml(host)}</span></span>`
      })
      .join('')
  )
}

function updateMentionChips(hunkId: string, text: string): void {
  const host = document.querySelector(`[data-mention-chips="${CSS.escape(hunkId)}"]`) as HTMLElement | null
  if (!host) return
  const html = renderMentionChipsHtml(text)
  host.innerHTML = html
  host.hidden = !html
}

function closeMentionPopover(): void {
  mentionState = null
  if (mentionPopoverEl) mentionPopoverEl.hidden = true
}

function positionMentionPopover(ta: HTMLTextAreaElement): void {
  if (!mentionPopoverEl) return
  const r = ta.getBoundingClientRect()
  const popW = Math.min(340, window.innerWidth - 24)
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, r.left))
  const spaceBelow = window.innerHeight - r.bottom - 12
  mentionPopoverEl.style.left = `${left}px`
  if (spaceBelow < 180 && r.top > 200) {
    mentionPopoverEl.style.top = 'auto'
    mentionPopoverEl.style.bottom = `${window.innerHeight - r.top + 6}px`
  } else {
    mentionPopoverEl.style.bottom = 'auto'
    mentionPopoverEl.style.top = `${r.bottom + 6}px`
  }
}

function renderMentionPopover(ta: HTMLTextAreaElement): void {
  if (!mentionPopoverEl || !mentionState) return
  const matches = filterMentionBots(mentionState.query)
  if (matches.length > 0) {
    mentionState.activeIdx = Math.max(0, Math.min(matches.length - 1, mentionState.activeIdx))
  } else {
    mentionState.activeIdx = 0
  }

  let body = ''
  if (botsLoading && !botsLoaded) {
    body = `<div class="mention-empty">正在读取可用 Bot…</div>`
  } else if (matches.length === 0) {
    body = `<div class="mention-empty">${
      getCollaboratorBots().length === 0 ? '当前没有其他可联系的 Bot' : '没有匹配的 Bot'
    }</div>`
  } else {
    body = matches
      .map((b, idx) => {
        const host = b.serverName || b.serverOn || '本机'
        const desc = (b.specialty || '').replace(/\s+/g, ' ').trim()
        return (
          `<button type="button" class="mention-item${idx === mentionState!.activeIdx ? ' active' : ''}" ` +
          `role="option" aria-selected="${idx === mentionState!.activeIdx}" data-mention-bot="${escapeHtml(b.id)}" data-mention-idx="${idx}">` +
          `<div class="mention-item-top">` +
          `<span class="mention-item-name">@${escapeHtml(b.name)}</span>` +
          `<span class="mention-item-tag">${escapeHtml(host)}</span>` +
          (b.agent ? `<span class="mention-item-tag">${escapeHtml(b.agent)}</span>` : '') +
          (b.paused ? `<span class="mention-item-tag paused">已暂停</span>` : '') +
          `</div>` +
          (desc ? `<div class="mention-item-desc">${escapeHtml(desc)}</div>` : '') +
          `</button>`
        )
      })
      .join('')
  }

  mentionPopoverEl.innerHTML =
    `<div class="mention-head">选择要联动咨询的 Bot（↑↓ 选择，Enter 插入）</div>` + body
  positionMentionPopover(ta)
  mentionPopoverEl.hidden = false
}

function detectMentionTrigger(ta: HTMLTextAreaElement): { startOffset: number; query: string } | null {
  const caret = ta.selectionStart ?? 0
  const before = ta.value.slice(0, caret)
  const atIdx = before.lastIndexOf('@')
  if (atIdx === -1) return null
  if (atIdx > 0 && /[A-Za-z0-9_.-]/.test(before[atIdx - 1])) return null
  const query = before.slice(atIdx + 1)
  if (query.length > 32 || /\s/.test(query)) return null
  return { startOffset: atIdx, query }
}

function getMentionTargetKey(ta: HTMLTextAreaElement): string | null {
  if (ta.dataset.commentInput) return ta.dataset.commentInput
  if (ta.dataset.imgCommentInput) return `img:${ta.dataset.imgCommentInput}`
  if (ta.hasAttribute('data-global-input')) return 'global'
  return null
}

function findMentionTextarea(targetKey: string): HTMLTextAreaElement | null {
  if (targetKey === 'global') {
    return document.querySelector('textarea[data-global-input]') as HTMLTextAreaElement | null
  }
  if (targetKey.startsWith('img:')) {
    const imgId = targetKey.slice(4)
    return document.querySelector(
      `textarea[data-img-comment-input="${CSS.escape(imgId)}"]`
    ) as HTMLTextAreaElement | null
  }
  return document.querySelector(
    `textarea[data-comment-input="${CSS.escape(targetKey)}"]`
  ) as HTMLTextAreaElement | null
}

function persistMentionTargetValue(targetKey: string, nextVal: string): void {
  if (!currentDoc) return
  if (targetKey === 'global') {
    globalInstructionDraft = nextVal
    return
  }
  if (targetKey.startsWith('img:')) {
    imageCommentDrafts.set(targetKey.slice(4), nextVal)
    return
  }
  const hunk = currentDoc.hunks.find((h) => h.hunkId === targetKey)
  if (hunk) {
    hunk.draftComment = nextVal
    commentDrafts.set(draftKey(currentDoc.worktreePath, targetKey), nextVal)
    persistDraftsSoon()
  }
}

function syncMentionForTextarea(ta: HTMLTextAreaElement): void {
  const targetKey = getMentionTargetKey(ta)
  if (!targetKey) return
  const trig = detectMentionTrigger(ta)
  if (!trig) {
    if (mentionState?.targetKey === targetKey) closeMentionPopover()
    return
  }
  const sameQuery =
    mentionState?.targetKey === targetKey &&
    mentionState.startOffset === trig.startOffset &&
    mentionState.query === trig.query
  mentionState = {
    targetKey,
    startOffset: trig.startOffset,
    query: trig.query,
    activeIdx: sameQuery ? mentionState!.activeIdx : 0
  }
  if (!botsLoaded) void ensureBotsLoaded()
  renderMentionPopover(ta)
}

function applyMentionSelection(bot: AvailableBot): void {
  if (!mentionState || !currentDoc) return
  const { targetKey, startOffset } = mentionState
  const ta = findMentionTextarea(targetKey)
  if (!ta) {
    closeMentionPopover()
    return
  }
  const caret = ta.selectionStart ?? ta.value.length
  const insert = `@${bot.name} `
  const nextVal = ta.value.slice(0, startOffset) + insert + ta.value.slice(caret)
  const nextCaret = startOffset + insert.length
  ta.value = nextVal
  ta.focus({ preventScroll: true })
  ta.setSelectionRange(nextCaret, nextCaret)
  persistMentionTargetValue(targetKey, nextVal)
  updateMentionChips(targetKey, nextVal)
  closeMentionPopover()
}

function handleMentionKeydown(ev: KeyboardEvent, target: HTMLTextAreaElement, targetKey: string): boolean {
  if (mentionState?.targetKey !== targetKey || !mentionPopoverEl || mentionPopoverEl.hidden || ev.isComposing) {
    return false
  }
  const matches = filterMentionBots(mentionState.query)
  if (ev.key === 'ArrowDown' && matches.length > 0) {
    ev.preventDefault()
    mentionState.activeIdx = (mentionState.activeIdx + 1) % matches.length
    renderMentionPopover(target)
    return true
  }
  if (ev.key === 'ArrowUp' && matches.length > 0) {
    ev.preventDefault()
    mentionState.activeIdx = (mentionState.activeIdx - 1 + matches.length) % matches.length
    renderMentionPopover(target)
    return true
  }
  if ((ev.key === 'Enter' || ev.key === 'Tab') && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && matches.length > 0) {
    ev.preventDefault()
    applyMentionSelection(matches[mentionState.activeIdx] ?? matches[0])
    return true
  }
  if (ev.key === 'Escape') {
    ev.preventDefault()
    closeMentionPopover()
    return true
  }
  return false
}

/* ------------------------------------------------------------- PDF syncing */

/**
 * Prioritized search snippets so the PDF jump lands on the edited sentence,
 * not on the unchanged opening of a long paragraph.
 */
function buildHunkSearchSnippets(hunk: ReviewHunk): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (s: string) => {
    const clean = s.replace(/\s+/g, ' ').trim()
    if (clean.length >= 16 && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  const addRuns: string[] = []
  const delRuns: string[] = []
  for (const seg of hunk.wordDiff) {
    const t = seg.text.trim()
    if (seg.kind === 'add' && t.length >= 18) addRuns.push(t)
    if (seg.kind === 'del' && t.length >= 18) delRuns.push(t)
  }
  if (pdfKind === 'original') {
    // The original PDF only contains the old text
    delRuns.sort((a, b) => b.length - a.length)
    for (const r of delRuns.slice(0, 3)) push(r)
    push(hunk.oldText)
    push(hunk.contextBefore)
    push(hunk.contextAfter)
    return out.slice(0, 10)
  }
  addRuns.sort((a, b) => b.length - a.length)
  for (const r of addRuns.slice(0, 3)) push(r)

  const firstEditIdx = hunk.wordDiff.findIndex((s) => s.kind !== 'equal')
  if (firstEditIdx >= 0) {
    let localNew = ''
    const start = Math.max(0, firstEditIdx - 1)
    for (let i = start; i <= Math.min(hunk.wordDiff.length - 1, firstEditIdx + 3); i++) {
      const s = hunk.wordDiff[i]
      if (s.kind !== 'del') localNew += i === start ? s.text.slice(-90) : s.text
    }
    push(localNew)
  }
  if (pdfKind === 'diff') {
    delRuns.sort((a, b) => b.length - a.length)
    for (const r of delRuns.slice(0, 2)) push(r)
  }
  push(hunk.newText)
  push(hunk.oldText)
  push(hunk.contextBefore)
  push(hunk.contextAfter)
  return out.slice(0, 10)
}

async function ensurePdfLoaded(forceReload = false): Promise<void> {
  if (!pdfViewer || paneMode === 'review-only') return
  if (forceReload) pdfMatchCache.clear()
  if (pdfKind === 'original' && !currentDoc?.originalPdfPath) {
    pdfViewer.setCommentMarks([], null)
    if (!originalBuilding) await requestOriginalPdf(false)
    return
  }
  await pdfViewer.loadDocument(getActivePdfPath(), forceReload)
  await applyCommentMarks()
}

async function syncHunkToPdf(
  hunk: ReviewHunk,
  opts: { forceReveal?: boolean; forceJump?: boolean; showMissingToast?: boolean } = {}
): Promise<void> {
  const { forceReveal = false, forceJump = false, showMissingToast = false } = opts

  if (paneMode === 'review-only') {
    if (!forceReveal) return
    setPaneMode('split')
  }
  if (!pdfAutoFollow && !forceJump) return

  const pdfPath = getActivePdfPath()
  if (!pdfPath) {
    if (pdfKind === 'original') {
      void ensurePdfLoaded(false)
      return
    }
    if (showMissingToast) showToast('还没有 PDF，先点顶栏的「编译 PDF」。')
    return
  }

  pdfSyncing = true
  dividerSyncBtnEl?.classList.add('syncing')
  try {
    const loadPromise = ensurePdfLoaded(false)
    const cacheKey = pdfMatchKeyForHunk(pdfPath, pdfKind, hunk)
    const snippets = buildHunkSearchSnippets(hunk)
    let match = pdfMatchCache.get(cacheKey)
    if (!match && snippets.length > 0) {
      try {
        const found = await orca.plugin.request('studio.pdfFindText', { pdfPath, snippets })
        if (found.ok && found.page) {
          match = { page: found.page, rects: found.rects || [] }
          pdfMatchCache.set(cacheKey, match)
          hunk.pdfPageHint = found.page
        }
      } catch {
        // Fall through to client-side PDF.js text search
      }
    }
    await loadPromise
    if (!match && snippets.length > 0 && pdfViewer) {
      // Zero-PyMuPDF fallback: search directly inside loaded PDF.js text layers
      const clientPage = await pdfViewer.findTextPageClient(snippets)
      if (clientPage) {
        match = { page: clientPage, rects: [] }
        pdfMatchCache.set(cacheKey, match)
        hunk.pdfPageHint = clientPage
      }
    }
    if (match) {
      pdfViewer?.scrollToAndHighlight(match.page, match.rects)
    } else if (hunk.pdfPageHint && hunk.pdfPageHint >= 1) {
      pdfViewer?.scrollToAndHighlight(hunk.pdfPageHint, [])
    } else if (showMissingToast) {
      showToast(
        L(
          `在 PDF 里没找到 ${hunk.hunkId} 的位置，这处改动可能在注释或宏定义里。`,
          `Could not locate ${hunk.hunkId} in the PDF (it may be inside comments or macros).`
        )
      )
    }
  } finally {
    pdfSyncing = false
    dividerSyncBtnEl?.classList.remove('syncing')
  }
}

/* ----------------------------------------------------------------- focus */

/** Move the focus ring without rebuilding the stream (keeps text selection and caret). */
function setFocusedHunk(
  hunkId: string,
  opts: { scroll?: boolean; sync?: 'auto' | 'force' | false } = {}
): void {
  if (!currentDoc) return
  const hunk = currentDoc.hunks.find((h) => h.hunkId === hunkId)
  if (!hunk) return
  focusedHunkId = hunkId
  let card = document.querySelector(`[data-hunk-card="${CSS.escape(hunkId)}"]`) as HTMLElement | null
  if (!card && streamViewMode === 'cards') {
    const vis = filterHunks(currentDoc)
    const visIdx = vis.findIndex((h) => h.hunkId === hunkId)
    if (visIdx >= renderedCardsLimit) {
      renderedCardsLimit = Math.min(
        vis.length,
        Math.ceil((visIdx + 1) / CARD_WINDOW_STEP) * CARD_WINDOW_STEP
      )
      render()
      card = document.querySelector(`[data-hunk-card="${CSS.escape(hunkId)}"]`) as HTMLElement | null
    }
  }
  document.querySelectorAll('.hunk-card.focused').forEach((el) => el.classList.remove('focused'))
  card?.classList.add('focused')
  if (opts.scroll && card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  if (opts.sync === 'force') {
    void syncHunkToPdf(hunk, { forceReveal: true, forceJump: true, showMissingToast: true })
  } else if (opts.sync === 'auto') {
    void syncHunkToPdf(hunk)
  }
}

function focusNextPending(afterHunkId: string): void {
  if (!currentDoc) return
  const vis = filterHunks(currentDoc)
  const idx = vis.findIndex((h) => h.hunkId === afterHunkId)
  const next =
    vis.slice(idx + 1).find((h) => h.status === 'pending') ??
    vis.slice(0, Math.max(0, idx)).find((h) => h.status === 'pending')
  if (next) setFocusedHunk(next.hunkId, { scroll: true, sync: 'auto' })
}

/* ------------------------------------------------------------------ shell */

function mountShell(root: HTMLElement): void {
  if (shellMounted) return
  shellMounted = true

  root.innerHTML = `
    <header id="topbar-host" class="topbar"></header>
    <div id="compare-bar-host" class="compare-bar" hidden></div>
    <div id="timeline-bar-host" class="timeline-bar" hidden></div>
    <div id="studio-banner-host" class="studio-banners" hidden></div>
    <div id="notes-drawer-host"></div>
    <div id="workspace" class="workspace">
      <button id="edge-restore-left" class="edge-restore-tab left hidden" data-action="restore-split" title="展开审阅栏（也可以向右拖）">
        ${icon('chevronRight', 14)}<span class="tab-label">审阅</span>
      </button>
      <main id="review-pane" class="review-pane">
        <div id="review-stream-host" class="review-stream"></div>
        <div id="global-bar-host" class="global-bar-host" hidden></div>
      </main>
      <div id="split-resizer" class="split-resizer" title="拖动调整宽度，拖到边缘可收起一侧，双击恢复均分">
        <button id="divider-sync-btn" class="divider-sync-btn" data-action="sync-to-pdf" aria-label="在 PDF 中定位当前改动" title="在 PDF 中定位当前改动（P）">
          ${icon('arrowRight', 13)}
        </button>
      </div>
      <aside id="pdf-pane" class="pdf-pane">
        <div id="pdf-status-bar" class="pdf-status-bar" hidden></div>
        <div id="pdf-scroll-host" class="pdf-scroll-container"></div>
        <div id="pdf-floating-bar" class="pdf-floating-bar"></div>
      </aside>
      <button id="edge-restore-right" class="edge-restore-tab right hidden" data-action="restore-split" title="展开 PDF（也可以向左拖）">
        ${icon('chevronLeft', 14)}<span class="tab-label">PDF</span>
      </button>
      <div id="snap-hint-pill" class="snap-hint-pill"></div>
    </div>
    <div id="comment-popover" class="popover cmt-popover" role="dialog" aria-label="批注" hidden></div>
    <div id="mention-popover" class="popover mention-popover" role="listbox" aria-label="选择要联系的 Bot" hidden></div>
    <div id="compare-popover" class="popover compare-popover" role="menu" aria-label="切换对比版本" hidden></div>
    <div id="sync-modal-host" class="sync-modal-backdrop" hidden></div>
    <div id="changelog-modal-host" class="sync-modal-backdrop" hidden></div>
    <div id="round-modal-host" class="sync-modal-backdrop" hidden></div>
    <div id="dialog-modal-host" class="sync-modal-backdrop dialog-modal-backdrop" hidden></div>
    <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
    <div id="shortcuts-popover" class="popover" role="dialog" aria-label="快捷键" hidden>
      <dl class="shortcut-list">
        <dt><span class="kbd">J</span><span class="kbd">K</span></dt><dd>下一处 / 上一处</dd>
        <dt><span class="kbd">A</span></dt><dd>采纳，并跳到下一处未处理</dd>
        <dt><span class="kbd">R</span></dt><dd>撤回这处修改</dd>
        <dt><span class="kbd">C</span></dt><dd>写修改意见</dd>
        <dt><span class="kbd">E</span></dt><dd>直接编辑修订稿（左右对照）</dd>
        <dt><span class="kbd">⌘</span><span class="kbd">↵</span></dt><dd>发送意见</dd>
        <dt><span class="kbd">P</span></dt><dd>在 PDF 中定位</dd>
        <dt><span class="kbd">G</span></dt><dd>唤出 / 收起 AI 整篇指令栏</dd>
        <dt><span class="kbd">Esc</span></dt><dd>收起输入框或弹层</dd>
      </dl>
    </div>
  `

  topbarHostEl = document.getElementById('topbar-host')
  compareBarHostEl = document.getElementById('compare-bar-host')
  timelineBarHostEl = document.getElementById('timeline-bar-host')
  studioBannerHostEl = document.getElementById('studio-banner-host')
  notesDrawerHostEl = document.getElementById('notes-drawer-host')
  workspaceEl = document.getElementById('workspace')
  reviewPaneEl = document.getElementById('review-pane')
  reviewStreamHostEl = document.getElementById('review-stream-host')
  globalBarHostEl = document.getElementById('global-bar-host')
  syncModalHostEl = document.getElementById('sync-modal-host')
  changelogModalHostEl = document.getElementById('changelog-modal-host')
  roundModalHostEl = document.getElementById('round-modal-host')
  dialogModalHostEl = document.getElementById('dialog-modal-host')

  dialogModalHostEl?.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const target = ev.target as HTMLElement | null
    if (!target) return
    if (target === dialogModalHostEl || target.closest('[data-dialog-cancel]')) {
      closeActiveDialog(false)
      return
    }
    if (target.closest('[data-dialog-confirm]')) {
      closeActiveDialog(true)
    }
  })
  dialogModalHostEl?.addEventListener('input', (ev) => {
    const target = ev.target as HTMLInputElement | null
    if (target instanceof HTMLInputElement && target.hasAttribute('data-dialog-prompt-input') && activeDialog?.kind === 'prompt') {
      activeDialog.value = target.value
    }
  })
  comparePopoverEl = document.getElementById('compare-popover')
  splitResizerEl = document.getElementById('split-resizer')
  dividerSyncBtnEl = document.getElementById('divider-sync-btn') as HTMLButtonElement | null
  pdfPaneEl = document.getElementById('pdf-pane')
  pdfStatusBarEl = document.getElementById('pdf-status-bar')
  pdfScrollHostEl = document.getElementById('pdf-scroll-host')
  pdfFloatingBarEl = document.getElementById('pdf-floating-bar')
  edgeRestoreLeftEl = document.getElementById('edge-restore-left') as HTMLButtonElement | null
  edgeRestoreRightEl = document.getElementById('edge-restore-right') as HTMLButtonElement | null
  snapHintPillEl = document.getElementById('snap-hint-pill')
  toastEl = document.getElementById('toast')
  shortcutsPopoverEl = document.getElementById('shortcuts-popover')
  commentPopoverEl = document.getElementById('comment-popover')
  mentionPopoverEl = document.getElementById('mention-popover')

  mentionPopoverEl?.addEventListener('mousedown', (ev) => {
    const target = ev.target as HTMLElement | null
    const btn = target?.closest('[data-mention-bot]') as HTMLElement | null
    if (!btn?.dataset.mentionBot) return
    ev.preventDefault()
    const bot = availableBots.find((b) => b.id === btn.dataset.mentionBot)
    if (bot) applyMentionSelection(bot)
  })
  mentionPopoverEl?.addEventListener('mousemove', (ev) => {
    const target = ev.target as HTMLElement | null
    const btn = target?.closest('[data-mention-idx]') as HTMLElement | null
    if (!btn || !mentionState) return
    const idx = Number(btn.dataset.mentionIdx)
    if (Number.isFinite(idx) && idx !== mentionState.activeIdx) {
      mentionState.activeIdx = idx
      mentionPopoverEl?.querySelectorAll('.mention-item').forEach((el, i) => {
        el.classList.toggle('active', i === idx)
        el.setAttribute('aria-selected', String(i === idx))
      })
    }
  })
  reviewPaneEl?.addEventListener(
    'scroll',
    () => {
      lastReviewScrollAt = Date.now()
      if (mentionState) closeMentionPopover()
    },
    { passive: true }
  )

  if (pdfScrollHostEl) {
    pdfViewer = new ContinuousPdfViewer(pdfScrollHostEl, {
      onStateChange: (st) => {
        pdfCurrentPage = st.currentPage
        pdfPageCount = st.pageCount
        pdfZoom = st.zoom
        pdfLoading = st.loading
        renderPdfFloatingBar()
      }
    })
    pdfViewer.setWarmTint(pdfWarmTint)
  }

  setupResizer()
  setupGlobalPillDrag()
  window.addEventListener('resize', () => positionGlobalPill())
  applyPaneLayout()
  renderPdfFloatingBar()
}

function setPaneMode(mode: PaneMode): void {
  paneMode = mode
  applyPaneLayout()
  renderTopbar()
  if (mode !== 'review-only') {
    pdfViewer?.handlePaneRevealed()
    void ensurePdfLoaded(false)
  }
}

function applyPaneLayout(): void {
  if (!reviewPaneEl || !pdfPaneEl || !splitResizerEl) return
  const showReview = paneMode !== 'pdf-only'
  const showPdf = paneMode !== 'review-only'
  reviewPaneEl.classList.toggle('hidden', !showReview)
  reviewPaneEl.classList.toggle('full-width', paneMode === 'review-only')
  reviewPaneEl.style.flex = paneMode === 'split' ? `0 0 ${splitPercent}%` : ''
  pdfPaneEl.classList.toggle('hidden', !showPdf)
  pdfPaneEl.classList.toggle('full-width', paneMode === 'pdf-only')
  pdfPaneEl.style.flex = paneMode === 'split' ? '1 1 auto' : ''
  splitResizerEl.classList.toggle('hidden', paneMode !== 'split')
  edgeRestoreLeftEl?.classList.toggle('hidden', paneMode !== 'pdf-only')
  edgeRestoreRightEl?.classList.toggle('hidden', paneMode !== 'review-only')
  positionGlobalPill()
}

function setupGlobalPillDrag(): void {
  if (!globalBarHostEl) return
  let dragging = false
  let moved = false
  let startX = 0
  let startY = 0
  let origLeft = 0
  let origTop = 0

  const onMove = (ev: PointerEvent) => {
    if (!dragging || !globalBarHostEl) return
    const dx = ev.clientX - startX
    const dy = ev.clientY - startY
    if (!moved && Math.hypot(dx, dy) < 5) return
    if (!moved) {
      moved = true
      globalBarHostEl.classList.add('dragging')
      document.body.style.userSelect = 'none'
    }
    const rect = globalBarHostEl.getBoundingClientRect()
    const maxX = Math.max(10, window.innerWidth - rect.width - 10)
    const maxY = Math.max(54, window.innerHeight - rect.height - 10)
    const nextX = Math.max(10, Math.min(maxX, Math.round(origLeft + dx)))
    const nextY = Math.max(54, Math.min(maxY, Math.round(origTop + dy)))
    globalBarHostEl.style.left = `${nextX}px`
    globalBarHostEl.style.top = `${nextY}px`
    globalBarHostEl.style.right = 'auto'
    globalBarHostEl.style.bottom = 'auto'
    globalPillPos = { x: nextX, y: nextY }
  }

  const onEnd = () => {
    if (!dragging) return
    dragging = false
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onEnd)
    window.removeEventListener('pointercancel', onEnd)
    globalBarHostEl?.classList.remove('dragging')
    document.body.style.userSelect = ''
    if (moved) {
      suppressGlobalPillClickUntil = Date.now() + 260
      saveGlobalBarPrefs()
    }
    moved = false
  }

  globalBarHostEl.addEventListener('pointerdown', (ev) => {
    if (!globalBarHostEl || !globalBarHostEl.classList.contains('collapsed-pill')) return
    if (ev.button !== 0) return
    const target = ev.target as HTMLElement | null
    if (!target || target.closest('[data-action="dismiss-global-bar"]')) return
    if (!target.closest('.global-pill-dock')) return
    const rect = globalBarHostEl.getBoundingClientRect()
    dragging = true
    moved = false
    startX = ev.clientX
    startY = ev.clientY
    origLeft = rect.left
    origTop = rect.top
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  })
}

function positionGlobalPill(): void {
  if (!globalBarHostEl || globalBarHostEl.hidden || !globalBarHostEl.classList.contains('collapsed-pill')) return
  if (paneMode === 'pdf-only') {
    globalBarHostEl.style.visibility = 'hidden'
    return
  }
  globalBarHostEl.style.visibility = ''
  const pillRect = globalBarHostEl.getBoundingClientRect()
  const w = pillRect.width || 160
  const h = pillRect.height || 32
  let x: number
  let y: number
  if (globalPillPos) {
    x = globalPillPos.x
    y = globalPillPos.y
  } else {
    const paneRect = reviewPaneEl?.getBoundingClientRect()
    if (paneRect && paneRect.width > 0 && paneRect.height > 0) {
      x = paneRect.right - w - 18
      y = paneRect.bottom - h - 14
    } else {
      x = window.innerWidth - w - 20
      y = window.innerHeight - h - 18
    }
  }
  const maxX = Math.max(10, window.innerWidth - w - 10)
  const maxY = Math.max(54, window.innerHeight - h - 10)
  globalBarHostEl.style.left = `${Math.max(10, Math.min(maxX, Math.round(x)))}px`
  globalBarHostEl.style.top = `${Math.max(54, Math.min(maxY, Math.round(y)))}px`
  globalBarHostEl.style.right = 'auto'
  globalBarHostEl.style.bottom = 'auto'
}

function setupResizer(): void {
  if (!workspaceEl || !splitResizerEl) return
  let dragging = false
  let pendingSnap: 'hide-left' | 'hide-right' | null = null
  let lastValidSplit = splitPercent

  const showSnapHint = (text: string | null) => {
    if (!snapHintPillEl) return
    snapHintPillEl.textContent = text ?? ''
    snapHintPillEl.classList.toggle('visible', Boolean(text))
    splitResizerEl?.classList.toggle('snap-warning', Boolean(text))
  }

  const beginDrag = () => {
    dragging = true
    pendingSnap = null
    lastValidSplit = splitPercent
    splitResizerEl?.classList.add('dragging')
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
  }

  splitResizerEl.addEventListener('mousedown', (ev) => {
    if ((ev.target as HTMLElement | null)?.closest('#divider-sync-btn')) return
    ev.preventDefault()
    beginDrag()
  })

  splitResizerEl.addEventListener('dblclick', (ev) => {
    if ((ev.target as HTMLElement | null)?.closest('#divider-sync-btn')) return
    splitPercent = 50
    setPaneMode('split')
  })

  const startEdgePull = (side: 'left' | 'right', ev: MouseEvent) => {
    const startX = ev.clientX
    let moved = false
    const onMove = (m: MouseEvent) => {
      if (moved || Math.abs(m.clientX - startX) < 10) return
      moved = true
      splitPercent = side === 'left' ? 24 : 76
      setPaneMode('split')
      beginDrag()
      lastValidSplit = 52
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  edgeRestoreLeftEl?.addEventListener('mousedown', (ev) => startEdgePull('left', ev))
  edgeRestoreRightEl?.addEventListener('mousedown', (ev) => startEdgePull('right', ev))

  window.addEventListener('mousemove', (ev) => {
    if (!dragging || !workspaceEl || !reviewPaneEl) return
    const rect = workspaceEl.getBoundingClientRect()
    if (rect.width <= 0) return
    const offsetX = ev.clientX - rect.left
    const rawPct = (offsetX / rect.width) * 100
    if (rawPct < 13 || offsetX < 105) {
      pendingSnap = 'hide-left'
      reviewPaneEl.style.flex = '0 0 12%'
      showSnapHint('松开后收起审阅栏')
    } else if (rawPct > 87 || rect.width - offsetX < 105) {
      pendingSnap = 'hide-right'
      reviewPaneEl.style.flex = '0 0 88%'
      showSnapHint('松开后收起 PDF')
    } else {
      pendingSnap = null
      showSnapHint(null)
      splitPercent = Math.max(14, Math.min(86, Math.round(rawPct * 10) / 10))
      lastValidSplit = splitPercent
      reviewPaneEl.style.flex = `0 0 ${splitPercent}%`
    }
  })

  window.addEventListener('mouseup', () => {
    if (!dragging) return
    dragging = false
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
    splitResizerEl?.classList.remove('dragging')
    showSnapHint(null)
    if (pendingSnap) {
      splitPercent = Math.max(25, Math.min(75, lastValidSplit))
      setPaneMode(pendingSnap === 'hide-left' ? 'pdf-only' : 'review-only')
    } else {
      pdfViewer?.handlePaneRevealed()
    }
    positionGlobalPill()
    pendingSnap = null
  })
}

function renderPdfFloatingBar(): void {
  if (!pdfFloatingBarEl) return
  const loc = uiLocale()
  const zoomPct = Math.round(pdfZoom * 100)
  const origLabel = currentDoc?.isLiveCloudBaseline
    ? L('云端原稿', 'Cloud')
    : t(loc, 'ed.pdfOriginal')
  const origTitle = currentDoc?.isLiveCloudBaseline
    ? L('由当前云端实时原稿编译的 PDF（点此自动同步最新云端内容）', 'Compiled directly from the Live Cloud manuscript')
    : L('改动之前的原稿', 'Baseline manuscript PDF')
  pdfFloatingBarEl.innerHTML = [
    `<div class="seg text" role="group" aria-label="PDF">`,
    `<button class="seg-btn ${pdfKind === 'original' ? 'active' : ''}" data-pdf-kind="original" title="${origTitle}">${origLabel}</button>`,
    `<button class="seg-btn ${pdfKind === 'diff' ? 'active' : ''}" data-pdf-kind="diff" title="${L('带修订标记的对比 PDF', 'Red/blue latexdiff PDF')}">${t(loc, 'ed.pdfDiff')}</button>`,
    `<button class="seg-btn ${pdfKind === 'clean' ? 'active' : ''}" data-pdf-kind="clean" title="${L('修改后的干净 PDF', 'Clean compiled PDF')}">${t(loc, 'ed.pdfClean')}</button>`,
    `</div><span class="tool-sep"></span>`,
    iconBtn('chevronUp', L('上一页', 'Previous page'), 'data-action="pdf-prev"', { disabled: pdfCurrentPage <= 1 || pdfLoading }),
    `<span class="pdf-page-num">${pdfPageCount > 0 ? `${pdfCurrentPage} / ${pdfPageCount}` : '–'}</span>`,
    iconBtn('chevronDown', L('下一页', 'Next page'), 'data-action="pdf-next"', {
      disabled: pdfCurrentPage >= pdfPageCount || pdfLoading
    }),
    `<span class="tool-sep"></span>`,
    iconBtn('minus', L('缩小', 'Zoom out'), 'data-action="pdf-zoom-out"'),
    `<button class="pdf-zoom-num" data-action="pdf-zoom-reset" title="${L('恢复适应宽度', 'Reset zoom')}">${zoomPct}%</button>`,
    iconBtn('plus', L('放大', 'Zoom in'), 'data-action="pdf-zoom-in"'),
    `<span class="tool-sep"></span>`,
    iconBtn('link', pdfAutoFollow ? L('跟随左侧：开', 'Auto-follow: On') : L('跟随左侧：关', 'Auto-follow: Off'), 'data-action="pdf-toggle-follow"', {
      pressed: pdfAutoFollow
    }),
    iconBtn('moon', pdfWarmTint ? L('护眼纸色：开', 'Warm tint: On') : L('护眼纸色：关', 'Warm tint: Off'), 'data-action="pdf-toggle-tint"', {
      pressed: pdfWarmTint
    }),
    iconBtn('download', t(loc, 'ed.exportPdf'), 'data-action="pdf-export"', { disabled: pdfPageCount <= 0 }),
    iconBtn('external', t(loc, 'ed.pdfOpenExternal'), 'data-action="pdf-open-ext"')
  ].join('')
}

/* ---------------------------------------------------------------- render */

function getLiveCollaboratorsForHunk(h: ReviewHunk): {
  inBlock: LiveCollaboratorCursor[]
  nearby: LiveCollaboratorCursor[]
} {
  const all = (currentDoc?.liveCloud?.collaborators ?? h.nearbyCollaborators ?? []).filter(
    (c) => c.connected && !c.isSelf && (!c.file || c.file === h.file) && c.row !== undefined
  )
  if (!currentDoc?.isLiveCloudBaseline || all.length === 0) {
    return { inBlock: [], nearby: [] }
  }
  const blockEnd = h.oldStart + Math.max(1, h.oldLines) - 1
  const inBlock = all.filter((c) => c.row! >= h.oldStart && c.row! <= blockEnd)
  const nearby = all.filter(
    (c) => c.row! >= h.oldStart - 10 && c.row! <= blockEnd + 10 && !inBlock.includes(c)
  )
  return { inBlock, nearby }
}

function renderStateHtml(h: ReviewHunk): string {
  const loc = uiLocale()
  const job = getLatestJobForHunk(h)
  const badges: string[] = []

  if (h.liveDirection === 'local-to-cloud') {
    badges.push(`<span class="dir-pill local-to-cloud" title="${L('本地或 Bot 已修改，云端尚未同步此段', 'Edited locally; ready to push to cloud')}">🟢 ${L('待推上云', 'To Cloud')}</span>`)
  } else if (h.liveDirection === 'cloud-to-local') {
    badges.push(`<span class="dir-pill cloud-to-local" title="${L('线上协作者新修改且本地未触碰此段（空闲 5 秒自动同步到本地）', 'Incoming cloud edit on untouched local paragraph (auto-syncs after 5s idle)')}">🟣 ${L('云端新改', 'From Cloud')}</span>`)
  } else if (h.liveDirection === 'bidirectional-conflict') {
    const hasTrueOverlap = (h.threeWayStats?.trueConflictCount ?? 1) > 0
    badges.push(
      hasTrueOverlap
        ? `<span class="dir-pill conflict" title="${L('本段同时包含云端协作者与本地修改（紫色=云端后来新写，绿/红=本地修改，琥珀框=同句重叠）', 'Paragraph contains both cloud collaborator edits and local edits')}">⚡ ${L('同段双方修改', 'Co-Edited')}</span>`
        : `<span class="dir-pill coedited-clean" title="${L('云端与本地修改了本段的不同句子，无重叠冲突，可一键并入云端新写内容', 'Cloud and local edited separate sentences in this paragraph — 1-click lossless merge available')}">🔀 ${L('同段异句分改', 'Separable Edits')}</span>`
    )
  }

  if (h.actorName || h.actorKind) {
    const kind = h.actorKind || 'local-author'
    const actorLabel = escapeHtml(h.actorName || (kind === 'cloud-collaborator' ? L('线上协作者', 'Collaborator') : kind === 'ai-bot' ? 'AI Bot' : L('手动修改', 'Manual')))
    const actorPrefix =
      kind === 'cloud-collaborator' ? '☁️' : kind === 'ai-bot' ? '🤖' : kind === 'merged' ? '🔀' : '✍️'
    const styleAttr = h.actorColor ? ` style="--actor-color:${escapeHtml(h.actorColor)}"` : ''
    const titleAttr = h.actorSummary ? ` title="${escapeHtml(h.actorSummary)}"` : ''
    badges.push(`<span class="actor-pill ${kind}"${styleAttr}${titleAttr}>${actorPrefix} ${actorLabel}</span>`)
  }

  const { inBlock: liveInBlock, nearby: liveNearby } = getLiveCollaboratorsForHunk(h)
  for (const c of liveInBlock.slice(0, 3)) {
    badges.push(
      `<button type="button" class="collab-near-warn is-inside" style="--collab-color:${escapeHtml(c.color)}" data-action="focus-card-cursor" data-hunk="${escapeHtml(h.hunkId)}" data-collab-id="${escapeHtml(c.clientId)}" title="${L('协作者光标正在此段内！点击滚动到段内精确光标位置', 'Collaborator cursor is inside this paragraph! Click to scroll to exact cursor')}">` +
        `● ${escapeHtml(c.name)} ${L('正在此段', 'editing')} L${c.row}${c.column !== undefined ? `:${c.column}` : ''}</button>`
    )
  }
  for (const c of liveNearby.slice(0, 2)) {
    badges.push(
      `<button type="button" class="collab-near-warn" style="--collab-color:${escapeHtml(c.color)}" data-action="jump-collaborator" data-collab-id="${escapeHtml(c.clientId)}" data-file="${escapeHtml(c.file || h.file)}" data-row="${c.row ?? h.oldStart}" title="${L('协作者光标在此段附近，点击切换到全文双栏查看光标', 'Collaborator cursor nearby — click to open Full Dual-Column View')}">` +
        `👀 ${escapeHtml(c.name)} L${c.row ?? h.oldStart}</button>`
    )
  }

  if (h.reopenedAfterEdit) badges.push(`<span class="state warn"><span class="dot"></span>${t(loc, 'ed.reopenedBadge')}</span>`)
  if (h.sourceKind === 'untracked') badges.push(`<span class="tag-pill info">${t(loc, 'ed.untrackedBadge')}</span>`)
  else if (h.isDeletedFile) badges.push(`<span class="tag-pill danger">${L('已删除', 'Deleted')}</span>`)

  if ((h.appliedAiNotes?.length ?? 0) > 0 && h.actorKind !== 'ai-bot') {
    badges.push(`<span class="tag-pill info">${t(loc, 'ed.aiRefinedBadge')}</span>`)
  }

  if (job?.status === 'queued') badges.push(`<span class="state run"><span class="dot"></span>${L('排队中', 'Queued')}</span>`)
  else if (job?.status === 'running') badges.push(`<span class="state run"><span class="dot"></span>${L('Bot 修改中', 'AI running')}</span>`)
  else if (readyProposal(h)) badges.push(`<span class="state ok"><span class="dot"></span>${L('新版本待确认', 'Proposal ready')}</span>`)
  else if (job?.status === 'failed') badges.push(`<span class="state danger"><span class="dot"></span>${L('修改失败', 'Failed')}</span>`)
  else if (h.status === 'accepted' && h.liveDirection !== 'cloud-to-local') badges.push(`<span class="state ok"><span class="dot"></span>${L('已采纳', 'Kept')}</span>`)
  else if (h.status === 'reverted' && h.liveDirection !== 'cloud-to-local') badges.push(`<span class="state danger"><span class="dot"></span>${L('已撤回', 'Reverted')}</span>`)
  return badges.join('')
}

function renderRationaleItemsHtml(
  key: string,
  items: FeedbackMeta[],
  decision: boolean
): string {
  if (items.length === 0) return ''
  const isCommitOnly = items.every((f) => f.origin === 'git-commit')
  const primary = isCommitOnly ? items[items.length - 1] : items[0]
  const rawHeadline = primary.needsDecision
    ? primary.decisionTag || primary.rationale
    : primary.rationale
  const headline = (rawHeadline || '').split('\n')[0] || rawHeadline
  const row = (k: string, v?: string) =>
    v ? `<span class="feedback-k">${k}</span><span class="feedback-v">${renderNoteWithMath(v)}</span>` : ''

  const commitCount = items.filter((f) => f.origin === 'git-commit').length
  let commitSeen = 0

  const blocks = items
    .map((f) => {
      if (f.origin === 'git-commit') {
        commitSeen += 1
        const sha = escapeHtml(f.commitSha || f.id)
        const stepLabel =
          commitCount > 1
            ? commitSeen === 1
              ? L('早期提交', 'Earlier commit')
              : commitSeen === commitCount
                ? L('最新提交', 'Latest commit')
                : L('后续提交', 'Later commit')
            : L('提交记录', 'Commit')
        const metaParts = [
          `<code>${sha}</code>`,
          f.author ? escapeHtml(f.author) : '',
          f.commitDate ? escapeHtml(f.commitDate) : ''
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          `<div class="feedback-block">` +
          `<span class="feedback-k">${stepLabel}</span><span class="feedback-v">${metaParts}</span>` +
          row(L('提交说明', 'Message'), f.rationale) +
          `</div>`
        )
      }
      if (f.origin === 'studio-ai') {
        const header = [
          escapeHtml(f.author || 'AI'),
          f.userInstruction ? `${L('指令：', 'Prompt: ')}${escapeHtml(f.userInstruction)}` : ''
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          `<div class="feedback-block">` +
          `<span class="feedback-k">${L('AI 精修', 'AI Edit')}</span><span class="feedback-v">${header}</span>` +
          row(L('修改说明', 'Rationale'), f.rationale) +
          `</div>`
        )
      }
      if (f.origin === 'changelog-delta') {
        const phase = f.iterationTag
          ? `<span class="timeline-tag later">${escapeHtml(f.iterationTag)} ${L('后续更新', 'Update')}</span> `
          : ''
        const idPart = f.id && f.id !== f.iterationTag ? `${escapeHtml(f.id)} · ` : ''
        const srcHtml = f.source ? renderNoteWithMath(f.source) : ''
        return (
          `<div class="feedback-block">` +
          `<span class="feedback-k">${L('后续迭代', 'Later pass')}</span><span class="feedback-v">${phase}${idPart}${srcHtml}</span>` +
          row(L('更新说明', 'Change'), f.rationale) +
          `</div>`
        )
      }
      const phaseBadge = f.iterationTag
        ? `<span class="timeline-tag initial">${escapeHtml(f.iterationTag)} ${L('初次修改', 'Initial')}</span> `
        : ''
      const sourceText = [
        phaseBadge,
        escapeHtml(f.id),
        f.author ? `，${escapeHtml(f.author)}` : '',
        f.source ? `：${renderNoteWithMath(f.source)}` : ''
      ].join('')
      const conflictLabel = f.decisionResolved
        ? L('历史背景', 'Context (closed)')
        : L('分歧点', 'Conflict')
      const handlingLabel = f.decisionResolved
        ? L('已采用方案', 'Resolution')
        : L('默认处理', 'Default')
      return (
        `<div class="feedback-block">` +
        `<span class="feedback-k">${L('来源', 'Source')}</span><span class="feedback-v">${sourceText}</span>` +
        row(L('修改说明', 'Rationale'), f.rationale) +
        row(conflictLabel, f.decisionDetail) +
        row(handlingLabel, f.defaultHandling) +
        (!f.decisionResolved ? row(L('改判参考', 'Override'), f.overrideHint) : '') +
        row(L('待复核', 'Follow-up'), f.verifyWithAdvisor) +
        `</div>`
      )
    })
    .join('')

  // Compact span chip showing multi-pass evolution (e.g. `450d31a → b4b84ae` or `R1.1 → R1.4`)
  let originPrefix = ''
  if (!decision) {
    if (isCommitOnly) {
      const firstSha = items[0].commitSha || items[0].id
      const lastSha = items[items.length - 1].commitSha || items[items.length - 1].id
      const shaSpan = items.length > 1 && firstSha !== lastSha ? `${firstSha} → ${lastSha}` : lastSha
      originPrefix = `<span class="rationale-origin-chip">${icon('gitCommit', 11)} ${escapeHtml(shaSpan)}</span>`
    } else if (primary.origin === 'studio-ai') {
      originPrefix = `<span class="rationale-origin-chip">${L('AI 精修', 'AI')}</span>`
    } else {
      const iterTags = Array.from(
        new Set(items.map((f) => f.iterationTag).filter((x): x is string => Boolean(x)))
      )
      if (iterTags.length >= 2) {
        originPrefix = `<span class="rationale-origin-chip">${escapeHtml(iterTags[0])} → ${escapeHtml(iterTags[iterTags.length - 1])}</span>`
      } else if (iterTags.length === 1) {
        originPrefix = `<span class="rationale-origin-chip">${escapeHtml(iterTags[0])}</span>`
      }
    }
  }

  const countSuffix =
    items.length > 1
      ? `<span class="tab-count">${items.length} ${isCommitOnly ? L('次提交', 'commits') : L('条', 'items')}</span>`
      : ''

  return (
    `<details class="rationale${decision ? ' decision' : ''}${isCommitOnly ? ' from-commit' : ''}" data-rationale-hunk="${escapeHtml(key)}"${openRationaleIds.has(key) ? ' open' : ''}>` +
    `<summary>${decision ? `<span class="rationale-flag">${L('待拍板', 'Decision')}</span>` : ''}` +
    originPrefix +
    `<span class="rationale-text">${renderNoteWithMath(headline)}</span>` +
    countSuffix +
    `${icon('chevronDown', 14, 'chev')}</summary>` +
    `<div class="rationale-details">${blocks}</div></details>`
  )
}

function renderRationaleHtml(h: ReviewHunk): string {
  return renderRationaleItemsHtml(h.hunkId, h.feedbackItems, h.needsDecision && h.status === 'pending')
}

function hasIncrementalView(h: ReviewHunk): boolean {
  return Boolean(
    h.reopenedAfterEdit &&
      h.incrementalWordDiff &&
      h.incrementalWordDiff.length > 0 &&
      (h.acceptedText !== undefined || h.priorRevisionText !== undefined)
  )
}

function renderDiffHtml(h: ReviewHunk): string {
  const modeCls = typoMode === 'prose' ? 'prose-mode' : 'code-mode'
  const id = escapeHtml(h.hunkId)
  const canIncremental = hasIncrementalView(h)
  const scope: 'incremental' | 'full' = canIncremental
    ? (hunkDiffScopeMode.get(h.hunkId) ?? 'incremental')
    : 'full'
  const rawActiveDiff =
    scope === 'incremental' && h.incrementalWordDiff ? h.incrementalWordDiff : h.wordDiff
  const rawLeftText =
    scope === 'incremental' ? (h.acceptedText ?? h.priorRevisionText ?? h.oldText) : h.oldText

  let activeDiff = rawActiveDiff
  let activeLeftText = rawLeftText
  let activeRightText = h.newText
  let commentFoldBanner = ''
  let commentOnlyCollapsed = false

  if (hideComments) {
    const foldL = foldLatexCommentLines(rawLeftText)
    const foldR = foldLatexCommentLines(h.newText)
    const foldedTotal = foldL.foldedCount + foldR.foldedCount
    if (foldedTotal > 0) {
      activeLeftText = foldL.visibleText
      activeRightText = foldR.visibleText
      activeDiff = computeWordDiff(foldL.visibleText, foldR.visibleText)
      commentOnlyCollapsed = foldL.visibleText.trim() === foldR.visibleText.trim()
      commentFoldBanner =
        `<div class="comment-fold-note">` +
        `<span>${icon('eyeOff', 12)} ${escapeHtml(L(`已折叠 ${foldedTotal} 处 % 注释`, `Folded ${foldedTotal} % comment(s)`))}</span>` +
        `<button type="button" class="link-btn" data-action="toggle-hide-comments">${L('显示注释', 'Show %')}</button>` +
        `</div>`
    }
  }

  const scopeHint =
    h.acceptedText !== undefined
      ? L('对比你上次保留的版本（仅高亮审后新增）', 'Comparing against your last kept version')
      : L(
          `对比上一轮提交 (${h.priorRevisionLabel || 'prev'})，仅高亮最新新增改动`,
          `Comparing against prior commit (${h.priorRevisionLabel || 'prev'})`
        )

  const scopeBar = canIncremental
    ? `<div class="reopen-scope-bar">` +
      `<span class="reopen-scope-note">${scope === 'incremental' ? escapeHtml(scopeHint) : L('当前显示相对原稿的全量改动（含之前已保留部分）', 'Showing full diff against baseline manuscript')}</span>` +
      `<div class="seg text reopen-scope-seg" role="group" aria-label="${L('改动对比范围', 'Diff comparison scope')}">` +
      `<button type="button" class="seg-btn${scope === 'incremental' ? ' active' : ''}" data-action="set-hunk-scope" data-hunk="${id}" data-scope="incremental">${L('仅看审后新增', 'New since kept')}</button>` +
      `<button type="button" class="seg-btn${scope === 'full' ? ' active' : ''}" data-action="set-hunk-scope" data-hunk="${id}" data-scope="full">${L('对比原稿全量', 'Full vs base')}</button>` +
      `</div></div>`
    : ''

  const { inBlock: hunkLiveCursors } = getLiveCollaboratorsForHunk(h)
  const cardSideCursors =
    scope === 'full' && !hideComments && hunkLiveCursors.length > 0
      ? computeBlockCursorOffsets(h.oldText, h.oldStart, hunkLiveCursors)
      : []

  const activeThreeWay =
    scope === 'full' && h.liveDirection === 'bidirectional-conflict'
      ? !hideComments && h.threeWayDiff && h.threeWayDiff.length > 0
        ? { segments: h.threeWayDiff, stats: h.threeWayStats }
        : h.baseText !== undefined
          ? computeThreeWayDiff(
              hideComments ? foldLatexCommentLines(h.baseText).visibleText : h.baseText,
              activeLeftText,
              activeRightText
            )
          : null
      : null
  const hasThreeWay = Boolean(activeThreeWay && activeThreeWay.segments.length > 0)
  const twStats = activeThreeWay?.stats ?? h.threeWayStats
  const threeWayLegendBar = hasThreeWay
    ? `<div class="three-way-legend">` +
      `<span class="tw-leg-title">🔍 ${L('三方基线智能识别：', '3-Way Provenance:')}</span>` +
      (twStats && twStats.cloudOnlyCount > 0
        ? `<span class="tw-leg-item cloud">🟣 ${L(`云端后来新写/修改 ${twStats.cloudOnlyCount} 处`, `Cloud new/edited (${twStats.cloudOnlyCount})`)}</span>` +
          `<span class="tw-leg-item stale"><s>${L('旧原稿待同步', 'Stale base')}</s></span>`
        : '') +
      (twStats && twStats.localOnlyCount > 0
        ? `<span class="tw-leg-item local">🟢 ${L(`本地修改 ${twStats.localOnlyCount} 处`, `Local edits (${twStats.localOnlyCount})`)}</span>`
        : '') +
      (twStats && twStats.trueConflictCount > 0
        ? `<span class="tw-leg-item conflict">⚡ ${L(`同处双向修改 ${twStats.trueConflictCount} 处（悬停看原稿）`, `Overlapping (${twStats.trueConflictCount})`)}</span>`
        : twStats && twStats.cloudOnlyCount > 0 && twStats.localOnlyCount > 0
          ? `<span class="tw-leg-item clean">✓ ${L('双方改在不同句子，可一键无损并入云端新写', 'Disjoint sentences — safe 1-click merge')}</span>`
          : '') +
      `</div>`
    : ''

  const isBlankLineCountDiff =
    scope === 'full' &&
    !hasThreeWay &&
    h.oldText.trim() === '' &&
    h.newText.trim() === '' &&
    h.oldLines !== h.newLines

  if (diffMode === 'split') {
    const endLine = h.newStart + Math.max(1, h.newLines) - 1
    const marks =
      scope === 'full'
        ? commentsForHunk(h.hunkId)
            .filter((c) => c.hunkOldStart !== undefined && c.hunkOldEnd !== undefined)
            .map((c) => ({ id: c.id, start: c.hunkOldStart!, end: c.hunkOldEnd! }))
        : []
    const editing = editingHunkIds.has(h.hunkId)
    const saving = savingEditIds.has(h.hunkId)
    const draft = inlineEditDrafts.get(h.hunkId) ?? h.newText
    const rightAction = editing
      ? `<span class="split-editing-badge">${saving ? '保存中…' : '编辑中'}</span>`
      : `<button class="split-edit-btn" data-action="start-inline-edit" data-hunk="${id}" title="直接编辑这段修订稿（双击右侧或按 E）">${icon('pencil', 12)}<span>编辑</span></button>`
    const rightRendered = isBlankLineCountDiff
      ? `<span class="tok-eq">${
          h.newLines === 0
            ? L('（无空行 · 紧接上一行）', '(0 blank lines)')
            : L(`↵ ${h.newLines} 行空行（仅空行差异，不影响编译）`, `↵ ${h.newLines} blank line(s)`)
        }</span>`
      : hasThreeWay
        ? renderThreeWaySideHtml(activeThreeWay!.segments, 'local', typoMode)
        : renderDiffSideHtml(activeDiff, 'new', typoMode)
    const leftRendered = isBlankLineCountDiff
      ? `<span class="tok-eq">${
          h.oldLines === 0
            ? L('（已删去此处空行 · 紧接上一行）', '(0 blank lines — blank line removed)')
            : L(`↵ ${h.oldLines} 行空行`, `↵ ${h.oldLines} blank line(s)`)
        }</span>`
      : hasThreeWay
        ? renderThreeWaySideHtml(activeThreeWay!.segments, 'cloud', typoMode, { cursors: cardSideCursors })
        : renderDiffSideHtml(
            activeDiff,
            'old',
            typoMode,
            hideComments ? undefined : { oldText: activeLeftText, marks, cursors: cardSideCursors }
          )
    const rightBody = editing
      ? `<div class="inline-edit-wrap">` +
        `<textarea class="inline-edit-area" data-inline-edit="${id}" spellcheck="false" aria-label="直接编辑 ${id} 修订稿"${saving ? ' disabled' : ''}>${escapeHtml(draft)}</textarea>` +
        `<div class="inline-edit-foot">` +
        `<span class="inline-edit-hint">⌘S 保存 · Esc 取消</span>` +
        `<div class="action-group">` +
        `<button class="btn quiet" data-action="cancel-inline-edit" data-hunk="${id}"${saving ? ' disabled' : ''}>取消</button>` +
        `<button class="btn primary" data-action="save-inline-edit" data-hunk="${id}"${saving ? ' disabled' : ''}>${saving ? `${icon('loader', 13, 'spin')}保存中` : `${icon('check', 13)}保存`}</button>` +
        `</div></div></div>`
      : `<div class="diff-text ${modeCls} split-col-editable" data-split-editable="${id}" title="双击直接编辑修订稿">${rightRendered}</div>`
    const leftLabel =
      scope === 'incremental'
        ? h.acceptedText !== undefined
          ? L('上次保留版', 'Last kept')
          : `${L('上一轮', 'Prior')} (${escapeHtml(h.priorRevisionLabel || 'prev')})`
        : currentDoc?.isLiveCloudBaseline
          ? currentDoc.isOfflineCloudSnapshot
            ? `🟠 ${L('云端快照', 'Cloud Snapshot')} L${h.oldStart}`
            : `🟢 ${L('云端实时', 'Live Cloud')} L${h.oldStart}`
          : `${L('原稿', 'Base')} L${h.oldStart}`
    if (commentOnlyCollapsed && !editing) {
      return (
        scopeBar +
        commentFoldBanner +
        `<div class="comment-only-hunk">${L('（本块仅包含 % 注释变更，正文与公式完全一致）', '(Only % comments changed in this block; manuscript text is identical)')}</div>`
      )
    }
    return (
      scopeBar +
      threeWayLegendBar +
      commentFoldBanner +
      `<div class="split-diff">` +
      `<div class="split-col"><div class="split-col-head"><div class="split-col-label">${leftLabel}</div></div><div class="diff-text ${modeCls}">${leftRendered}</div></div>` +
      `<div class="split-col"><div class="split-col-head"><div class="split-col-label">${L('本地工作稿', 'Draft')} L${h.newStart}${endLine > h.newStart ? `–${endLine}` : ''}</div>${rightAction}</div>${rightBody}</div>` +
      `</div>`
    )
  }
  if (commentOnlyCollapsed) {
    return (
      scopeBar +
      commentFoldBanner +
      `<div class="comment-only-hunk">${L('（本块仅包含 % 注释变更，正文与公式完全一致）', '(Only % comments changed in this block; manuscript text is identical)')}</div>`
    )
  }
  // Raw neighbouring source only helps when reading source; prose mode stays clean.
  const showCtx = typoMode === 'code'
  const before = showCtx && h.contextBefore.trim() ? `<div class="diff-context before">${escapeHtml(h.contextBefore.trim())}</div>` : ''
  const after = showCtx && h.contextAfter.trim() ? `<div class="diff-context after">${escapeHtml(h.contextAfter.trim())}</div>` : ''
  if (isBlankLineCountDiff) {
    const leftName = currentDoc?.isLiveCloudBaseline ? L('云端', 'Cloud') : L('原稿', 'Base')
    return (
      scopeBar +
      commentFoldBanner +
      `<div>${before}<div class="diff-text ${modeCls}"><span class="tok-eq">${L(
        `↵ 仅空行数量差异：${leftName} ${h.oldLines} 行空行 ↔ 本地工作稿 ${h.newLines} 行空行（对 LaTeX 编译排版无影响）`,
        `↵ Blank-line count diff only: ${leftName} ${h.oldLines} line(s) ↔ Draft ${h.newLines} line(s)`
      )}</span></div>${after}</div>`
    )
  }
  if (hasThreeWay) {
    return (
      scopeBar +
      threeWayLegendBar +
      commentFoldBanner +
      `<div>${before}<div class="diff-text ${modeCls}">${renderThreeWayInlineHtml(activeThreeWay!.segments, {
        hunkId: h.hunkId,
        mode: typoMode,
        allowFold: true,
        expanded: expandedLongDiffIds.has(h.hunkId),
        cursors: cardSideCursors
      })}</div>${after}</div>`
    )
  }
  const isCloudReversedInline = h.liveDirection === 'cloud-to-local' && scope === 'full'
  const inlineDiff = isCloudReversedInline
    ? computeWordDiff(
        hideComments ? foldLatexCommentLines(h.newText).visibleText : h.newText,
        activeLeftText
      )
    : activeDiff
  return (
    scopeBar +
    commentFoldBanner +
    `<div>${before}<div class="diff-text ${modeCls}">${renderDiffInlineHtml(inlineDiff, {
      hunkId: h.hunkId,
      mode: typoMode,
      allowFold: true,
      expanded: expandedLongDiffIds.has(h.hunkId),
      ...(cardSideCursors.length > 0
        ? {
            cursors: {
              refText: activeLeftText,
              side: isCloudReversedInline ? 'new' : 'old',
              list: cardSideCursors
            }
          }
        : {})
    })}</div>${after}</div>`
  )
}

function renderProposalHtml(h: ReviewHunk): string {
  const proposal = readyProposal(h)
  const job = getLatestJobForHunk(h)
  const id = escapeHtml(h.hunkId)
  if (proposal) {
    const modeCls = typoMode === 'prose' ? 'prose-mode' : 'code-mode'
    const isNoOpExplanation = !proposal.structuralMode && proposal.proposedText === h.newText
    const isBlockDeletion = !proposal.structuralMode && proposal.proposedText === '' && h.newText !== ''
    if (isNoOpExplanation) {
      return (
        `<section class="proposal">` +
        `<div class="proposal-head"><div class="proposal-title"><strong>🤖 ${L('Bot 审阅解答', 'Bot Answer')}</strong><span class="proposal-quote">回应：${escapeHtml(proposal.comment)}</span></div>` +
        `<div class="action-group"><button class="btn quiet" data-action="discard-proposal" data-hunk="${id}" data-job="${escapeHtml(proposal.jobId)}">${L('知道了（收起）', 'Got it')}</button></div></div>` +
        (proposal.rationale ? `<div class="proposal-note">${renderNoteWithMath(proposal.rationale)}</div>` : '') +
        (proposal.warnings.length > 0
          ? `<div class="proposal-warn">注意：${escapeHtml(proposal.warnings.join('；'))}</div>`
          : '') +
        `</section>`
      )
    }
    const pDiff = proposal.structuralMode ? [] : computeWordDiff(h.newText, proposal.proposedText)
    const primaryBtn = proposal.structuralMode
      ? `<button class="btn primary" data-action="refresh">${icon('refresh', 14)}重新读取改动</button>`
      : `<button class="btn primary" data-action="apply-one" data-hunk="${id}"${isApplying ? ' disabled' : ''}>${icon('fileCheck', 14)}${isBlockDeletion ? L('写入 .tex（删除此块）', 'Delete Block in .tex') : L('写入 .tex', 'Write to .tex')}</button>`
    const titleLabel = isBlockDeletion ? L('新版本（清空删除此块）', 'Proposed Deletion') : L('新版本', 'Proposal')
    return (
      `<section class="proposal">` +
      `<div class="proposal-head"><div class="proposal-title"><strong>${titleLabel}</strong><span class="proposal-quote">回应：${escapeHtml(proposal.comment)}</span></div>` +
      `<div class="action-group">${primaryBtn}<button class="btn quiet" data-action="discard-proposal" data-hunk="${id}" data-job="${escapeHtml(proposal.jobId)}">丢弃</button></div></div>` +
      (proposal.rationale ? `<div class="proposal-note">${renderNoteWithMath(proposal.rationale)}</div>` : '') +
      (proposal.warnings.length > 0
        ? `<div class="proposal-warn">注意：${escapeHtml(proposal.warnings.join('；'))}</div>`
        : '') +
      (!proposal.structuralMode
        ? `<div class="diff-text ${modeCls}">${renderDiffInlineHtml(pDiff, {
            hunkId: `${h.hunkId}_prop`,
            mode: typoMode,
            allowFold: false,
            expanded: true
          })}</div>`
        : '') +
      `</section>`
    )
  }
  if (job?.status === 'failed' && job.error) {
    return `<div class="job-error">Bot 没有完成这次修改：${escapeHtml(job.error)}。可以调整意见后重新发送。</div>`
  }
  return ''
}

function renderComposerHtml(h: ReviewHunk): string {
  if (!openComposerIds.has(h.hunkId)) return ''
  const id = escapeHtml(h.hunkId)
  const runner = composerRunner.get(h.hunkId) ?? ''
  const optsOpen = composerOptsOpen.has(h.hunkId)
  const chipsHtml = renderMentionChipsHtml(h.draftComment)
  const opt = (v: string, label: string) =>
    `<option value="${v}"${runner === v ? ' selected' : ''}>${label}</option>`
  return (
    `<div class="composer">` +
    `<textarea data-comment-input="${id}" aria-label="${id} 的修改意见" placeholder="想怎么改？输入 @ 可指定其他 Bot 协作确认，按 ⌘↵ 发送。">${escapeHtml(h.draftComment)}</textarea>` +
    `<div class="composer-mentions" data-mention-chips="${id}"${chipsHtml ? '' : ' hidden'}>${chipsHtml}</div>` +
    `<div class="composer-foot">` +
    `<div class="action-group">` +
    iconBtn('atSign', '@ 其他 Bot 协作确认（输入 @ 也可唤起）', `data-action="insert-mention" data-hunk="${id}"`) +
    iconBtn('sliders', optsOpen ? '收起发送选项' : '发送选项', `data-action="toggle-composer-opts" data-hunk="${id}"`, { pressed: optsOpen }) +
    `<div class="composer-opts"${optsOpen ? '' : ' hidden'}>` +
    `<select data-runner="${id}" aria-label="由谁修改">${opt('', '默认 Bot')}${opt('orca-bot', 'Orca Bot')}${opt('claude', 'Claude Code')}${opt('codex', 'Codex')}</select>` +
    `<label><input type="checkbox" data-structural="${id}"${composerStructural.has(h.hunkId) ? ' checked' : ''} />跨段落大改，直接改工作树</label>` +
    `</div></div>` +
    `<div class="action-group"><button class="btn quiet" data-action="close-composer" data-hunk="${id}">取消</button>` +
    `<button class="btn primary" data-action="dispatch-refine" data-hunk="${id}">${icon('send', 13)}发送</button></div>` +
    `</div></div>`
  )
}

function renderCommentPill(h: ReviewHunk): string {
  const list = commentsForHunk(h.hunkId)
  if (list.length === 0) return ''
  const hint = diffMode === 'split' ? '查看批注' : '查看批注（切到左右对照可在原文上看到标记）'
  return `<button class="cmt-pill" data-action="hunk-comments" data-hunk="${escapeHtml(h.hunkId)}" title="${hint}" aria-label="${list.length} 条批注">${icon('message', 12)}${list.length}</button>`
}

function formatCommentTime(ts: number): string {
  if (!ts) return ''
  return new Date(ts).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function renderCommentItemHtml(c: ReviewComment, opts: { inHunkId?: string | null }): string {
  const [first, ...replies] = c.messages
  const anchor = c.text.replace(/\s+/g, ' ').trim()
  const anchorShort = anchor.length > 90 ? `${anchor.slice(0, 90)}…` : anchor
  const gotoHunk =
    c.hunkId && c.hunkId !== opts.inHunkId
      ? `<button class="btn quiet" data-action="comment-goto-hunk" data-hunk="${escapeHtml(c.hunkId)}">${icon('arrowRight', 13)}${escapeHtml(c.hunkId)}</button>`
      : ''
  return (
    `<article class="cmt-item">` +
    `<div class="cmt-meta"><strong>${escapeHtml(first.author)}</strong><time>${formatCommentTime(first.timestamp)}</time></div>` +
    `<p class="cmt-body">${escapeHtml(first.content)}</p>` +
    replies
      .map(
        (r) =>
          `<div class="cmt-reply"><span class="cmt-reply-author">${escapeHtml(r.author)}</span>${escapeHtml(r.content)}</div>`
      )
      .join('') +
    `<div class="cmt-anchor" title="${escapeHtml(anchor)}"><span class="cmt-line">L${c.lineStart}</span><code>${escapeHtml(anchorShort)}</code></div>` +
    `<div class="cmt-actions">${gotoHunk}<button class="btn quiet" data-action="comment-show-pdf" data-cmt-id="${escapeHtml(c.id)}">${icon('locate', 13)}在原稿 PDF 中看</button></div>` +
    `</article>`
  )
}

function hideCommentPopover(): void {
  if (commentPopoverEl) commentPopoverEl.hidden = true
}

function showCommentPopover(ids: string[], anchorEl: HTMLElement): void {
  if (!commentPopoverEl) return
  const list = ids.map((id) => comments.find((c) => c.id === id)).filter((c): c is ReviewComment => Boolean(c))
  if (list.length === 0) return
  const card = anchorEl.closest('[data-hunk-card]') as HTMLElement | null
  commentPopoverEl.innerHTML =
    `<div class="cmt-pop-head"><span>${list.length > 1 ? `${list.length} 条批注` : '批注'}</span>${iconBtn('x', '关闭', 'data-action="close-comment-popover"')}</div>` +
    `<div class="cmt-pop-list">${list.map((c) => renderCommentItemHtml(c, { inHunkId: card?.dataset.hunkCard ?? null })).join('')}</div>`
  commentPopoverEl.hidden = false
  const r = anchorEl.getBoundingClientRect()
  const pw = Math.min(380, window.innerWidth - 16)
  commentPopoverEl.style.width = `${pw}px`
  const left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left))
  commentPopoverEl.style.left = `${left}px`
  commentPopoverEl.style.right = 'auto'
  const h = commentPopoverEl.offsetHeight
  const below = r.bottom + 8
  commentPopoverEl.style.top = `${below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 8) : below}px`
}

function isHunkCollapsed(h: ReviewHunk): boolean {
  if (h.liveDirection === 'cloud-to-local' || h.liveDirection === 'bidirectional-conflict') {
    return false
  }
  if (getLiveCollaboratorsForHunk(h).inBlock.length > 0) {
    return false
  }
  return (
    h.status === 'accepted' &&
    !expandedAcceptedIds.has(h.hunkId) &&
    !readyProposal(h) &&
    !isRunning(h) &&
    !editingHunkIds.has(h.hunkId) &&
    !openComposerIds.has(h.hunkId)
  )
}

function renderCardHtml(h: ReviewHunk, multiFile: boolean): string {
  const job = getLatestJobForHunk(h)
  const running = isRunning(h)
  const proposal = readyProposal(h)
  const isCollapsed = isHunkCollapsed(h)
  const id = escapeHtml(h.hunkId)
  const classes = [
    'hunk-card',
    focusedHunkId === h.hunkId ? 'focused' : '',
    h.status === 'accepted' ? 'accepted' : '',
    h.status === 'reverted' ? 'reverted' : '',
    isCollapsed ? 'collapsed' : ''
  ]
    .filter(Boolean)
    .join(' ')

  const fileName = h.file.split('/').pop() || h.file
  const endLine = h.newStart + Math.max(1, h.newLines) - 1
  const lineRange = `L${h.newStart}${endLine > h.newStart ? `–${endLine}` : ''}`
  const refs = Array.from(new Set(h.feedbackItems.map((f) => f.id)))
    .map((x) => escapeHtml(x))
    .join(' ')

  const loc = uiLocale()
  const ro = Boolean(currentDoc?.isReadOnly)
  const canCloudPush = Boolean(!ro && (currentDoc?.isLiveCloudBaseline || currentDoc?.remoteBinding?.cookieConfigured))
  const isPushingThis = pushingHunkIds.has(h.hunkId)

  let primaryLiveBtns = ''
  if (!ro && h.liveDirection === 'cloud-to-local') {
    const autoOn = Boolean(currentDoc?.liveCloud?.autoAbsorbEnabled)
    primaryLiveBtns =
      `<button class="btn primary cloud-absorb-btn" data-action="absorb-cloud-hunk" data-hunk="${id}"${isPushingThis ? ' disabled' : ''}>` +
      `${isPushingThis ? `${icon('loader', 13, 'spin')}${L('同步中…', 'Syncing…')}` : `${icon('download', 13)}${L('同步到本地', 'Sync to Local')}`}</button>` +
      `<span class="inline-edit-hint">${autoOn ? L('空闲 5s 自动同步', 'Auto-syncs in 5s') : L('本地文件尚未改动', 'Local file untouched')}</span>`
  } else if (!ro && h.liveDirection === 'bidirectional-conflict') {
    const cloudOnlyN = h.threeWayStats?.cloudOnlyCount ?? 0
    primaryLiveBtns =
      (cloudOnlyN > 0
        ? `<button class="btn primary cloud-absorb-btn" data-action="absorb-partial-cloud-hunk" data-hunk="${id}"${isPushingThis ? ' disabled' : ''} title="${L('仅将云端协作者后来新写/修改且本地未触碰的内容（紫色部分）无损并入本地工作稿，100% 保留你本地的修改', 'Losslessly merge ONLY non-conflicting cloud edits (purple) into your local draft while preserving all local edits')}">` +
          `${isPushingThis ? `${icon('loader', 13, 'spin')}${L('并入中…', 'Merging…')}` : `${icon('download', 13)}${L(`并入云端新写 (${cloudOnlyN})`, `Merge Cloud Additions (${cloudOnlyN})`)}`}</button>`
        : '') +
      (resolvedAiEngine !== 'none'
        ? `<button class="btn${cloudOnlyN > 0 ? '' : ' primary'}" data-action="merge-conflict-bot" data-hunk="${id}" title="${L('把原稿基线、云端新写与本地修改三份文本同时交给 AI Bot 智能融合（完整保留云端新增句子与本地计算结果）', 'Send Base + Cloud + Local to AI Bot for intelligent 3-way fusion')}">${icon('sparkles', 13)}${L('让 Bot 融合三方', '3-Way Bot Merge')}</button>`
        : '') +
      `<button class="btn quiet" data-action="push-hunk-cloud" data-hunk="${id}" data-conflict-res="use-cloud"${isPushingThis ? ' disabled' : ''} title="${L('放弃本段本地修改，整段改用云端版本', 'Replace entire local paragraph with cloud version')}">${L('整段改用云端', 'Use Cloud All')}</button>` +
      `<button class="btn quiet" data-action="push-hunk-cloud" data-hunk="${id}" data-conflict-res="use-local"${isPushingThis ? ' disabled' : ''} title="${L('用本地整段覆盖云端（若云端有紫色新写内容会先弹窗确认防误删）', 'Overwrite cloud paragraph with local draft')}">${L('整段推本地', 'Overwrite Cloud')}</button>`
  } else if (canCloudPush && h.status !== 'reverted') {
    primaryLiveBtns =
      `<button class="btn primary cloud-push-btn" data-action="push-hunk-cloud" data-hunk="${id}"${isPushingThis ? ' disabled' : ''} title="${L('仅将这一处改动通过无损 ShareJS OT 实时推上 Overleaf（不影响未审阅块与线上批注）', 'Surgically push ONLY this block to Overleaf via real-time ShareJS OT')}">` +
      `${isPushingThis ? `${icon('loader', 13, 'spin')}${L('推送中…', 'Pushing…')}` : `${icon('cloudUpload', 13)}${L('采纳并推上云', 'Accept & Push')}`}</button>`
  }

  const showStdAcceptRevert = h.liveDirection !== 'cloud-to-local' && h.liveDirection !== 'bidirectional-conflict'
  const acceptBtn = !showStdAcceptRevert
    ? ''
    : h.status === 'accepted'
      ? `<button class="btn is-on" data-action="set-status" data-hunk="${id}" data-status="pending" title="${L('取消保留', 'Mark pending')}"${ro ? ' disabled' : ''}>${icon('check', 14)}${t(loc, 'ed.accepted')}</button>`
      : `<button class="btn${canCloudPush ? ' quiet' : ''}" data-action="set-status" data-hunk="${id}" data-status="accepted"${ro ? ' disabled' : ''}>${icon('check', 14)}${canCloudPush ? L('仅本地保留', 'Keep Local') : t(loc, 'ed.accept')}<span class="kbd">A</span></button>`
  const revertBtn = !showStdAcceptRevert
    ? ''
    : h.status === 'reverted'
      ? `<button class="btn is-off-danger" data-action="set-status" data-hunk="${id}" data-status="pending" title="${t(loc, 'ed.undoRevert')}"${ro ? ' disabled' : ''}>${icon('undo', 14)}${t(loc, 'ed.reverted')}</button>`
      : `<button class="btn quiet" data-action="set-status" data-hunk="${id}" data-status="reverted"${ro ? ' disabled' : ''}>${icon('undo', 14)}${t(loc, 'ed.revert')}<span class="kbd">R</span></button>`
  const commentBtn =
    resolvedAiEngine !== 'none'
      ? `<button class="btn quiet" data-action="toggle-composer" data-hunk="${id}" aria-expanded="${openComposerIds.has(h.hunkId)}"${ro ? ' disabled' : ''}>${icon('message', 14)}${t(loc, 'ed.refineAi')}<span class="kbd">C</span></button>`
      : ''

  const selectedHunk = selectedHunkIds.has(h.hunkId)
  const dirCls = h.liveDirection ? ` dir-${h.liveDirection}` : ''
  return (
    `<article class="${classes}${dirCls}${selectedHunk ? ' batch-selected' : ''}" data-hunk-card="${id}">` +
    `<div class="hunk-header" data-action="focus-hunk" data-hunk="${id}">` +
    `<div class="hunk-meta">` +
    (!ro
      ? `<label class="batch-check" title="${L('勾选以批量推上云端或打包派发给 Bot', 'Select for batch cloud push or Bot dispatch')}"><input type="checkbox" data-select-hunk="${id}"${selectedHunk ? ' checked' : ''} /></label>`
      : '') +
    `<span class="hunk-id">${id}</span>` +
    (refs ? `<span class="hunk-refs">${refs}</span>` : '') +
    `<span class="hunk-lines" title="${escapeHtml(h.file)}">${multiFile ? `${escapeHtml(fileName)} ` : ''}${lineRange}</span>` +
    renderStateHtml(h) +
    renderCommentPill(h) +
    `</div><div class="hunk-tools">` +
    iconBtn('locate', '在 PDF 中定位（P）', `data-action="jump-pdf-hunk" data-hunk="${id}"`) +
    iconBtn('code', '打开源码', `data-action="open-tex" data-file="${escapeHtml(h.file)}"`) +
    (h.status === 'accepted' && !proposal && !running
      ? iconBtn(isCollapsed ? 'chevronDown' : 'chevronUp', isCollapsed ? '展开' : '收起', `data-action="toggle-collapse" data-hunk="${id}"`)
      : '') +
    `</div></div>` +
    `<div class="hunk-body">` +
    renderRationaleHtml(h) +
    renderDiffHtml(h) +
    renderProposalHtml(h) +
    `<div class="hunk-actions"><div class="action-group">${primaryLiveBtns}${acceptBtn}${revertBtn}${commentBtn}</div>` +
    (running && job ? `<button class="btn quiet" data-action="cancel-job" data-job="${escapeHtml(job.jobId)}">停止 Bot</button>` : '') +
    `</div>` +
    renderComposerHtml(h) +
    `</div></article>`
  )
}

function getActiveGlobalJobs(worktreePath: string): RefinementJob[] {
  return jobs.filter(
    (j) =>
      j.worktreePath === worktreePath &&
      (j.kind === 'global' || j.kind === 'batch') &&
      (j.status === 'running' || j.status === 'queued')
  )
}

function isGlobalBarShouldExpand(): boolean {
  if (!currentDoc || !currentDoc.worktreePath || currentDoc.isReadOnly) return false
  const activeGlobalJobs = getActiveGlobalJobs(currentDoc.worktreePath)
  const selCount = selectedHunkIds.size + selectedImageIds.size
  return (
    globalBarExpanded ||
    selCount > 0 ||
    activeGlobalJobs.length > 0 ||
    showSnapshotsDrawer ||
    globalInstructionDraft.trim().length > 0
  )
}

function clearGlobalBarInlinePosition(): void {
  if (!globalBarHostEl) return
  globalBarHostEl.style.left = ''
  globalBarHostEl.style.top = ''
  globalBarHostEl.style.right = ''
  globalBarHostEl.style.bottom = ''
  globalBarHostEl.style.visibility = ''
}

function renderGlobalBar(): void {
  if (!globalBarHostEl) return
  if (!currentDoc || !currentDoc.worktreePath || currentDoc.isReadOnly) {
    globalBarHostEl.hidden = true
    globalBarHostEl.classList.remove('collapsed-pill', 'dragging')
    clearGlobalBarInlinePosition()
    globalBarHostEl.innerHTML = ''
    return
  }
  const loc = uiLocale()
  const doc = currentDoc
  const snaps = doc.recentSnapshots ?? []
  const selCount = selectedHunkIds.size + selectedImageIds.size
  if (resolvedAiEngine === 'none' && snaps.length === 0 && selCount === 0) {
    globalBarHostEl.hidden = true
    globalBarHostEl.classList.remove('collapsed-pill', 'dragging')
    clearGlobalBarInlinePosition()
    globalBarHostEl.innerHTML = ''
    return
  }
  const activeGlobalJobs = getActiveGlobalJobs(doc.worktreePath)
  const shouldExpand = isGlobalBarShouldExpand()

  if (!shouldExpand) {
    if (globalBarDismissed) {
      globalBarHostEl.hidden = true
      globalBarHostEl.classList.remove('collapsed-pill', 'dragging')
      clearGlobalBarInlinePosition()
      globalBarHostEl.innerHTML = ''
      return
    }
    globalBarHostEl.hidden = false
    globalBarHostEl.classList.add('collapsed-pill')
    globalBarHostEl.innerHTML =
      `<div class="global-pill-dock">` +
      (snaps.length > 0
        ? `<button type="button" class="global-pill-btn quiet" data-action="open-snapshots-from-pill" title="${escapeHtml(t(loc, 'ed.snapshotsTitle'))}">${icon('history', 13)}<span>${t(loc, 'ed.snapshots')} ${snaps.length}</span></button>`
        : '') +
      (resolvedAiEngine !== 'none'
        ? `<div class="global-pill-capsule">` +
          `<button type="button" class="global-pill-main" data-action="expand-global-bar" title="${L('点击展开 AI 整篇指令栏；按住可拖动位置（快捷键 G）', 'Click to expand AI command bar; drag to move (shortcut G)')}">` +
          `<span class="global-pill-grip" aria-hidden="true">⋮⋮</span>` +
          `${icon('sparkles', 13)}<span>${L('AI 整篇指令', 'AI Command')}</span></button>` +
          `<button type="button" class="global-pill-close" data-action="dismiss-global-bar" title="${L('隐藏悬浮按钮（勾选改动项自动出现，或从顶栏「AI 指令」/ 按 G 唤出）', 'Hide floating pill (auto-shows on multi-select, or press G / toolbar button)')}" aria-label="${L('隐藏悬浮按钮', 'Hide floating pill')}">${icon('x', 11)}</button>` +
          `</div>`
        : '') +
      `</div>`
    positionGlobalPill()
    requestAnimationFrame(() => positionGlobalPill())
    return
  }

  globalBarHostEl.classList.remove('collapsed-pill', 'dragging')
  clearGlobalBarInlinePosition()
  const canBatchPushCloud = Boolean(doc.remoteBinding?.cookieConfigured || doc.isLiveCloudBaseline)
  const previewHunkIds = [...selectedHunkIds].slice(0, 12)
  const hiddenHunkSelCount = Math.max(0, selectedHunkIds.size - previewHunkIds.length)
  const selChips =
    selCount > 0
      ? `<div class="global-sel-bar">` +
        `<span class="global-sel-label">${L(`已勾选（${selCount}）：`, `Selected (${selCount}):`)}</span>` +
        previewHunkIds.map((id) => `<span class="tag-pill info">${escapeHtml(id)}</span>`).join('') +
        (hiddenHunkSelCount > 0
          ? `<span class="tag-pill quiet" title="${escapeHtml([...selectedHunkIds].slice(12).join(', '))}">+${hiddenHunkSelCount}</span>`
          : '') +
        [...selectedImageIds].map((id) => `<span class="tag-pill info">${escapeHtml(id)}</span>`).join('') +
        (canBatchPushCloud
          ? `<button class="btn primary sm" data-action="push-selected-cloud"${isBatchPushingCloud ? ' disabled' : ''}>${
              isBatchPushingCloud ? `${icon('loader', 12, 'spin')}${L('推送中…', 'Pushing…')}` : `${icon('cloudUpload', 12)}${L(`仅推已勾选上云 (${selCount})`, `Push Selected (${selCount})`)}`
            }</button>`
          : '') +
        `<button class="btn quiet sm" data-action="clear-batch-sel">${t(loc, 'ed.clearSelection')}</button>` +
        `</div>`
      : ''

  const runningBanner =
    activeGlobalJobs.length > 0
      ? `<div class="global-running-bar">` +
        `<span>${icon('loader', 13, 'spin')}${L(`AI 正在分支（${escapeHtml(doc.branch)}）执行：`, `AI running on ${escapeHtml(doc.branch)}: `)}${escapeHtml(activeGlobalJobs[0].comment.slice(0, 60))}</span>` +
        `<button class="btn quiet sm" data-action="cancel-job" data-job="${escapeHtml(activeGlobalJobs[0].jobId)}">${t(loc, 'app.cancel')}</button>` +
        `</div>`
      : ''

  const snapDrawer =
    showSnapshotsDrawer && snaps.length > 0
      ? `<div class="snapshot-drawer">` +
        `<div class="snapshot-drawer-head"><span>${t(loc, 'ed.snapshotsTitle')} · ${t(loc, 'ed.snapshotsDesc')}</span>${iconBtn('x', t(loc, 'app.close'), 'data-action="toggle-snapshots"')}</div>` +
        `<ul class="snapshot-list">` +
        snaps
          .slice(0, 8)
          .map(
            (s) =>
              `<li>` +
              `<div class="snap-info"><strong>${escapeHtml(s.label)}</strong>` +
              `<span class="snap-meta">${formatCommentTime(s.createdAt)}${s.deltaSummary ? ` · ${escapeHtml(s.deltaSummary)}` : ''}${s.restoredAt ? L(' · 已回退过', ' · restored') : ''}</span></div>` +
              `<button class="btn quiet sm" data-action="restore-snapshot" data-snap="${escapeHtml(s.snapshotId)}"${isRestoringSnapshot ? ' disabled' : ''}>${icon('history', 12)}${t(loc, 'ed.snapshotRestore')}</button>` +
              `</li>`
          )
          .join('') +
        `</ul></div>`
      : ''

  const mentionChips = renderMentionChipsHtml(globalInstructionDraft)
  const canCollapse = selCount === 0 && activeGlobalJobs.length === 0

  globalBarHostEl.hidden = false
  globalBarHostEl.innerHTML =
    snapDrawer +
    runningBanner +
    selChips +
    `<div class="global-input-row">` +
    `<span class="global-bind-badge" title="${escapeHtml(doc.worktreePath)}">${icon('sparkles', 13)}${escapeHtml(doc.branch)}</span>` +
    iconBtn('atSign', L('@ 其他 Bot 协作确认（输入 @ 也可唤起）', 'Mention collaborator Bot (@)'), 'data-action="insert-mention" data-mention-target="global"') +
    `<textarea class="global-textarea" data-global-input rows="1" placeholder="${
      selCount > 0 ? t(loc, 'ed.batchPlaceholder', { count: selCount }) : t(loc, 'ed.globalPlaceholder')
    }">${escapeHtml(globalInstructionDraft)}</textarea>` +
    (snaps.length > 0
      ? `<button class="btn quiet sm" data-action="toggle-snapshots">${icon('history', 13)}${t(loc, 'ed.snapshots')} ${snaps.length}</button>`
      : '') +
    `<button class="btn primary sm" data-action="dispatch-global"${isDispatchingGlobal || resolvedAiEngine === 'none' ? ' disabled' : ''}>` +
    `${isDispatchingGlobal ? `${icon('loader', 12, 'spin')}${t(loc, 'app.loading')}` : `${icon('send', 12)}${selCount > 0 ? t(loc, 'ed.batchDispatchBtn', { count: selCount }) : t(loc, 'ed.dispatchBtn')}`}</button>` +
    (canCollapse
      ? iconBtn('x', L('关闭指令栏（Esc）', 'Close command bar (Esc)'), 'data-action="collapse-global-bar"')
      : '') +
    `</div>` +
    `<div class="composer-mentions global-mentions" data-mention-chips="global"${mentionChips ? '' : ' hidden'}>${mentionChips}</div>`
}

function closeCompareMenu(): void {
  openCompareMenu = null
  if (comparePopoverEl) comparePopoverEl.hidden = true
  renderCompareBar()
}

function positionComparePopover(anchorEl: HTMLElement): void {
  if (!comparePopoverEl) return
  const r = anchorEl.getBoundingClientRect()
  const w = Math.min(340, window.innerWidth - 20)
  comparePopoverEl.style.width = `${w}px`
  const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left))
  comparePopoverEl.style.left = `${left}px`
  comparePopoverEl.style.top = `${r.bottom + 6}px`
}

function formatShortIsoTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatFriendlyRefLabel(doc: ReviewDocument, ref?: string, sha?: string): string {
  const cleanRef = (ref || '').trim()
  const checkpoints = doc.checkpoints ?? []
  const matchedCp = checkpoints.find(
    (cp) => (cleanRef && cp.tag === cleanRef) || (sha && cp.commit.startsWith(sha))
  )
  if (matchedCp) {
    return `#${matchedCp.passNumber} · ${matchedCp.label}`
  }
  const mirror = doc.remoteMirror
  if (mirror && ((cleanRef && cleanRef === mirror.ref) || (sha && mirror.commit.startsWith(sha)))) {
    const stamp = formatShortIsoTime(mirror.syncedAt)
    return stamp ? L(`线上版 (${stamp})`, `Online (${stamp})`) : L('线上版', 'Online')
  }
  if (cleanRef) {
    return cleanRef.replace(/^refs\/(heads|tags)\//, '').replace(/^revise-pass\/[^/]+\//, '#')
  }
  return sha ? sha.slice(0, 7) : ''
}

function isPreviewingOnlineMirror(doc: ReviewDocument | null): boolean {
  if (!doc?.customTargetRef || !doc.remoteMirror) return false
  return (
    doc.customTargetRef === doc.remoteMirror.ref ||
    doc.customTargetRef === doc.remoteMirror.commit ||
    doc.targetRef === doc.remoteMirror.commit
  )
}

function openCompareDropdown(kind: 'base' | 'target', anchorEl: HTMLElement): void {
  if (!currentDoc || isSwitchingBranch) return
  if (openCompareMenu === kind) {
    closeCompareMenu()
    return
  }
  openCompareMenu = kind
  customBaseInputDraft = currentDoc.customBaseRef || ''
  customTargetInputDraft = currentDoc.customTargetRef || ''
  renderCompareBar()
  renderComparePopover(anchorEl)
}

function renderComparePopover(anchorEl?: HTMLElement): void {
  if (!comparePopoverEl || !currentDoc || !openCompareMenu) {
    if (comparePopoverEl) comparePopoverEl.hidden = true
    return
  }
  const doc = currentDoc
  const defBr = doc.defaultBranch || 'main'
  const baseMode = doc.baseMode || 'merge-base'
  const branches = doc.availableBranches ?? []
  const checkpoints = doc.checkpoints ?? []
  const chronological = [...checkpoints].sort((a, b) => a.passNumber - b.passNumber)
  const hasCloudBinding = Boolean(
    doc.remoteBinding || doc.isLiveCloudBaseline || doc.liveCloud?.connected
  )

  if (openCompareMenu === 'base') {
    const item = (opts: {
      action: string
      attrs?: string
      title: string
      desc: string
      meta?: string
      badge?: string
      badgeCls?: 'warn' | 'info' | 'ok' | 'neutral'
      active: boolean
    }) =>
      `<button type="button" class="compare-menu-item${opts.active ? ' active' : ''}" role="menuitemradio" aria-checked="${opts.active}" ` +
      `data-action="${escapeHtml(opts.action)}"${opts.attrs ? ` ${opts.attrs}` : ''}>` +
      `<span class="cm-check">${opts.active ? icon('check', 13) : ''}</span>` +
      `<div class="cm-body">` +
      `<div class="cm-top"><span class="cm-title">${escapeHtml(opts.title)}</span>` +
      (opts.badge ? `<span class="cm-pill ${opts.badgeCls || 'info'}">${escapeHtml(opts.badge)}</span>` : '') +
      (opts.meta ? `<span class="cm-sha">${escapeHtml(opts.meta)}</span>` : '') +
      `</div><div class="cm-desc">${escapeHtml(opts.desc)}</div></div></button>`

    const isOriginInterval = baseMode === 'merge-base' && Boolean(doc.customTargetRef)
    const isCustomNonMilestone =
      baseMode === 'custom' &&
      Boolean(doc.customBaseRef) &&
      !checkpoints.some((cp) => cp.tag === doc.customBaseRef || cp.commit === doc.baseCommit)

    const primaryLiveOrGitItem = hasCloudBinding
      ? item({
          action: 'pick-live-cloud-base',
          title: doc.isOfflineCloudSnapshot
            ? L(
                `🟠 云端离线快照 (${doc.remoteBinding?.platformLabel || 'Overleaf'})`,
                `🟠 Offline Cloud Snapshot (${doc.remoteBinding?.platformLabel || 'Overleaf'})`
              )
            : L(
                `🟢 云端实时原稿 (${doc.remoteBinding?.platformLabel || 'Overleaf'})`,
                `🟢 Live Cloud Manuscript (${doc.remoteBinding?.platformLabel || 'Overleaf'})`
              ),
          desc: doc.isOfflineCloudSnapshot
            ? L(
                '当前未连接实时通道，正基于上次在线云端快照做三方对比（点此立即重连实时）',
                'Using last persisted cloud snapshot for 3-way diff while offline (click to reconnect)'
              )
            : L(
                '实时同步线上协作者光标与输入，仅展示云端与本地工作稿的真实差异',
                'Real-time cloud manuscript with collaborator cursors & live edits'
              ),
          badge: doc.liveCloud?.connected
            ? L('实时在线', 'Live')
            : doc.isOfflineCloudSnapshot
              ? L('离线快照 · 点此重连', 'Offline · Reconnect')
              : L('点击重连', 'Connect'),
          badgeCls: doc.liveCloud?.connected ? 'ok' : doc.isOfflineCloudSnapshot ? 'warn' : 'info',
          active: Boolean(doc.isLiveCloudBaseline)
        })
      : item({
          action: 'pick-base',
          attrs: 'data-base-mode="merge-base"',
          title: L(`📄 本地初始基线 (${defBr})`, `📄 Local Baseline (${defBr})`),
          desc: L('对照本地分支起始版本审阅当前工作稿改动', 'Compare local working draft against branch baseline'),
          meta: doc.baseCommit.slice(0, 7),
          active: !doc.customTargetRef && baseMode === 'merge-base'
        })

    const milestonesHtml =
      chronological.length > 0
        ? `<div class="cm-sep">${L('历史里程碑对比（点选查看相邻阶段改动）', 'Milestone History (Inspect #M → #M+1)')}</div>` +
          [...chronological]
            .reverse()
            .slice(0, 20)
            .map((cp) => {
              const idx = chronological.findIndex((x) => x.tag === cp.tag)
              const nextCp = idx >= 0 ? chronological[idx + 1] ?? null : null
              const active =
                baseMode === 'custom' &&
                (doc.customBaseRef === cp.tag || doc.baseCommit === cp.commit)
              const rangeDesc = nextCp
                ? L(`查看 #${cp.passNumber} → #${nextCp.passNumber}（${nextCp.label}）`, `Inspect #${cp.passNumber} → #${nextCp.passNumber}`)
                : L(`查看 #${cp.passNumber} → 当前工作稿`, `Inspect #${cp.passNumber} → Current Draft`)
              const actorTip = (cp.actorsSummary ?? [])
                .map((a) => `${a.actorName}(${a.count})`)
                .join('、')
              return item({
                action: 'pick-milestone-from-menu',
                attrs: `data-pass-tag="${escapeHtml(cp.tag)}"`,
                title: `#${cp.passNumber} · ${cp.label}`,
                desc: actorTip ? `${rangeDesc} · ${actorTip}` : rangeDesc,
                meta: formatShortIsoTime(cp.createdAt) || cp.shortCommit,
                active
              })
            })
            .join('') +
          item({
            action: 'pick-milestone-from-menu',
            attrs: 'data-pass-tag="__ORIGIN__"',
            title: L(`起点 → #${chronological[0].passNumber}（${chronological[0].label}）`, `Origin → #${chronological[0].passNumber}`),
            desc: L('查看首个里程碑之前完成的初始修改', 'Inspect edits from initial baseline into Milestone #1'),
            active: isOriginInterval
          })
        : ''

    const advancedHtml =
      `<details class="cm-advanced"${isCustomNonMilestone ? ' open' : ''}>` +
      `<summary>${L('指定历史 Commit / Tag 基线', 'Custom Commit / Tag Baseline')}</summary>` +
      `<div class="cm-adv-body">` +
      `<div class="cm-custom-row">` +
      `<input type="text" class="cm-custom-input" data-custom-base-input value="${escapeHtml(isCustomNonMilestone ? customBaseInputDraft : '')}" placeholder="${escapeHtml(L('输入指定 Commit SHA / Tag…', 'Enter Commit SHA / Tag…'))}" />` +
      `<button type="button" class="btn quiet sm" data-action="apply-custom-base">${L('应用', 'Apply')}</button>` +
      `</div></div></details>`

    comparePopoverEl.innerHTML =
      `<div class="cm-head">${L('对比左栏（原稿 / 历史里程碑）', 'Left Column (Manuscript / Milestone)')}</div>` +
      `<div class="cm-list">` +
      primaryLiveOrGitItem +
      milestonesHtml +
      `</div>` +
      advancedHtml
  } else {
    const editableBranches = branches.filter((b) => b.name !== doc.branch && Boolean(b.worktreePath))
    const checkpointsSectionHtml =
      checkpoints.length > 0
        ? `<div class="cm-sep">${L('将右栏切换为历史里程碑快照', 'Inspect Historical Milestone on Right')}</div>` +
          checkpoints
            .slice(0, 20)
            .map((cp) => {
              const active = Boolean(
                doc.customTargetRef &&
                  (doc.customTargetRef === cp.tag || doc.targetRef === cp.commit)
              )
              const dt = formatShortIsoTime(cp.createdAt) || cp.createdAt.slice(0, 10)
              return (
                `<button type="button" class="compare-menu-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" ` +
                `data-action="pick-target-stage" data-custom-target="${escapeHtml(cp.tag)}">` +
                `<span class="cm-check">${active ? icon('check', 13) : ''}</span>` +
                `<div class="cm-body">` +
                `<div class="cm-top"><span class="cm-title">#${cp.passNumber} · ${escapeHtml(cp.label)}</span>` +
                `<span class="cm-sha">${escapeHtml(dt || cp.shortCommit)}</span>` +
                `</div><div class="cm-desc">${escapeHtml(L('只读查看截止该里程碑时的稿件状态', 'Read-only snapshot at this milestone'))}</div></div></button>`
              )
            })
            .join('')
        : ''

    const otherWorktreesHtml =
      editableBranches.length > 0
        ? `<details class="cm-advanced"><summary>${L('切换其他本地工作树分支', 'Other Local Worktrees')}</summary>` +
          `<div class="cm-adv-body">` +
          editableBranches
            .map(
              (b) =>
                `<button type="button" class="compare-menu-item" role="menuitemradio" aria-checked="false" data-action="pick-target" data-branch="${escapeHtml(b.name)}">` +
                `<span class="cm-check"></span>` +
                `<div class="cm-body"><div class="cm-top"><span class="cm-title mono">${escapeHtml(b.name)}</span>` +
                (b.headCommit ? `<span class="cm-sha">${escapeHtml(b.headCommit)}</span>` : '') +
                `</div><div class="cm-desc">${escapeHtml(L('切换到该分支工作树', 'Switch to this worktree'))}</div></div></button>`
            )
            .join('') +
          `</div></details>`
        : ''

    const isLiveDraftActive = !doc.customTargetRef && !doc.isReadOnly
    comparePopoverEl.innerHTML =
      `<div class="cm-head">${L('对比右栏（当前工作稿 / 历史阶段）', 'Right Column (Working Draft / Milestone)')}</div>` +
      `<div class="cm-list">` +
      `<button type="button" class="compare-menu-item${isLiveDraftActive ? ' active' : ''}" role="menuitemradio" aria-checked="${isLiveDraftActive}" data-action="return-live-worktree">` +
      `<span class="cm-check">${isLiveDraftActive ? icon('check', 13) : ''}</span>` +
      `<div class="cm-body">` +
      `<div class="cm-top"><span class="cm-title">${escapeHtml(L('✍️ 当前本地工作稿', '✍️ Current Working Draft'))}</span>` +
      (doc.branch !== defBr ? `<span class="cm-sha">${escapeHtml(doc.branch)}</span>` : '') +
      `</div><div class="cm-desc">${escapeHtml(L('可编辑、编译 PDF、派发 AI Bot 或单段推送到云端', 'Editable draft: compile PDF, run AI Bot, and push blocks to cloud'))}</div></div></button>` +
      checkpointsSectionHtml +
      `</div>` +
      otherWorktreesHtml
  }

  comparePopoverEl.hidden = false
  if (anchorEl) positionComparePopover(anchorEl)
}

function captureLiveBaseBeforePreview(doc: ReviewDocument): void {
  if (!doc.customTargetRef && !savedLiveBaseBeforePreview) {
    savedLiveBaseBeforePreview = {
      baseMode: doc.baseMode || 'merge-base',
      ...(doc.customBaseRef ? { customBaseRef: doc.customBaseRef } : {})
    }
  }
}

async function switchBaseComparison(
  nextBaseMode: BaseRefMode,
  customBaseRef?: string
): Promise<void> {
  if (!currentDoc || isSwitchingBranch) return
  closeCompareMenu()
  isSwitchingBranch = true
  renderCompareBar()
  try {
    const liveWt = currentDoc.liveWorktreePath ?? (currentDoc.isReadOnly ? null : currentDoc.worktreePath)
    const res = await orca.plugin.request('studio.switchComparison', {
      worktreePath: liveWt || currentDoc.worktreePath,
      targetBranch: currentDoc.branch,
      targetWorktreePath: liveWt,
      baseMode: nextBaseMode,
      ...(customBaseRef ? { customBaseRef } : {}),
      ...(currentDoc.customTargetRef ? { customTargetRef: currentDoc.customTargetRef } : {})
    })
    if (!res.ok || !res.document) {
      showToast(`切换基线失败：${res.error || '无效的 Commit 或分支'}`, 'error')
      return
    }
    applyCommentDrafts(res.document)
    currentDoc = res.document
    fullCompareData = null
    fullCompareError = null
    imageAssetsCache.clear()
    pdfMatchCache.clear()
    focusedHunkId = currentDoc.hunks[0]?.hunkId ?? null
    render()
    void loadComments()
    if (paneMode !== 'review-only' && !getActivePdfPath()) {
      void pdfViewer?.showMessage('已切换基线，如需查看 PDF 请点顶栏「编译 PDF」。')
    }
    showToast(`已切换对比基线：${currentDoc.baseLabel || currentDoc.baseCommit.slice(0, 7)}`)
  } finally {
    isSwitchingBranch = false
    renderCompareBar()
  }
}

async function switchStageComparison(opts: {
  baseMode?: BaseRefMode
  customBaseRef?: string
  customTargetRef: string | null
  toastPrefix?: string
}): Promise<void> {
  if (!currentDoc || isSwitchingBranch) return
  closeCompareMenu()
  if (opts.customTargetRef) {
    captureLiveBaseBeforePreview(currentDoc)
  }
  const liveWt = currentDoc.liveWorktreePath ?? (currentDoc.isReadOnly ? null : currentDoc.worktreePath)
  const nextBaseMode = opts.baseMode ?? currentDoc.baseMode ?? 'merge-base'
  const nextCustomBase =
    opts.customBaseRef !== undefined
      ? opts.customBaseRef
      : nextBaseMode === 'custom'
        ? currentDoc.customBaseRef
        : undefined

  isSwitchingBranch = true
  renderCompareBar()
  renderStudioBanners()
  try {
    const res = await orca.plugin.request('studio.switchComparison', {
      worktreePath: liveWt || currentDoc.worktreePath,
      targetBranch: currentDoc.branch,
      targetWorktreePath: liveWt,
      baseMode: nextBaseMode,
      ...(nextCustomBase ? { customBaseRef: nextCustomBase } : {}),
      customTargetRef: opts.customTargetRef
    })
    if (!res.ok || !res.document) {
      showToast(L(`切换阶段对比失败：${res.error || '无效的提交或标签'}`, `Stage compare failed: ${res.error || 'Invalid ref'}`), 'error')
      return
    }
    if (!opts.customTargetRef) {
      savedLiveBaseBeforePreview = null
    }
    applyCommentDrafts(res.document)
    currentDoc = res.document
    fullCompareData = null
    fullCompareError = null
    editingHunkIds.clear()
    inlineEditDrafts.clear()
    openComposerIds.clear()
    selectedHunkIds.clear()
    selectedImageIds.clear()
    imageAssetsCache.clear()
    pdfMatchCache.clear()
    focusedHunkId =
      (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0])?.hunkId ?? null
    syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
    render()
    void loadComments()
    const imgCount = currentDoc.imageChanges?.length ?? 0
    const countText = L(
      `共 ${currentDoc.hunks.length} 处文字改动${imgCount > 0 ? `、${imgCount} 张图片变化` : ''}`,
      `${currentDoc.hunks.length} text hunk(s)${imgCount > 0 ? `, ${imgCount} figure(s)` : ''}`
    )
    if (opts.toastPrefix) {
      showToast(`${opts.toastPrefix}（${countText}）`)
    } else if (currentDoc.customTargetRef) {
      showToast(
        L(
          `只读历史对比：${currentDoc.baseLabel || currentDoc.baseCommit.slice(0, 7)} → ${currentDoc.targetLabel || currentDoc.customTargetRef}（${countText}）`,
          `Read-only history: ${currentDoc.baseLabel || currentDoc.baseCommit.slice(0, 7)} → ${currentDoc.targetLabel || currentDoc.customTargetRef} (${countText})`
        )
      )
    } else {
      showToast(L(`已返回实时工作树 ${currentDoc.branch}（${countText}）`, `Returned to live worktree ${currentDoc.branch} (${countText})`))
    }
  } finally {
    isSwitchingBranch = false
    renderCompareBar()
    renderStudioBanners()
  }
}

async function previewPassIncrement(passTag: string): Promise<void> {
  if (!currentDoc) return
  const cps = currentDoc.checkpoints ?? []
  const idx = cps.findIndex((c) => c.tag === passTag)
  const cp = idx >= 0 ? cps[idx] : null
  if (!cp) {
    await switchStageComparison({ customTargetRef: passTag })
    return
  }
  const prevCp = idx + 1 < cps.length ? cps[idx + 1] : null
  if (prevCp) {
    await switchStageComparison({
      baseMode: 'custom',
      customBaseRef: prevCp.tag,
      customTargetRef: cp.tag,
      toastPrefix: L(
        `回看小轮增量：#${prevCp.passNumber} → #${cp.passNumber}（${cp.label}）`,
        `Pass increment: #${prevCp.passNumber} → #${cp.passNumber} (${cp.label})`
      )
    })
  } else {
    await switchStageComparison({
      baseMode: 'merge-base',
      customBaseRef: undefined,
      customTargetRef: cp.tag,
      toastPrefix: L(
        `回看首小轮增量：分叉点 → #${cp.passNumber}（${cp.label}）`,
        `First pass increment: merge-base → #${cp.passNumber} (${cp.label})`
      )
    })
  }
}

async function previewOnlineUpdates(override?: { mirrorRef?: string; baseCommit?: string }): Promise<void> {
  if (!currentDoc) return
  const mirror = currentDoc.remoteMirror
  const targetRef = override?.mirrorRef || mirror?.ref
  const baseCommit = override?.baseCommit || mirror?.baseCommit
  if (!targetRef) {
    showToast(L('尚未拉取到线上镜像，请先点「检查线上」。', 'No online mirror yet — click "Check Online" first.'), 'error')
    return
  }
  await switchStageComparison({
    baseMode: baseCommit ? 'custom' : 'merge-base',
    customBaseRef: baseCommit || undefined,
    customTargetRef: targetRef,
    toastPrefix: L('只读预览线上改动（未改动主分支与工作树）', 'Read-only preview of online changes (main & worktree untouched)')
  })
}

async function returnToLiveWorktree(): Promise<void> {
  if (!currentDoc) return
  savedLiveBaseBeforePreview = null
  const isCloudProject = Boolean(
    currentDoc.remoteBinding || currentDoc.isLiveCloudBaseline || currentDoc.liveCloud?.connected
  )
  const preferLiveOrPass: BaseRefMode = isCloudProject
    ? 'merge-base'
    : (currentDoc.checkpoints?.length ?? 0) > 0
      ? 'last-pass'
      : 'merge-base'
  await switchStageComparison({
    baseMode: preferLiveOrPass,
    customBaseRef: undefined,
    customTargetRef: null,
    toastPrefix: isCloudProject
      ? L('已返回云端协作视图', 'Returned to Cloud collaboration view')
      : undefined
  })
}

/**
 * User Decision A3: Clicking milestone M sets Left = M and Right = M+1
 * (or Current Working Draft when M is the latest milestone).
 */
async function pickMilestoneForward(passTag: string): Promise<void> {
  if (!currentDoc) return
  const chronological = [...(currentDoc.checkpoints ?? [])].sort((a, b) => a.passNumber - b.passNumber)
  if (passTag === '__ORIGIN__') {
    const first = chronological[0] ?? null
    if (first) {
      await switchStageComparison({
        baseMode: 'merge-base',
        customBaseRef: undefined,
        customTargetRef: first.tag,
        toastPrefix: L(
          `里程碑对比：起点 → #${first.passNumber}（${first.label}）`,
          `Milestone compare: Origin → #${first.passNumber}`
        )
      })
    } else {
      await returnToLiveWorktree()
    }
    return
  }

  const idx = chronological.findIndex((c) => c.tag === passTag)
  if (idx < 0) return
  const cp = chronological[idx]
  const nextCp = chronological[idx + 1] ?? null
  if (nextCp) {
    await switchStageComparison({
      baseMode: 'custom',
      customBaseRef: cp.tag,
      customTargetRef: nextCp.tag,
      toastPrefix: L(
        `里程碑对比：#${cp.passNumber} → #${nextCp.passNumber}（${nextCp.label}）`,
        `Milestone compare: #${cp.passNumber} → #${nextCp.passNumber}`
      )
    })
  } else {
    await switchStageComparison({
      baseMode: 'custom',
      customBaseRef: cp.tag,
      customTargetRef: null,
      toastPrefix: L(
        `里程碑对比：#${cp.passNumber} → 当前工作稿`,
        `Milestone compare: #${cp.passNumber} → Current Draft`
      )
    })
  }
}

async function stepMilestoneTimeline(delta: -1 | 1): Promise<void> {
  if (!currentDoc) return
  const chronological = [...(currentDoc.checkpoints ?? [])].sort((a, b) => a.passNumber - b.passNumber)
  if (chronological.length === 0) return

  // Ordered slots: 0 = Origin -> #1, 1..k-1 = #i -> #(i+1), k = #k -> Current, k+1 = Live Mode
  const totalSlots = chronological.length + 2
  let curSlot = totalSlots - 1
  if (currentDoc.baseMode === 'merge-base' && currentDoc.customTargetRef) {
    curSlot = 0
  } else if (currentDoc.baseMode === 'custom') {
    const bIdx = chronological.findIndex(
      (c) => c.tag === currentDoc!.customBaseRef || c.commit === currentDoc!.baseCommit
    )
    if (bIdx >= 0) curSlot = bIdx + 1
  }

  const nextSlot = Math.max(0, Math.min(totalSlots - 1, curSlot + delta))
  if (nextSlot === curSlot) return
  if (nextSlot === 0) {
    await pickMilestoneForward('__ORIGIN__')
  } else if (nextSlot === totalSlots - 1) {
    await returnToLiveWorktree()
  } else {
    const cp = chronological[nextSlot - 1]
    if (cp) await pickMilestoneForward(cp.tag)
  }
}

async function checkOnlineUpdatesAction(): Promise<void> {
  if (!currentDoc || isCheckingOnline) return
  const liveWt = currentDoc.liveWorktreePath || currentDoc.worktreePath
  isCheckingOnline = true
  renderCompareBar()
  renderStudioBanners()
  try {
    const res = await orca.plugin.request(
      'studio.checkOnlineUpdates',
      { worktreePath: liveWt },
      { timeoutMs: 120_000 }
    )
    if (!res.ok) {
      showToast(L(`检查线上更新失败：${res.error || '未知错误'}`, `Online check failed: ${res.error || 'Unknown error'}`), 'error')
      return
    }
    if (res.remoteMirror?.hasUpdates) {
      dismissedOnlineMirrorCommit = null
    }
    if (currentDoc.customTargetRef) {
      currentDoc.remoteMirror = res.remoteMirror
      renderCompareBar()
      renderStudioBanners()
    } else if (res.document) {
      applyCommentDrafts(res.document)
      currentDoc = res.document
      render()
    }
    if (res.newCommentsCount > 0) {
      void loadComments()
    }
    showToast(res.summary || L('线上版本检查完成。', 'Online version check completed.'))
  } catch (err) {
    showToast(
      L(`检查线上更新异常：${err instanceof Error ? err.message : String(err)}`, `Online check error: ${err instanceof Error ? err.message : String(err)}`),
      'error'
    )
  } finally {
    isCheckingOnline = false
    renderCompareBar()
    renderStudioBanners()
  }
}

async function mergeOnlineUpdatesAction(): Promise<void> {
  if (!currentDoc || isMergingOnline) return
  const liveWt = currentDoc.liveWorktreePath ?? (currentDoc.isReadOnly ? null : currentDoc.worktreePath)
  if (!liveWt) {
    showToast(L('当前分支没有可编辑工作树，请先创建 Worktree 再合入线上改动。', 'Create an editable worktree for this branch before merging online updates.'), 'error')
    return
  }
  const mirror = currentDoc.remoteMirror
  const stamp = formatShortIsoTime(mirror?.syncedAt)
  const fileCount = mirror?.changedFiles?.length ?? 0
  const defBr = currentDoc.defaultBranch || 'main'
  const confirmed = await showConfirmDialog({
    title: L('安全合入线上改动到当前分支', 'Safely Merge Online Updates'),
    message: L(
      `将把线上只读镜像${stamp ? `（${stamp}）` : ''}${fileCount > 0 ? `的 ${fileCount} 个变动文件` : ''}三方合入当前工作树分支「${currentDoc.branch}」：\n\n• 合入前自动创建安全快照，随时可一键无损回退\n• 绝不修改主分支 ${defBr}，也不必开启新大轮\n• 无冲突时自动记为一个新的「线上同步」小轮里程碑，并完整保留你当前的未提交改动\n• 若同一段落有重叠冲突，将自动安全回滚零改动`,
      `3-way merge the read-only online mirror${stamp ? ` (${stamp})` : ''} into branch "${currentDoc.branch}":\n\n• Creates a safety snapshot first for 1-click rollback\n• Never mutates ${defBr} or forces a new major round\n• Auto-tags a new "Online Sync" pass checkpoint on clean merge while keeping uncommitted edits intact\n• Auto-rolls back with zero changes if overlapping conflicts occur`
    ),
    confirmLabel: L('安全合入', 'Safe Merge')
  })
  if (!confirmed) return

  isMergingOnline = true
  renderCompareBar()
  renderStudioBanners()
  try {
    const res = await orca.plugin.request(
      'studio.mergeOnlineUpdates',
      {
        worktreePath: liveWt,
        allowConflictMarkers: false,
        switchBaseToCheckpoint: true
      },
      { timeoutMs: 120_000 }
    )
    if (!res.ok) {
      if (res.hasConflicts && !res.requiresCleanWorktree) {
        const filesHint =
          res.conflictedFiles && res.conflictedFiles.length > 0
            ? `\n\n${L('冲突文件：', 'Conflicted files: ')}${res.conflictedFiles.join(', ')}`
            : ''
        const forceMarkers = await showConfirmDialog({
          title: L('检测到同段重叠冲突（已安全回滚）', 'Overlapping Conflicts Detected (Rolled Back)'),
          message:
            (res.error || L('本地修改与线上版本存在重叠冲突，已自动回滚未改动任何文件。', 'Local edits overlap with online changes; safely rolled back.')) +
            filesHint +
            L(
              '\n\n你可以点「取消」先去查看线上改动，或点「保留冲突标记合入」在工作树里写入标准 Git 冲突标记（<<<<<<< / ======= / >>>>>>>）后手动或交由 Bot 融合（已存安全快照可随时回退）。',
              '\n\nClick Cancel to inspect the online diff first, or choose "Merge with Conflict Markers" to resolve manually or with an AI Bot (rollback snapshot saved).'
            ),
          confirmLabel: L('保留冲突标记合入', 'Merge with Conflict Markers'),
          danger: true
        })
        if (!forceMarkers) {
          return
        }
        const retryRes = await orca.plugin.request(
          'studio.mergeOnlineUpdates',
          {
            worktreePath: liveWt,
            allowConflictMarkers: true,
            switchBaseToCheckpoint: true
          },
          { timeoutMs: 120_000 }
        )
        if (!retryRes.ok) {
          showToast(retryRes.error || L('带冲突标记合入失败。', 'Conflict-marker merge failed.'), 'error')
          return
        }
        savedLiveBaseBeforePreview = null
        dismissedOnlineMirrorCommit = null
        if (retryRes.document) {
          applyCommentDrafts(retryRes.document)
          currentDoc = retryRes.document
          imageAssetsCache.clear()
          pdfMatchCache.clear()
          syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
          render()
          void loadComments()
        }
        showToast(retryRes.summary || L('已保留冲突标记合入，请解决冲突。', 'Merged with conflict markers.'))
        return
      }
      showToast(res.error || L('合入线上改动失败。', 'Failed to merge online updates.'), 'error')
      return
    }

    savedLiveBaseBeforePreview = null
    dismissedOnlineMirrorCommit = null
    if (res.document) {
      applyCommentDrafts(res.document)
      currentDoc = res.document
      editingHunkIds.clear()
      inlineEditDrafts.clear()
      openComposerIds.clear()
      selectedHunkIds.clear()
      selectedImageIds.clear()
      imageAssetsCache.clear()
      pdfMatchCache.clear()
      focusedHunkId =
        (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0])?.hunkId ?? null
      syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
      render()
      void loadComments()
    }
    showToast(res.summary || L('已安全合入线上改动。', 'Online updates merged safely.'))
  } catch (err) {
    showToast(
      L(`合入线上改动异常：${err instanceof Error ? err.message : String(err)}`, `Online merge error: ${err instanceof Error ? err.message : String(err)}`),
      'error'
    )
  } finally {
    isMergingOnline = false
    renderCompareBar()
    renderStudioBanners()
  }
}

async function switchTargetBranch(nextBranch: string): Promise<void> {
  if (!currentDoc || isSwitchingBranch) return
  closeCompareMenu()
  if (nextBranch === currentDoc.branch && !currentDoc.customTargetRef) return
  if (nextBranch === currentDoc.branch && currentDoc.customTargetRef) {
    await returnToLiveWorktree()
    return
  }
  const branchInfo = (currentDoc.availableBranches ?? []).find((b) => b.name === nextBranch)
  isSwitchingBranch = true
  renderCompareBar()
  try {
    const res = await orca.plugin.request('studio.switchComparison', {
      worktreePath: currentDoc.repoRoot || currentDoc.worktreePath,
      targetBranch: nextBranch,
      targetWorktreePath: branchInfo?.worktreePath ?? null,
      baseMode: currentDoc.baseMode || 'merge-base',
      ...(currentDoc.customBaseRef ? { customBaseRef: currentDoc.customBaseRef } : {}),
      customTargetRef: null
    })
    if (!res.ok || !res.document) {
      showToast(`切换分支失败：${res.error || '未知错误'}`, 'error')
      return
    }
    savedLiveBaseBeforePreview = null
    const prevBranch = currentDoc?.branch
    applyCommentDrafts(res.document)
    currentDoc = res.document
    fullCompareData = null
    fullCompareError = null
    editingHunkIds.clear()
    inlineEditDrafts.clear()
    openComposerIds.clear()
    selectedHunkIds.clear()
    selectedImageIds.clear()
    imageAssetsCache.clear()
    pdfMatchCache.clear()
    focusedHunkId =
      (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0])?.hunkId ?? null
    syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
    render()
    void loadComments()
    void orca.plugin
      .request('studio.getJobs', { worktreePath: currentDoc.worktreePath })
      .then((jr) => {
        applyIncomingJobs(jr.jobs)
        render()
      })
      .catch(() => {})
    if (paneMode !== 'review-only' && prevBranch !== currentDoc.branch) {
      if (getActivePdfPath()) {
        void ensurePdfLoaded(true)
      } else {
        void pdfViewer?.showMessage(`分支 ${currentDoc.branch} 尚未编译 PDF，请点顶栏「编译 PDF」。`)
      }
    }
    const imgCount = currentDoc.imageChanges?.length ?? 0
    showToast(
      `已切换到 ${currentDoc.branch}${currentDoc.isReadOnly ? '（只读对比）' : ''}，共 ${currentDoc.hunks.length} 处文字改动` +
        (imgCount > 0 ? `、${imgCount} 张图片变化` : '')
    )
  } finally {
    isSwitchingBranch = false
    renderCompareBar()
  }
}

function renderStudioBanners(): void {
  if (!studioBannerHostEl) return
  if (!currentDoc || !currentDoc.worktreePath) {
    studioBannerHostEl.hidden = true
    studioBannerHostEl.innerHTML = ''
    return
  }
  const doc = currentDoc
  const defBr = doc.defaultBranch || 'main'
  const mirror = doc.remoteMirror ?? null
  const previewingOnline = isPreviewingOnlineMirror(doc)
  const banners: string[] = []

  if (doc.customTargetRef) {
    const baseText =
      doc.baseMode === 'custom'
        ? formatFriendlyRefLabel(doc, doc.customBaseRef, doc.baseCommit)
        : doc.baseLabel || doc.baseCommit.slice(0, 7)
    const targetText = doc.targetLabel || formatFriendlyRefLabel(doc, doc.customTargetRef, doc.headCommit)
    const imgCount = doc.imageChanges?.length ?? 0
    const summaryCounts = L(
      `${doc.hunks.length} 处文字${imgCount > 0 ? ` · ${imgCount} 张图` : ''}`,
      `${doc.hunks.length} hunk(s)${imgCount > 0 ? ` · ${imgCount} fig(s)` : ''}`
    )
    const canMergeFromPreview = Boolean(previewingOnline && mirror?.hasUpdates && doc.liveWorktreePath)
    banners.push(
      `<div class="studio-banner ${previewingOnline ? 'online-preview' : 'history'}">` +
        `<div class="studio-banner-main">` +
        `<span class="studio-banner-ico">${icon(previewingOnline ? 'cloudUpload' : 'history', 14)}</span>` +
        `<div class="studio-banner-copy">` +
        `<strong>${escapeHtml(
          previewingOnline
            ? L('只读预览线上新改动', 'Read-Only Preview of Online Changes')
            : L('只读历史阶段对比', 'Read-Only Stage Comparison')
        )}</strong>` +
        `<span class="studio-banner-range">${escapeHtml(baseText)} <code>${escapeHtml(doc.baseCommit.slice(0, 7))}</code> → ${escapeHtml(targetText)} <code>${escapeHtml(doc.headCommit)}</code>（${escapeHtml(summaryCounts)}）</span>` +
        `<span class="studio-banner-sub">${escapeHtml(
          L('工作树文件与已有采纳记录均完好不受影响。', 'Your live worktree edits and review decisions remain untouched.')
        )}</span>` +
        `</div></div>` +
        `<div class="studio-banner-actions">` +
        (canMergeFromPreview
          ? `<button type="button" class="btn primary sm" data-action="merge-online-updates"${isMergingOnline || isSwitchingBranch ? ' disabled' : ''}>` +
            `${isMergingOnline ? `${icon('loader', 12, 'spin')}${L('合入中…', 'Merging…')}` : `${icon('gitMerge', 12)}${L('安全合入当前分支', 'Safe Merge into Branch')}`}</button>`
          : '') +
        `<button type="button" class="btn ${canMergeFromPreview ? 'quiet' : 'primary'} sm" data-action="return-live-worktree"${isSwitchingBranch ? ' disabled' : ''}>` +
        `${icon('undo', 12)}${escapeHtml(L(`返回工作树 (${doc.branch})`, `Return to ${doc.branch}`))}</button>` +
        `</div></div>`
    )
  }

  if (doc.isOfflineCloudSnapshot && !doc.customTargetRef && !doc.isReadOnly) {
    const snapStamp = formatShortIsoTime(doc.offlineCloudSnapshotAt)
    const errReason = doc.liveCloud?.error ? `${doc.liveCloud.error} · ` : ''
    banners.push(
      `<div class="studio-banner offline-snapshot">` +
        `<div class="studio-banner-main">` +
        `<span class="studio-banner-ico">${icon('cloud', 14)}</span>` +
        `<div class="studio-banner-copy">` +
        `<strong>${escapeHtml(
          L(
            `云端实时通道未连接${snapStamp ? ` · 当前基于上次在线快照（${snapStamp}）对比` : ' · 当前基于上次在线云端快照对比'}`,
            `Live Cloud offline${snapStamp ? ` · Comparing against last cloud snapshot (${snapStamp})` : ' · Comparing against last cloud snapshot'}`
          )
        )}</strong>` +
        `<span class="studio-banner-sub">${escapeHtml(
          L(
            `${errReason}你仍可正常审阅、编译 PDF 或让 Bot 改稿；网络恢复后将自动重连同步。`,
            `${errReason}You can continue reviewing, compiling PDFs, or running AI Bots offline; auto-reconnects when online.`
          )
        )}</span>` +
        `</div></div>` +
        `<div class="studio-banner-actions">` +
        `<button type="button" class="btn primary sm" data-action="connect-live-cloud"${isConnectingLive || doc.liveCloud?.connecting ? ' disabled' : ''}>` +
        `${isConnectingLive || doc.liveCloud?.connecting ? `${icon('loader', 12, 'spin')}${L('重连中…', 'Reconnecting…')}` : `${icon('refresh', 12)}${L('立即重连云端', 'Reconnect Now')}`}</button>` +
        `<button type="button" class="btn quiet sm" data-action="open-sync-modal">${icon('settings', 12)}${L('云端设置', 'Cloud Settings')}</button>` +
        `</div></div>`
    )
  }

  // Permanently retire legacy pre-v1.0 offline-mirror yellow banner (`检测到线上新改动 · 已隔离存于只读镜像`)
  // on any project bound to Overleaf / online LaTeX.
  const suppressLegacyOfflineMirrorBanner = Boolean(
    doc.isLiveCloudBaseline ||
      doc.isOfflineCloudSnapshot ||
      doc.liveCloud?.connected ||
      doc.liveCloud?.connecting ||
      doc.remoteBinding
  )
  if (
    mirror?.hasUpdates &&
    !suppressLegacyOfflineMirrorBanner &&
    !previewingOnline &&
    dismissedOnlineMirrorCommit !== mirror.commit
  ) {
    const stamp = formatShortIsoTime(mirror.syncedAt)
    const previewFiles = mirror.changedFiles.slice(0, 3)
    const extraCount = Math.max(0, mirror.changedFiles.length - previewFiles.length)
    const canMerge = Boolean(doc.liveWorktreePath || !doc.isReadOnly)
    banners.push(
      `<div class="studio-banner online-update">` +
        `<div class="studio-banner-main">` +
        `<span class="studio-banner-ico">${icon('cloudUpload', 14)}</span>` +
        `<div class="studio-banner-copy">` +
        `<strong>${escapeHtml(
          L(
            `检测到线上新改动${stamp ? `（${stamp}）` : ''} · ${mirror.changedFiles.length} 个文件`,
            `Online updates available${stamp ? ` (${stamp})` : ''} · ${mirror.changedFiles.length} file(s)`
          )
        )}</strong>` +
        `<span class="studio-banner-files">${previewFiles.map((f) => `<code>${escapeHtml(f)}</code>`).join(' ')}${extraCount > 0 ? ` <span class="studio-banner-sub">+${extraCount}</span>` : ''}</span>` +
        `<span class="studio-banner-sub">${escapeHtml(
          L(
            `已隔离存于只读镜像（未改动 ${defBr}），可先逐条查看，再一键合入当前分支记为新小轮。`,
            `Stored in a read-only mirror (${defBr} untouched). Preview changes first or safely merge as a new pass.`
          )
        )}</span>` +
        `</div></div>` +
        `<div class="studio-banner-actions">` +
        `<button type="button" class="btn sm" data-action="preview-online-updates"${isSwitchingBranch || isMergingOnline ? ' disabled' : ''}>${icon('history', 12)}${L('查看线上改动', 'Preview Online')}</button>` +
        (canMerge
          ? `<button type="button" class="btn primary sm" data-action="merge-online-updates"${isMergingOnline || isSwitchingBranch ? ' disabled' : ''}>` +
            `${isMergingOnline ? `${icon('loader', 12, 'spin')}${L('合入中…', 'Merging…')}` : `${icon('gitMerge', 12)}${L('安全合入当前分支', 'Safe Merge')}`}</button>`
          : '') +
        `<button type="button" class="btn quiet sm" data-action="check-online-updates"${isCheckingOnline ? ' disabled' : ''} title="${escapeHtml(L('重新从线上只读拉取一次', 'Re-check online mirror'))}">${isCheckingOnline ? icon('loader', 12, 'spin') : icon('refresh', 12)}</button>` +
        `<button type="button" class="btn quiet sm" data-action="dismiss-online-banner" title="${escapeHtml(L('暂不提示此线上版本（有更新版本时会自动再提示）', 'Dismiss for this online commit'))}">${icon('x', 12)}</button>` +
        `</div></div>`
    )
  }

  if (banners.length === 0) {
    studioBannerHostEl.hidden = true
    studioBannerHostEl.innerHTML = ''
    return
  }
  studioBannerHostEl.hidden = false
  studioBannerHostEl.innerHTML = banners.join('')
}

function renderCompareBar(): void {
  if (!compareBarHostEl) return
  if (!currentDoc || !currentDoc.worktreePath) {
    compareBarHostEl.hidden = true
    compareBarHostEl.innerHTML = ''
    return
  }
  const doc = currentDoc
  const defBr = doc.defaultBranch || 'main'
  const baseMode = doc.baseMode || 'merge-base'
  const latestCp = (doc.checkpoints ?? [])[0] ?? null
  const loc = uiLocale()

  const baseShortLabel = doc.isLiveCloudBaseline
    ? doc.isOfflineCloudSnapshot
      ? L('🟠 云端离线快照', '🟠 Cloud Snapshot')
      : L('🟢 云端实时原稿', '🟢 Live Cloud')
    : baseMode === 'custom'
      ? `🕒 ${formatFriendlyRefLabel(doc, doc.customBaseRef, doc.baseCommit).slice(0, 24)}`
      : baseMode === 'last-pass' && latestCp
        ? L(`🕒 #${latestCp.passNumber} 之后`, `🕒 Since #${latestCp.passNumber}`)
        : L(`📄 本地基线 (${defBr})`, `📄 Baseline (${defBr})`)

  const targetDisplayLabel = doc.customTargetRef
    ? `🕒 ${(doc.targetLabel || formatFriendlyRefLabel(doc, doc.customTargetRef, doc.headCommit)).slice(0, 24)}`
    : doc.isReadOnly
      ? `${doc.branch} (${L('只读', 'Read-only')})`
      : doc.branch !== defBr
        ? L(`✍️ 本地工作稿 · ${doc.branch}`, `✍️ Working Draft · ${doc.branch}`)
        : L('✍️ 本地工作稿', '✍️ Working Draft')

  const aiSummonBtnHtml =
    !doc.isReadOnly && (resolvedAiEngine !== 'none' || (doc.recentSnapshots?.length ?? 0) > 0)
      ? `<button class="btn quiet sm${isGlobalBarShouldExpand() ? ' active' : ''}" data-action="toggle-global-bar" title="${L('唤出 / 收起 AI 整篇指令栏（快捷键 G）；勾选改动项时也会自动出现', 'Toggle global AI command bar (shortcut G); auto-opens on multi-select')}">${icon('sparkles', 12)}${L('AI 指令', 'AI Bar')}</button>`
      : ''

  const liveState = doc.liveCloud ?? null
  const onlineCollabs = (liveState?.collaborators ?? []).filter((c) => c.connected && !c.isSelf)
  let livePresenceHtml = ''
  if (liveState?.connected) {
    if (onlineCollabs.length > 0) {
      livePresenceHtml =
        `<div class="live-collab-strip" role="group" aria-label="${L('在线协作者', 'Online collaborators')}">` +
        onlineCollabs
          .slice(0, 5)
          .map((c) => {
            const shortFile = c.file ? c.file.split('/').pop() || c.file : ''
            const typing = Date.now() - c.lastActiveAt < 18_000
            const posText = shortFile ? ` · ${shortFile}${c.row ? `:L${c.row}` : ''}` : c.row ? ` · L${c.row}` : ''
            return (
              `<button type="button" class="collab-pill${typing ? ' is-typing' : ''}" style="--collab-color:${escapeHtml(c.color)}" ` +
              `data-action="jump-collaborator" data-collab-id="${escapeHtml(c.clientId)}" data-file="${escapeHtml(c.file || doc.mainTex)}" data-row="${c.row ?? 1}" ` +
              `title="${escapeHtml(L(`点击直接定位到 ${c.name} 的实时光标位置`, `Jump directly to ${c.name}'s live cursor`))}">` +
              `<span class="collab-dot"></span>` +
              `<strong>${escapeHtml(c.name)}</strong>` +
              `<span class="collab-loc">${escapeHtml(posText)}</span>` +
              (typing ? `<span class="collab-typing">${L('输入中', 'typing')}</span>` : '') +
              `</button>`
            )
          })
          .join('') +
        `</div>`
    } else {
      livePresenceHtml = `<span class="live-presence-idle" title="${L('已与云端保持实时 Socket.IO 连接，协作者上线或编辑时会立即显示光标与内容', 'Connected to Overleaf via live Socket.IO')}">🟢 ${L('云端在线', 'Cloud Live')}</span>`
    }
  } else if (
    (doc.remoteBinding?.cookieConfigured || doc.isOfflineCloudSnapshot) &&
    !doc.isReadOnly &&
    !doc.customTargetRef
  ) {
    const btnLabel = doc.isOfflineCloudSnapshot
      ? L('离线快照 · 重连', 'Offline · Reconnect')
      : L('连接云端', 'Connect')
    livePresenceHtml =
      `<button type="button" class="btn quiet sm live-connect-btn" data-action="connect-live-cloud"${isConnectingLive ? ' disabled' : ''} title="${escapeHtml(liveState?.error || L('重连 Overleaf 实时协同通道，同步最新线上内容与协作者光标', 'Connect live Overleaf channel for collaborator cursors & real-time sync'))}">` +
      `${isConnectingLive || liveState?.connecting ? `${icon('loader', 12, 'spin')}${L('连接云端…', 'Connecting…')}` : `${icon('cloud', 12)}${btnLabel}`}</button>`
  }

  const hasTimelineContent =
    (doc.checkpoints?.length ?? 0) > 0 ||
    Boolean(doc.customTargetRef) ||
    doc.baseMode === 'custom' ||
    (doc.provenanceEntries?.length ?? 0) > 0
  const timelineToggleBtn = hasTimelineContent
    ? `<button type="button" class="btn quiet sm${showTimelineBar ? ' active' : ''}" data-action="toggle-timeline-bar" title="${L('展开 / 收起线性里程碑时间线与修改人筛选', 'Toggle milestone timeline & actor filter')}">${icon('history', 12)}${L('时间线', 'Timeline')}</button>`
    : ''

  const acceptedUnpushedHunks = doc.isLiveCloudBaseline
    ? doc.hunks.filter((h) => h.status === 'accepted' && h.liveDirection === 'local-to-cloud')
    : []
  const cloudIncomingHunks = doc.isLiveCloudBaseline
    ? doc.hunks.filter((h) => h.liveDirection === 'cloud-to-local')
    : []
  const absorbIncomingBtnHtml =
    cloudIncomingHunks.length > 0 && !doc.isReadOnly
      ? `<button type="button" class="btn primary sm cloud-absorb-top-btn" data-action="absorb-all-cloud" title="${L('一键将所有无冲突的云端新修改同步到本地工作稿', 'Sync all untouched incoming cloud edits into local draft')}">${icon('download', 12)}${L(`同步云端 (${cloudIncomingHunks.length})`, `Sync Cloud (${cloudIncomingHunks.length})`)}</button>`
      : ''
  const pushAcceptedBtnHtml =
    acceptedUnpushedHunks.length > 0 && !doc.isReadOnly
      ? `<button type="button" class="btn primary sm" data-action="push-accepted-cloud"${isBatchPushingCloud ? ' disabled' : ''} title="${L('一键将所有已标记保留的改动块无损推上云端', 'Push all locally accepted hunks to Overleaf')}">${icon('cloudUpload', 12)}${L(`推已审上云 (${acceptedUnpushedHunks.length})`, `Push Kept (${acceptedUnpushedHunks.length})`)}</button>`
      : ''

  const roundBtnBadge = latestCp ? ` <span class="round-pass-badge">#${latestCp.passNumber}</span>` : ''
  const closeoutTools = (doc.customTargetRef || doc.baseMode === 'custom') && (doc.liveWorktreePath || !doc.isReadOnly)
    ? `<span class="ro-pill">${icon('history', 12)}${L('历史回看', 'History View')}</span>` +
      timelineToggleBtn +
      `<button class="btn primary sm" data-action="return-live-worktree"${isSwitchingBranch ? ' disabled' : ''}>` +
      `${icon('undo', 12)}${escapeHtml(L('返回实时协作', 'Return Live'))}</button>`
    : doc.isReadOnly
      ? `<span class="ro-pill">${icon('alert', 12)}${L('只读对比', 'Read-only')}</span>` +
        timelineToggleBtn +
        `<button class="btn primary sm" data-action="create-worktree"${isCreatingWorktree ? ' disabled' : ''}>` +
        `${isCreatingWorktree ? `${icon('loader', 12, 'spin')}${t(loc, 'app.loading')}` : `${icon('branch', 12)}${t(loc, 'ed.createWorktreeBtn')}`}</button>`
      : (livePresenceHtml ? `${livePresenceHtml}<span class="tool-sep"></span>` : '') +
        absorbIncomingBtnHtml +
        pushAcceptedBtnHtml +
        aiSummonBtnHtml +
        timelineToggleBtn +
        `<button class="btn quiet sm round-trigger" data-action="open-round-modal"${isGitClosing || roundBusy ? ' disabled' : ''} title="${L('在当前分支打一个版本里程碑，方便随时回看相邻两次里程碑之间的修改', 'Record a linear milestone snapshot')}">${icon('flag', 12)}${L('记里程碑', 'Milestone')}${roundBtnBadge}</button>` +
        `<button class="btn quiet sm sync-trigger" data-action="open-sync-modal" title="${L('Overleaf 实时协同设置、图片与整文件推送', 'Overleaf live collaboration settings & figure/file sync')}">${icon('cloud', 12)}${doc.remoteBinding ? L('云端', 'Cloud') : L('绑定云端', 'Bind Cloud')}</button>`

  compareBarHostEl.hidden = false
  compareBarHostEl.innerHTML =
    `<div class="compare-group">` +
    `<div class="compare-rail">` +
    `<button type="button" class="compare-picker-btn${openCompareMenu === 'base' ? ' open' : ''}${doc.isLiveCloudBaseline ? ' is-live-cloud' : ''}" data-action="open-base-menu" aria-haspopup="menu" aria-expanded="${openCompareMenu === 'base'}"${isSwitchingBranch ? ' disabled' : ''} title="${L('切换左栏：云端实时原稿 或 历史里程碑', 'Switch left column: Live Cloud or Historical Milestone')}">` +
    `<span class="picker-v">${escapeHtml(baseShortLabel)}</span>` +
    `${icon('chevronDown', 12, 'picker-chev')}` +
    `</button>` +
    `<span class="compare-arrow">${icon('arrowRight', 13)}</span>` +
    `<button type="button" class="compare-picker-btn${openCompareMenu === 'target' ? ' open' : ''}" data-action="open-target-menu" aria-haspopup="menu" aria-expanded="${openCompareMenu === 'target'}"${isSwitchingBranch ? ' disabled' : ''} title="${L('切换右栏：当前本地工作稿 或 历史目标阶段', 'Switch right column: Working Draft or Historical Milestone')}">` +
    `<span class="picker-v">${escapeHtml(targetDisplayLabel)}</span>` +
    `${icon('chevronDown', 12, 'picker-chev')}` +
    `</button>` +
    `</div>` +
    `</div>` +
    `<div class="compare-right">${closeoutTools}</div>`
}

function renderTimelineBar(): void {
  if (!timelineBarHostEl) return
  if (!currentDoc || !currentDoc.worktreePath || !showTimelineBar) {
    timelineBarHostEl.hidden = true
    timelineBarHostEl.innerHTML = ''
    return
  }
  const doc = currentDoc
  const chronological = [...(doc.checkpoints ?? [])].sort((a, b) => a.passNumber - b.passNumber)
  const isInspectingMilestone = Boolean(doc.customTargetRef) || doc.baseMode === 'custom'
  const actorCounts: Record<ProvenanceActorKind, number> = {
    'cloud-collaborator': 0,
    'ai-bot': 0,
    'local-author': 0,
    merged: 0
  }
  for (const h of doc.hunks) {
    if (h.actorKind) actorCounts[h.actorKind] = (actorCounts[h.actorKind] ?? 0) + 1
  }
  const activeActorKinds = Object.values(actorCounts).filter((n) => n > 0).length
  if (chronological.length === 0 && !isInspectingMilestone && activeActorKinds <= 1 && actorFilter === 'all') {
    timelineBarHostEl.hidden = true
    timelineBarHostEl.innerHTML = ''
    return
  }

  const isOriginActive = doc.baseMode === 'merge-base' && Boolean(doc.customTargetRef)
  const isLiveNodeActive = !doc.customTargetRef && doc.baseMode !== 'custom'

  const nodesHtml: string[] = []
  if (chronological.length > 0) {
    nodesHtml.push(
      `<button type="button" class="tl-node${isOriginActive ? ' active' : ''}" data-action="timeline-pick-milestone" data-pass-tag="__ORIGIN__" title="${L(`点击查看：起点 → #${chronological[0].passNumber} 之间的改动`, `Inspect Origin → #${chronological[0].passNumber}`)}">` +
        `<span class="tl-dot origin"></span><span class="tl-label">${L('起点', 'Origin')}</span></button>`
    )
    for (let i = 0; i < chronological.length; i += 1) {
      const cp = chronological[i]
      const nextCp = chronological[i + 1] ?? null
      const active =
        doc.baseMode === 'custom' &&
        (doc.customBaseRef === cp.tag || doc.baseCommit === cp.commit)
      const isCloudSync = cp.kind === 'cloud-sync'
      const actorTip = (cp.actorsSummary ?? [])
        .map((a) => `${a.actorName}(${a.count})`)
        .join('、')
      const rangeTip = nextCp
        ? L(`点击查看 #${cp.passNumber} → #${nextCp.passNumber}（${nextCp.label}）改了什么`, `Click to inspect #${cp.passNumber} → #${nextCp.passNumber}`)
        : L(`点击查看 #${cp.passNumber} → 当前工作稿 改了什么`, `Click to inspect #${cp.passNumber} → Current Draft`)
      const fullTip = [cp.label, actorTip ? `修改人：${actorTip}` : '', rangeTip].filter(Boolean).join(' · ')
      const shortLabel = cp.label.length > 14 ? `${cp.label.slice(0, 14)}…` : cp.label
      nodesHtml.push(
        `<span class="tl-track"></span>` +
          `<button type="button" class="tl-node${active ? ' active' : ''}${isCloudSync ? ' cloud-sync' : ''}" data-action="timeline-pick-milestone" data-pass-tag="${escapeHtml(cp.tag)}" title="${escapeHtml(fullTip)}">` +
          `<span class="tl-dot">${isCloudSync ? '☁️' : ''}</span>` +
          `<span class="tl-num">#${cp.passNumber}</span>` +
          `<span class="tl-label">${escapeHtml(shortLabel)}</span>` +
          `</button>`
      )
    }
    nodesHtml.push(`<span class="tl-track"></span>`)
  }

  nodesHtml.push(
    `<button type="button" class="tl-node live-head${isLiveNodeActive ? ' active' : ''}" data-action="return-live-worktree" title="${L('返回当前实时协作与工作稿', 'Return to live collaboration & working draft')}">` +
      `<span class="tl-dot live"></span>` +
      `<span class="tl-label">${doc.liveCloud?.connected ? L('🟢 实时协作', '🟢 Live Collab') : L('✍️ 当前工作稿', '✍️ Current Draft')}</span>` +
      `</button>`
  )

  const stepControlsHtml =
    chronological.length > 0 && isInspectingMilestone
      ? `<div class="tl-step-group">` +
        `<button type="button" class="btn quiet sm" data-action="timeline-step-prev"${isSwitchingBranch ? ' disabled' : ''} title="${L('查看上一段相邻里程碑差异', 'Previous milestone interval')}">◀ ${L('上一段', 'Prev')}</button>` +
        `<button type="button" class="btn quiet sm" data-action="timeline-step-next"${isSwitchingBranch ? ' disabled' : ''} title="${L('查看下一段相邻里程碑差异', 'Next milestone interval')}">${L('下一段', 'Next')} ▶</button>` +
        `<button type="button" class="btn primary sm" data-action="return-live-worktree"${isSwitchingBranch ? ' disabled' : ''}>🟢 ${L('返回实时协作', 'Return Live')}</button>` +
        `</div>`
      : ''

  const actorPill = (kind: ActorFilterKind, label: string, count?: number) => {
    if (kind !== 'all' && (!count || count <= 0) && actorFilter !== kind) return ''
    return (
      `<button type="button" class="actor-filter-btn${actorFilter === kind ? ' active' : ''}" data-actor-filter="${kind}" aria-pressed="${actorFilter === kind}">` +
      `${label}${count !== undefined ? `<span class="tab-count">${count}</span>` : ''}</button>`
    )
  }

  const actorBarHtml =
    `<div class="tl-actors" role="group" aria-label="${L('按修改人筛选', 'Filter by author')}">` +
    actorPill('all', L('全部修改人', 'All'), doc.hunks.length) +
    actorPill('cloud-collaborator', `☁️ ${L('线上协作者', 'Cloud')}`, actorCounts['cloud-collaborator']) +
    actorPill('ai-bot', '🤖 Bot', actorCounts['ai-bot']) +
    actorPill('local-author', `✍️ ${L('手动', 'Manual')}`, actorCounts['local-author']) +
    actorPill('merged', `🔀 ${L('碰撞', 'Conflict')}`, actorCounts.merged) +
    `</div>`

  timelineBarHostEl.hidden = false
  timelineBarHostEl.innerHTML =
    `<div class="tl-rail">${nodesHtml.join('')}</div>` +
    `<div class="tl-right">${stepControlsHtml}${actorBarHtml}</div>`
}

function suggestNextRoundBranchClient(currentBranch: string): string {
  const trimmed = currentBranch.trim()
  if (!trimmed || trimmed === 'main' || trimmed === 'master' || trimmed === 'HEAD') {
    return 'revise/R1'
  }
  const m = /^(.*?)(\d+)$/.exec(trimmed)
  if (m) return `${m[1]}${Number(m[2]) + 1}`
  return `${trimmed}-r2`
}

function openRoundModal(): void {
  if (!currentDoc || currentDoc.isReadOnly) return
  showRoundModal = true
  roundPassLabelDraft = ''
  roundArchiveLabelDraft = ''
  // Keep Live Cloud baseline active after tagging a milestone; single-branch linear progression by default
  roundSwitchToPassBase = !Boolean(currentDoc.isLiveCloudBaseline || currentDoc.liveCloud?.connected)
  roundCreateNext = false
  roundNextBranchDraft = suggestNextRoundBranchClient(currentDoc.branch)
  renderRoundModal()
}

function renderRoundModal(): void {
  if (!roundModalHostEl) return
  if (!showRoundModal || !currentDoc) {
    roundModalHostEl.hidden = true
    roundModalHostEl.innerHTML = ''
    return
  }
  const doc = currentDoc
  const defBr = doc.defaultBranch || 'main'
  const isDefaultBranch = doc.branch === defBr
  const checkpoints = doc.checkpoints ?? []
  const nextPassNum =
    checkpoints.length > 0 ? Math.max(...checkpoints.map((c) => c.passNumber)) + 1 : 1

  const passCardHtml =
    `<section class="round-card primary">` +
    `<div class="round-card-head">` +
    `<div class="round-card-title">${icon('flag', 14)}${L(`保存当前版本为里程碑`, `Record Linear Milestone`)}<span class="tag-pill info">#${nextPassNum}</span></div>` +
    `<p class="round-card-desc">${L(
      '在当前单分支上打一个版本里程碑（自动记录云端协作者、AI Bot 与手动修改来源）。之后可随时点击「时间线」对比任意相邻两次里程碑之间改了什么。',
      'Commit current edits and tag Milestone #' + nextPassNum + ' with full author provenance for #M → #M+1 replay on the Timeline.'
    )}</p>` +
    `</div>` +
    `<input type="text" class="sync-input" data-round-pass-label value="${escapeHtml(roundPassLabelDraft)}" placeholder="${escapeHtml(
      L('里程碑备注（可选，如：完成引言润色与图 3 更新）', 'Optional milestone note (e.g., Intro polish & Fig. 3 update)')
    )}"${roundBusy ? ' disabled' : ''} />` +
    `<div class="round-card-actions">` +
    `<button type="button" class="btn primary sm" data-action="submit-checkpoint-pass"${roundBusy ? ' disabled' : ''}>` +
    `${roundBusy ? `${icon('loader', 12, 'spin')}${L('保存中…', 'Saving…')}` : `${icon('flag', 12)}${L(`保存里程碑 #${nextPassNum}`, `Save Milestone #${nextPassNum}`)}`}</button>` +
    `</div>` +
    `</section>`

  const historyHtml =
    checkpoints.length > 0
      ? `<div class="round-history">` +
        `<div class="round-history-head">${L(`已记录的里程碑（共 ${checkpoints.length} 个）`, `Recorded Milestones (${checkpoints.length})`)}</div>` +
        `<ul class="round-history-list">` +
        checkpoints
          .slice(0, 20)
          .map(
            (cp) =>
              `<li>` +
              `<span class="tag-pill neutral">#${cp.passNumber}</span>` +
              `<span class="rh-label" title="${escapeHtml(cp.tag)}">${escapeHtml(cp.label)}</span>` +
              `<span class="rh-meta">${escapeHtml(formatShortIsoTime(cp.createdAt) || cp.shortCommit)}</span>` +
              `<span class="round-history-actions">` +
              `<button type="button" class="btn quiet xs" data-action="pick-milestone-from-menu" data-pass-tag="${escapeHtml(cp.tag)}"${roundBusy ? ' disabled' : ''}>${L('查看此段修改', 'Inspect Interval')}</button>` +
              `</span>` +
              `</li>`
          )
          .join('') +
        `</ul></div>`
      : ''

  const legacyBranchMergeHtml = !isDefaultBranch
    ? `<details class="cm-advanced round-legacy-fold">` +
      `<summary>${L(`旧版多分支收尾：将 ${doc.branch} 合入主分支 ${defBr}（回到单分支模式）`, `Merge branch ${doc.branch} back into ${defBr} (return to single-branch workflow)`)}</summary>` +
      `<div class="cm-adv-body">` +
      `<p class="round-card-desc">${L(
        `当前处于早期创建的分支 <code>${escapeHtml(doc.branch)}</code> 上；合入 <code>${escapeHtml(defBr)}</code> 后即可直接在单分支上持续协作与打里程碑。`,
        `Merge <code>${escapeHtml(doc.branch)}</code> safely into <code>${escapeHtml(defBr)}</code> with an archive tag.`
      )}</p>` +
      `<div class="round-card-actions">` +
      `<button type="button" class="btn sm" data-action="submit-finish-round"${roundBusy ? ' disabled' : ''}>` +
      `${icon('gitMerge', 12)}${L(`归档并合入 ${escapeHtml(defBr)}`, `Archive & Merge into ${escapeHtml(defBr)}`)}</button>` +
      `</div></div></details>`
    : ''

  roundModalHostEl.hidden = false
  roundModalHostEl.innerHTML =
    `<div class="sync-modal round-modal" role="dialog" aria-label="${escapeHtml(L('记录版本里程碑', 'Record Milestone'))}">` +
    `<div class="sync-modal-head"><strong>${icon('flag', 15)}${L('记录版本里程碑', 'Record Milestone')}</strong>${iconBtn('x', L('关闭', 'Close'), 'data-action="close-round-modal"')}</div>` +
    `<div class="sync-modal-body">` +
    passCardHtml +
    historyHtml +
    legacyBranchMergeHtml +
    `</div>` +
    `<div class="sync-modal-foot"><span class="inline-edit-hint">${L('单分支线性里程碑：无需切新分支，随时可在时间线回看每一步修改。', 'Single-branch linear milestones: replay any #M → #M+1 step on the Timeline.')}</span><button class="btn quiet" data-action="close-round-modal">${L('关闭', 'Close')}</button></div>` +
    `</div>`
}

async function submitCheckpointPass(): Promise<void> {
  if (!currentDoc || roundBusy) return
  roundBusy = true
  renderRoundModal()
  renderCompareBar()
  try {
    const cleanLabel = roundPassLabelDraft.trim()
    const res = await orca.plugin.request('studio.checkpointPass', {
      worktreePath: currentDoc.worktreePath,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      switchBaseToCheckpoint: roundSwitchToPassBase
    })
    if (!res.ok) {
      showToast(`${L('敲定小轮失败：', 'Checkpoint failed: ')}${res.error || ''}`, 'error')
      return
    }
    if (res.document) {
      applyCommentDrafts(res.document)
      currentDoc = res.document
      imageAssetsCache.clear()
      pdfMatchCache.clear()
      focusedHunkId = currentDoc.hunks[0]?.hunkId ?? null
    }
    showRoundModal = false
    renderRoundModal()
    render()
    showToast(res.summary || L('已敲定本小轮里程碑。', 'Pass checkpoint created.'))
  } catch (err) {
    showToast(
      `${L('敲定小轮失败：', 'Checkpoint failed: ')}${err instanceof Error ? err.message : String(err)}`,
      'error'
    )
  } finally {
    roundBusy = false
    renderRoundModal()
    renderCompareBar()
  }
}

async function submitFinishRound(): Promise<void> {
  if (!currentDoc || roundBusy) return
  const doc = currentDoc
  const defBr = doc.defaultBranch || 'main'
  const nextBranch = roundCreateNext
    ? roundNextBranchDraft.trim() || suggestNextRoundBranchClient(doc.branch)
    : ''
  const confirmMsg = roundCreateNext
    ? L(
        `确定结束「${doc.branch}」吗？\n\n将执行：\n1. 提交未保存改动并合入本地 ${defBr}（遇冲突自动中止）\n2. 打大轮归档标签\n3. 基于最新 ${defBr} 创建并打开新大轮工作树「${nextBranch}」`,
        `Finish round "${doc.branch}"?\n\nThis will:\n1. Commit & merge into local ${defBr} (aborts safely on conflict)\n2. Create a round archive tag\n3. Create & open next round worktree "${nextBranch}"`
      )
    : L(
        `确定结束「${doc.branch}」并合入本地 ${defBr} 吗？\n\n若遇冲突会自动中止以保护现场。`,
        `Finish round "${doc.branch}" and merge into local ${defBr}?\n\nAborts safely on conflict.`
      )
  const confirmed = await showConfirmDialog({
    title: L('确认结束本大轮', 'Confirm Finish Round'),
    message: confirmMsg,
    confirmLabel: L('确认执行', 'Proceed')
  })
  if (!confirmed) return

  roundBusy = true
  renderRoundModal()
  renderCompareBar()
  try {
    const archiveLabel = roundArchiveLabelDraft.trim()
    const res = await orca.plugin.request(
      'studio.finishRound',
      {
        worktreePath: doc.worktreePath,
        createNextRound: roundCreateNext,
        ...(roundCreateNext && nextBranch ? { nextBranchName: nextBranch } : {}),
        ...(archiveLabel ? { archiveLabel } : {})
      },
      { timeoutMs: 60_000 }
    )
    if (!res.ok) {
      showToast(`${L('结束大轮失败：', 'Finish round failed: ')}${res.error || ''}`, 'error')
      return
    }
    showRoundModal = false
    renderRoundModal()
    if (res.document && (!res.nextWorktreePath || !res.openedNext)) {
      applyCommentDrafts(res.document)
      currentDoc = res.document
      editingHunkIds.clear()
      inlineEditDrafts.clear()
      openComposerIds.clear()
      selectedHunkIds.clear()
      selectedImageIds.clear()
      imageAssetsCache.clear()
      pdfMatchCache.clear()
      focusedHunkId =
        (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0])?.hunkId ?? null
      syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
      render()
    } else if (res.nextWorktreePath && res.openedNext) {
      // New tab opened cleanly for the next round; refresh the current tab in the background
      void orca.plugin
        .request('studio.refreshSession', { worktreePath: doc.worktreePath, preserveDecisions: true })
        .then((refreshed) => {
          if (refreshed.document && currentDoc?.worktreePath === doc.worktreePath) {
            applyCommentDrafts(refreshed.document)
            currentDoc = refreshed.document
            render()
          }
        })
        .catch(() => {})
    }
    showToast(res.summary || L('本大轮已合入并归档。', 'Round closed out and archived.'))
  } catch (err) {
    showToast(
      `${L('结束大轮失败：', 'Finish round failed: ')}${err instanceof Error ? err.message : String(err)}`,
      'error'
    )
  } finally {
    roundBusy = false
    renderRoundModal()
    renderCompareBar()
  }
}

function openChangelogModal(): void {
  if (!currentDoc) return
  showChangelogModal = true
  changelogPathDraft = currentDoc.changelogSource?.mode === 'bound'
    ? (currentDoc.changelogSource.bindingPath ?? '')
    : ''
  renderChangelogModal()
}

function renderChangelogModal(): void {
  if (!changelogModalHostEl) return
  if (!showChangelogModal || !currentDoc) {
    changelogModalHostEl.hidden = true
    changelogModalHostEl.innerHTML = ''
    return
  }
  const loc = uiLocale()
  const doc = currentDoc
  const src = doc.changelogSource ?? { mode: 'none' as const, bindingPath: null, loadedFiles: [] }

  const desc =
    src.mode === 'bound'
      ? t(loc, 'ed.changelogBoundDesc', { branch: doc.branch })
      : src.mode === 'repo-standard'
        ? t(loc, 'ed.changelogRepoStdDesc')
        : t(loc, 'ed.changelogNoneDesc')

  const statusBox =
    `<div class="cl-status-box">` +
    `<div>${escapeHtml(desc)}</div>` +
    (src.bindingPath ? `<div class="cl-status-path">${escapeHtml(src.bindingPath)}</div>` : '') +
    (src.error ? `<div class="sync-warn">${escapeHtml(src.error)}</div>` : '') +
    `</div>`

  const filesHtml =
    src.loadedFiles.length > 0
      ? `<div><div class="inline-edit-hint" style="margin-bottom:6px">${t(loc, 'ed.changelogLoadedFiles', { count: src.loadedFiles.length })}</div>` +
        `<ul class="cl-file-list">` +
        src.loadedFiles
          .map(
            (f) =>
              `<li><span class="cl-file-name" title="${escapeHtml(f.path)}">${escapeHtml(f.name)}</span>` +
              `<span class="cl-file-meta">${f.iterationTag ? `<span class="tag-pill neutral">${escapeHtml(f.iterationTag)}</span>` : ''}<span>${f.itemCount} ${L('条', 'items')}</span></span></li>`
          )
          .join('') +
        `</ul></div>`
      : ''

  const formatExample = [
    '| ID | Location | Summary / Rationale |',
    '| :--- | :--- | :--- |',
    '| `C01` | `main.tex:L42-48` | Clarify radial scaling factor |',
    '| `C02` | `figures/fig2.pdf` | Replace Fig. 2 with inset panel |'
  ].join('\n')

  changelogModalHostEl.hidden = false
  changelogModalHostEl.innerHTML =
    `<div class="sync-modal cl-modal" role="dialog" aria-label="${escapeHtml(t(loc, 'ed.changelogModalTitle'))}">` +
    `<div class="sync-modal-head"><strong>${icon('file', 15)}${t(loc, 'ed.changelogModalTitle')} · <code>${escapeHtml(doc.branch)}</code></strong>${iconBtn('x', t(loc, 'app.close'), 'data-action="close-changelog-modal"')}</div>` +
    `<div class="sync-modal-body">` +
    statusBox +
    filesHtml +
    `<div class="cl-pick-row">` +
    `<button class="btn sm" data-action="bind-changelog-file"${changelogBusy ? ' disabled' : ''}>${icon('file', 12)}${t(loc, 'ed.changelogPickFile')}</button>` +
    `<button class="btn sm" data-action="bind-changelog-dir"${changelogBusy ? ' disabled' : ''}>${icon('layers', 12)}${t(loc, 'ed.changelogPickDir')}</button>` +
    (src.mode === 'bound'
      ? `<button class="btn quiet sm" data-action="clear-changelog-binding"${changelogBusy ? ' disabled' : ''}>${t(loc, 'ed.changelogUnbind')}</button>`
      : '') +
    `</div>` +
    `<div class="cl-manual-row">` +
    `<input type="text" class="sync-input" data-changelog-path-input value="${escapeHtml(changelogPathDraft)}" placeholder="${escapeHtml(t(loc, 'ed.changelogManualPlaceholder'))}" />` +
    `<button class="btn primary sm" data-action="bind-changelog-manual"${changelogBusy ? ' disabled' : ''}>${changelogBusy ? t(loc, 'app.loading') : t(loc, 'ed.changelogManualBind')}</button>` +
    `</div>` +
    `<details class="cl-format-hint"><summary>${t(loc, 'ed.changelogFormatHint')}</summary>` +
    `<pre class="cl-format-pre">${escapeHtml(formatExample)}</pre>` +
    `<div class="inline-edit-hint" style="margin-top:6px">${L('也支持仓库根目录放 REVISION_CHANGELOG.md 自动识别，或 3~6 列中英文追踪表 / 多轮增量表自动合并。', 'You can also place REVISION_CHANGELOG.md in the repo root for zero-config auto-detection, or bind a folder of multi-pass changelogs.')}</div>` +
    `</details>` +
    `</div>` +
    `<div class="sync-modal-foot"><span></span><button class="btn quiet" data-action="close-changelog-modal">${t(loc, 'app.close')}</button></div>` +
    `</div>`
}

async function submitChangelogBinding(opts: { path?: string; pickKind?: 'file' | 'dir' }): Promise<void> {
  if (!currentDoc || changelogBusy) return
  changelogBusy = true
  renderChangelogModal()
  try {
    const res = await orca.plugin.request('studio.bindChangelog', {
      worktreePath: currentDoc.worktreePath,
      targetBranch: currentDoc.branch,
      ...opts
    })
    if (res.cancelled) return
    if (!res.ok || !res.document) {
      showToast(`${L('绑定修改日志失败：', 'Failed to bind changelog: ')}${res.error || ''}`, 'error')
      return
    }
    applyCommentDrafts(res.document)
    currentDoc = res.document
    changelogPathDraft = currentDoc.changelogSource?.bindingPath ?? ''
    render()
    renderChangelogModal()
    const cnt = currentDoc.changelogSource?.loadedFiles?.length ?? 0
    showToast(
      cnt > 0
        ? L(`已加载 ${cnt} 份修改日志并更新展开理由。`, `Loaded ${cnt} changelog file(s) and updated rationales.`)
        : L('已绑定路径，但未在其中解析到 Markdown 修改日志条目。', 'Path bound, but no Markdown changelog entries were found.')
    )
  } catch (err) {
    showToast(`${L('绑定修改日志失败：', 'Failed to bind changelog: ')}${err instanceof Error ? err.message : String(err)}`, 'error')
  } finally {
    changelogBusy = false
    renderChangelogModal()
  }
}

async function clearChangelogBindingAction(): Promise<void> {
  if (!currentDoc || changelogBusy) return
  changelogBusy = true
  renderChangelogModal()
  try {
    const res = await orca.plugin.request('studio.clearChangelogBinding', {
      worktreePath: currentDoc.worktreePath,
      targetBranch: currentDoc.branch
    })
    if (!res.ok || !res.document) {
      showToast(`${L('解绑失败：', 'Failed to unbind: ')}${res.error || ''}`, 'error')
      return
    }
    applyCommentDrafts(res.document)
    currentDoc = res.document
    changelogPathDraft = ''
    render()
    renderChangelogModal()
    showToast(L('已解除当前分支的修改日志绑定。', 'Unbound changelog for this branch.'))
  } finally {
    changelogBusy = false
    renderChangelogModal()
  }
}

function hydratePlatformDraft(platformId: string): void {
  syncActivePlatformId = platformId
  const p = syncPlatforms.find((x) => x.id === platformId) ?? syncPlatforms[0]
  if (!p) return
  syncActivePlatformId = p.id
  syncCookieModeDraft = p.cookieMode || 'inline'
  syncCookieFileDraft = p.cookieFilePath ?? ''
  syncInlineCookieDraft = ''
}

async function openSyncModal(): Promise<void> {
  if (!currentDoc) return
  showSyncModal = true
  syncPreflight = null
  syncPushError = null
  syncPushFailedFiles = []
  syncMergeAfter = false
  syncSelectedFiles.clear()
  renderSyncModal()
  try {
    const res = await orca.plugin.request('studio.getSyncConfig', { worktreePath: currentDoc.worktreePath })
    if (res.ok) {
      syncPlatforms = res.platforms
      syncBinding = res.binding
      syncProjectUrlDraft = res.binding?.projectUrl ?? ''
      showSyncSettingsSection = !res.binding || !res.binding.cookieConfigured
      const matched = res.binding
        ? syncPlatforms.find((p) => p.baseUrl.toLowerCase() === res.binding!.baseUrl.toLowerCase())
        : null
      hydratePlatformDraft(matched?.id ?? syncPlatforms[0]?.id ?? 'overleaf')
    }
  } catch (err) {
    showToast(`${L('读取同步配置失败：', 'Failed to load sync config: ')}${err instanceof Error ? err.message : String(err)}`, 'error')
  }
  renderSyncModal()
}

function renderSyncModal(): void {
  if (!syncModalHostEl) return
  if (!showSyncModal || !currentDoc) {
    syncModalHostEl.hidden = true
    syncModalHostEl.innerHTML = ''
    return
  }
  const loc = uiLocale()
  const doc = currentDoc
  const curPlat = syncPlatforms.find((p) => p.id === syncActivePlatformId) ?? syncPlatforms[0]
  const bindingBanner = syncBinding
    ? `<div class="sync-binding-summary">` +
      `<div class="sync-binding-main">` +
      `<span class="tag-pill info">${escapeHtml(syncBinding.platformLabel)}</span>` +
      `<code class="sync-url-code">${escapeHtml(syncBinding.projectUrl)}</code>` +
      `</div>` +
      `<div class="sync-binding-sub">` +
      `<span class="${syncBinding.cookieConfigured ? 'sync-ok' : 'sync-warn'}">${L('凭据：', 'Credentials: ')}${escapeHtml(syncBinding.cookieSourceLabel || t(loc, 'ed.syncCookieMissing'))}</span>` +
      `<button class="btn quiet sm" data-action="toggle-sync-settings">${icon('settings', 12)}${showSyncSettingsSection ? L('收起配置', 'Hide Settings') : t(loc, 'ed.syncSettingsToggle')}</button>` +
      `</div></div>`
    : `<div class="sync-binding-summary">` +
      `<span class="sync-warn">${t(loc, 'ed.syncRemoteUnboundHint')}</span>` +
      `<button class="btn quiet sm" data-action="toggle-sync-settings">${icon('settings', 12)}${t(loc, 'ed.syncSettingsToggle')}</button>` +
      `</div>`

  const settingsHtml = showSyncSettingsSection
    ? `<section class="sync-settings-box">` +
      `<div class="sync-field">` +
      `<label>${t(loc, 'ed.syncProjectUrlLabel')} (${escapeHtml(doc.paperSlug)})</label>` +
      `<input type="url" class="sync-input" data-sync-project-url value="${escapeHtml(syncProjectUrlDraft)}" placeholder="${escapeHtml(t(loc, 'ed.syncProjectUrlPlaceholder'))}" />` +
      `</div>` +
      `<div class="sync-field-row">` +
      `<div class="sync-field">` +
      `<label>${t(loc, 'ed.syncPlatformLabel')}</label>` +
      `<select class="sync-input" data-sync-platform-select>` +
      syncPlatforms
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}"${p.id === syncActivePlatformId ? ' selected' : ''}>${escapeHtml(p.label)} (${escapeHtml(p.baseUrl)})</option>`
        )
        .join('') +
      `</select></div>` +
      `<div class="sync-field">` +
      `<label>${L('凭据存储方式', 'Credential Storage')}</label>` +
      `<select class="sync-input" data-sync-cookie-mode>` +
      `<option value="inline"${syncCookieModeDraft === 'inline' ? ' selected' : ''}>${t(loc, 'ed.syncCookieModeInline')}</option>` +
      `<option value="file"${syncCookieModeDraft === 'file' ? ' selected' : ''}>${t(loc, 'ed.syncCookieModeFile')}</option>` +
      `</select></div>` +
      `</div>` +
      (syncCookieModeDraft === 'file'
        ? `<div class="sync-field"><label>${L('本地 Cookie 文件路径（要求 chmod 600）', 'Local Cookie File Path (chmod 600 required)')}</label>` +
          `<input type="text" class="sync-input" data-sync-cookie-file value="${escapeHtml(syncCookieFileDraft)}" placeholder="${escapeHtml(t(loc, 'ed.syncCookieFilePlaceholder'))}" /></div>`
        : `<div class="sync-field"><label>${L('粘贴该平台 Cookie', 'Paste platform Cookie')} (${curPlat?.hasInlineCookie ? t(loc, 'ed.syncCookieSaved') : L('保存后加密存储，不回显明文', 'Stored encrypted; never displayed in plaintext')})</label>` +
          `<input type="password" class="sync-input" data-sync-inline-cookie value="${escapeHtml(syncInlineCookieDraft)}" placeholder="${escapeHtml(t(loc, 'ed.syncCookiePlaceholder'))}" autocomplete="off" /></div>`) +
      `<div class="sync-settings-foot">` +
      `<span class="inline-edit-hint">${L('凭据仅存于系统钥匙串 / 0600 隔离目录，绝不写入论文仓库或日志', 'Credentials are stored in OS Keyring / 0600 config dir — never inside paper repos or logs.')}</span>` +
      `<button class="btn primary sm" data-action="save-sync-config"${syncSavingConfig ? ' disabled' : ''}>${syncSavingConfig ? t(loc, 'app.loading') : t(loc, 'ed.syncSaveBinding')}</button>` +
      `</div></section>`
    : ''

  let preflightHtml = ''
  if (syncPreflightBusy) {
    preflightHtml = `<div class="sync-loading">${icon('loader', 15, 'spin')}${L('正在只读拉取线上最新版本与批注到独立镜像（不改动主分支）…', 'Pulling latest remote snapshot & comments into read-only mirror (main untouched)...')}</div>`
  } else if (syncPreflight) {
    if (syncPreflight.blocked) {
      const isUpstreamConflict =
        syncPreflight.upstreamChangedFiles.length > 0 || syncPreflight.newCommentsCount > 0
      const blockTitle = isUpstreamConflict
        ? L('推送前强检已暂停（防止覆盖线上新改动）', 'Pre-push guard paused sync (protects remote edits)')
        : L('线上拉取检查失败（已安全中止推送）', 'Online pull check failed (push safely aborted)')
      preflightHtml =
        `<div class="sync-block-box">` +
        `<div class="sync-block-title">${icon('alert', 15)}${blockTitle}</div>` +
        `<p>${escapeHtml(syncPreflight.blockReason || syncPreflight.error || '')}</p>` +
        (syncPreflight.upstreamChangedFiles.length > 0
          ? `<div class="sync-upstream-list">${L('线上变动文件：', 'Online changed files: ')}${syncPreflight.upstreamChangedFiles.map((f) => `<code>${escapeHtml(f)}</code>`).join(' ')}</div>`
          : '') +
        `<div class="action-group">` +
        (syncPreflight.upstreamChangedFiles.length > 0
          ? `<button class="btn primary sm" data-action="connect-live-from-sync">${icon('refresh', 12)}${L('回到实时审阅台查看并融合线上改动', 'Reconcile in Live Studio')}</button>`
          : '') +
        (syncPreflight.newCommentsCount > 0
          ? `<button class="btn sm" data-action="sync-view-comments">${L(`查看新增批注（${syncPreflight.newCommentsCount}）`, `View new comments (${syncPreflight.newCommentsCount})`)}</button>`
          : '') +
        `</div></div>`
    } else {
      const pendingTotal = syncPreflight.pendingHunksCount + syncPreflight.pendingImagesCount
      const pendingWarn =
        pendingTotal > 0
          ? `<div class="sync-pending-warn">${icon('alert', 13)}${L(
              `本分支共有 ${syncPreflight.pendingHunksCount} 处文字与 ${syncPreflight.pendingImagesCount} 张图片尚未采纳——确认推送会上传当前工作树磁盘上的整份文件（含未采纳改动）。如暂不希望上传某些未审完的文件，请在下方取消勾选，或先点「撤回」。`,
              `${syncPreflight.pendingHunksCount} text block(s) and ${syncPreflight.pendingImagesCount} figure(s) are still pending — pushing uploads the current worktree file on disk (including pending edits). Uncheck unfinished files below or revert them first.`
            )}</div>`
          : `<div class="sync-pass-note">${icon('check', 13)}${L('推送前线上只读强检通过：无未整合的线上新改动、无新增未读批注。', 'Pre-push check passed: no unmerged remote edits or unread comments.')}</div>`

      const actRows =
        syncPreflight.actions.length === 0
          ? `<div class="sync-empty">${L('当前工作树与线上基线没有需要推送的变更文件。', 'No file changes to push.')}</div>`
          : `<ul class="sync-action-list">` +
            syncPreflight.actions
              .map((a) => {
                const checked = syncSelectedFiles.has(a.file)
                const badgeCls = a.action === 'delete' ? 'danger' : a.action === 'add' ? 'info' : 'neutral'
                const badgeTxt = a.action === 'delete' ? L('删除', 'Delete') : a.action === 'add' ? L('新增', 'Add') : L('更新', 'Update')
                const methodBadge =
                  a.action === 'update' && a.kind === 'text'
                    ? `<span class="tag-pill info" title="${L('通过 Overleaf 实时 OT 字符级微创差分同步，完整保留线上批注位置', 'Synced via surgical Overleaf OT diff to preserve online comment anchors')}">${L('无损 OT 差分', 'Lossless OT')}</span>`
                    : `<span class="tag-pill neutral">${a.kind === 'binary' ? L('图片/二进制', 'Binary') : L('新文本', 'New text')}</span>`
                return (
                  `<li><label class="sync-file-row">` +
                  `<input type="checkbox" data-sync-file="${escapeHtml(a.file)}"${checked ? ' checked' : ''} />` +
                  `<span class="tag-pill ${badgeCls}">${badgeTxt}</span>` +
                  methodBadge +
                  `<code>${escapeHtml(a.remotePath)}</code>` +
                  `<span class="other-file-size">${formatBytes(a.sizeBytes)}</span>` +
                  `</label></li>`
                )
              })
              .join('') +
            `</ul>`

      const hasDeletes = syncPreflight.actions.some((a) => a.action === 'delete' && syncSelectedFiles.has(a.file))
      preflightHtml =
        pendingWarn +
        actRows +
        (syncPreflight.actions.length > 0 && hasDeletes
          ? `<div class="sync-push-opts">` +
            `<label><input type="checkbox" data-sync-allow-delete${syncAllowDelete ? ' checked' : ''} />${t(loc, 'ed.syncAllowDelete')}</label>` +
            `</div>`
          : '')
    }
  }

  const pushErrorHtml = syncPushError
    ? `<div class="sync-block-box">` +
      `<div class="sync-block-title">${icon('alert', 15)}${L('线上推送未全部成功（已安全保留现场）', 'Online push did not fully succeed')}</div>` +
      `<p>${escapeHtml(syncPushError)}</p>` +
      (syncPushFailedFiles.length > 0
        ? `<ul class="sync-failed-list">` +
          syncPushFailedFiles
            .map((ff) => `<li><code>${escapeHtml(ff.file)}</code>：${escapeHtml(ff.error)}</li>`)
            .join('') +
          `</ul>`
        : '') +
      `</div>`
    : ''

  const liveConnected = Boolean(doc.liveCloud?.connected)
  const autoOn = Boolean(doc.liveCloud?.autoAbsorbEnabled)
  const clBound = doc.changelogSource?.mode === 'bound'
  const liveChannelBoxHtml = syncBinding?.cookieConfigured
    ? `<div class="sync-live-box">` +
      `<div class="sync-live-row">` +
      `<div><strong>${liveConnected ? L('🟢 Socket.IO 实时协同已连接', '🟢 Live Socket.IO Connected') : L('⚪ 实时协同未连接', '⚪ Live Socket.IO Disconnected')}</strong>` +
      `<div class="inline-edit-hint">${L('文字改动可直接从任意卡片点「采纳并推上云」单段实时推送；下方用于批量推送新图片或整份文件。', 'Text blocks can be pushed individually from any card; use the check below for figures or full-file sync.')}</div></div>` +
      (liveConnected
        ? `<button type="button" class="btn quiet sm" data-action="disconnect-live-cloud">${L('断开实时', 'Disconnect')}</button>`
        : `<button type="button" class="btn primary sm" data-action="connect-live-cloud">${L('连接实时云端', 'Connect Live')}</button>`) +
      `</div>` +
      (liveConnected
        ? `<label class="round-check-row" style="margin-top:8px">` +
          `<input type="checkbox" data-action="toggle-live-auto-absorb"${autoOn ? ' checked' : ''} />` +
          `<span>${L('协作者停笔 5 秒后自动将无冲突云端改动写入本地文件（关闭时保持紫色高亮，按需点击「同步到本地」）', 'Auto-write untouched cloud edits to local disk after 5s idle (when off, edits stay highlighted in purple until clicked)')}</span>` +
          `</label>`
        : '') +
      `<div class="sync-extra-links">` +
      `<button type="button" class="link-btn" data-action="open-changelog-from-sync">${clBound ? L('已关联自定义修改台账 (changelog.md)…', 'Custom changelog.md bound…') : L('可选：关联本地修改台账 (changelog.md)…', 'Optional: Bind local changelog.md…')}</button>` +
      `</div>` +
      `</div>`
    : ''

  const canPush = Boolean(syncPreflight && syncPreflight.ok && !syncPreflight.blocked && syncSelectedFiles.size > 0 && !syncPushBusy)

  syncModalHostEl.hidden = false
  syncModalHostEl.innerHTML =
    `<div class="sync-modal" role="dialog" aria-label="${escapeHtml(t(loc, 'ed.syncRemoteSection'))}">` +
    `<div class="sync-modal-head"><strong>${icon('cloud', 15)}${L('云端实时协同与文件同步', 'Live Cloud & File Sync')}</strong>${iconBtn('x', t(loc, 'app.close'), 'data-action="close-sync-modal"')}</div>` +
    `<div class="sync-modal-body">${bindingBanner}${settingsHtml}${liveChannelBoxHtml}${pushErrorHtml}${preflightHtml}</div>` +
    `<div class="sync-modal-foot">` +
    `<button class="btn quiet" data-action="run-sync-preflight"${syncPreflightBusy || syncPushBusy ? ' disabled' : ''}>${
      syncPreflightBusy ? `${icon('loader', 13, 'spin')}${t(loc, 'app.loading')}` : `${icon('refresh', 13)}${L('检查待推送图片与整文件', 'Check Figures & Files to Push')}`
    }</button>` +
    `<div class="action-group">` +
    `<button class="btn quiet" data-action="close-sync-modal">${t(loc, 'app.cancel')}</button>` +
    `<button class="btn primary" data-action="confirm-sync-push"${canPush ? '' : ' disabled'}>${
      syncPushBusy ? `${icon('loader', 13, 'spin')}${t(loc, 'app.loading')}` : `${icon('cloudUpload', 13)}${t(loc, 'ed.syncPushBtn', { count: syncSelectedFiles.size })}`
    }</button>` +
    `</div></div></div>`
}

function renderOtherFilesSection(doc: ReviewDocument): string {
  const list = doc.otherFiles ?? []
  if (list.length === 0) return ''
  const kindLabel = (k: string) =>
    k === 'added' ? '新增' : k === 'deleted' ? '删除' : k === 'renamed' ? '重命名' : '修改'
  const fmtSize = (n?: number) => {
    if (n === undefined) return ''
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / (1024 * 1024)).toFixed(1)} MB`
  }
  return (
    `<section class="other-files-card">` +
    `<button class="other-files-head" data-action="toggle-other-files" aria-expanded="${showOtherFiles}">` +
    `<span>${icon('file', 14)}其他非忽略文件变更（${list.length}）</span>` +
    `${icon(showOtherFiles ? 'chevronUp' : 'chevronDown', 14)}` +
    `</button>` +
    (showOtherFiles
      ? `<ul class="other-files-list">` +
        list
          .map(
            (f) =>
              `<li><span class="tag-pill ${f.changeKind === 'deleted' ? 'danger' : f.changeKind === 'added' ? 'info' : 'neutral'}">${kindLabel(f.changeKind)}</span>` +
              `<code class="other-file-path">${escapeHtml(f.oldFile ? `${f.oldFile} → ${f.file}` : f.file)}</code>` +
              (f.isUntracked ? `<span class="tag-pill info">未跟踪</span>` : '') +
              `<span class="other-file-size">${fmtSize(f.sizeBytes)}</span>` +
              `</li>`
          )
          .join('') +
        `</ul>`
      : '') +
    `</section>`
  )
}

function renderTopbar(): void {
  if (!topbarHostEl) return
  const loc = uiLocale()
  if (!currentDoc || !currentDoc.worktreePath) {
    topbarHostEl.innerHTML = `<div class="topbar-left"><span class="paper-title">${t(loc, 'app.title')}</span></div>`
    return
  }
  const doc = currentDoc
  const images = doc.imageChanges ?? []
  const total = doc.hunks.length + images.length
  const handled =
    doc.hunks.filter((h) => h.status !== 'pending').length +
    images.filter((im) => im.status !== 'pending').length
  const pct = Math.round((handled / Math.max(1, total)) * 100)
  const readyCount = doc.hunks.filter((h) => readyProposal(h)).length
  const extraNotesCount = doc.unmatchedDecisions.length + doc.verifyWithAdvisor.length
  const count = (k: FilterKind) =>
    doc.hunks.filter((h) => matchesFilter(h, k)).length +
    images.filter((im) => matchesImageFilter(im, k)).length
  const tab = (k: FilterKind, label: string, extraCls = '') =>
    `<button class="tab ${filter === k ? 'active' : ''} ${extraCls}" data-filter="${k}" aria-pressed="${filter === k}">${label}<span class="tab-count">${count(k)}</span></button>`
  const activeCount = count('active')
  const decisionCount = count('decision')
  const imageCount = images.length

  topbarHostEl.innerHTML =
    `<div class="topbar-left">` +
    `<span class="paper-title">${escapeHtml(doc.paperSlug)}</span>` +
    `<span class="progress-inline" title="${L(`已处理 ${handled}/${total}`, `Reviewed ${handled}/${total}`)}"><span class="progress-track"><span class="progress-fill" style="width:${pct}%"></span></span>${handled}/${total}</span>` +
    `</div>` +
    `<nav class="tabs" aria-label="${L('筛选改动', 'Filter changes')}">` +
    tab('all', t(loc, 'ed.filterAll')) +
    tab('pending', t(loc, 'ed.filterPending')) +
    (imageCount > 0 || filter === 'images' ? tab('images', t(loc, 'ed.filterImages')) : '') +
    (decisionCount > 0 || filter === 'decision' ? tab('decision', t(loc, 'ed.filterDecision'), decisionCount > 0 ? 'warn' : '') : '') +
    (activeCount > 0 || filter === 'active' ? tab('active', t(loc, 'ed.filterActive')) : '') +
    `</nav>` +
    `<div class="topbar-right">` +
    (readyCount > 0
      ? `<button class="btn primary" data-action="apply-all"${isApplying ? ' disabled' : ''}>${isApplying ? `${icon('loader', 14, 'spin')}${t(loc, 'app.loading')}` : `${icon('fileCheck', 14)}${t(loc, 'ed.applyAllReady', { count: readyCount })}`}</button><span class="tool-sep"></span>`
      : '') +
    `<button class="btn quiet" data-action="recompile-pdf"${isCompiling ? ' disabled' : ''} title="${L('重新编译 clean 与 diff 两份 PDF', 'Compile clean & red/blue diff PDFs')}">${isCompiling ? `${icon('loader', 14, 'spin')}${t(loc, 'ed.compiling')}` : `${icon('play', 12)}${t(loc, 'ed.compile')}`}</button>` +
    `<span class="tool-sep"></span>` +
    `<div class="seg text" role="group" aria-label="${L('视图模式', 'Stream view')}">` +
    `<button type="button" class="seg-btn${streamViewMode === 'cards' ? ' active' : ''}" data-stream-view="cards" aria-pressed="${streamViewMode === 'cards'}" title="${L('折叠差异卡片流：仅聚焦有改动的段落与图表', 'Collapsed diff card stream')}">${icon('layers', 12)}<span>${L('差异卡片', 'Cards')}</span></button>` +
    `<button type="button" class="seg-btn${streamViewMode === 'full' ? ' active' : ''}" data-stream-view="full" aria-pressed="${streamViewMode === 'full'}" title="${L('完整展开双栏：左侧实时显示云端原稿与协作者光标/输入，右侧对照本地工作稿', 'Full Dual-Column Live Manuscript View (Left = Live Cloud + cursors, Right = Local Draft)')}">${icon('bookOpen', 12)}<span>${L('全文双栏', 'Full Dual')}</span></button>` +
    `</div>` +
    (streamViewMode === 'cards'
      ? `<div class="seg" role="group" aria-label="${L('对比方式', 'Diff layout')}" style="margin-left:4px">` +
        iconBtn('rows', t(loc, 'ed.viewInline'), 'data-diff-mode="inline"', { pressed: diffMode === 'inline' }) +
        iconBtn('columns', t(loc, 'ed.viewSplit'), 'data-diff-mode="split"', { pressed: diffMode === 'split' }) +
        `</div>`
      : '') +
    `<div class="seg" role="group" aria-label="${L('显示方式', 'Typography')}" style="margin-left:4px">` +
    iconBtn('type', t(loc, 'ed.typoProse'), 'data-typo-mode="prose"', { pressed: typoMode === 'prose' }) +
    iconBtn('code', t(loc, 'ed.typoCode'), 'data-typo-mode="code"', { pressed: typoMode === 'code' }) +
    `</div>` +
    `<button type="button" class="btn quiet sm comment-toggle-btn${hideComments ? ' active' : ''}" data-action="toggle-hide-comments" aria-pressed="${hideComments}" title="${L('视觉折叠 LaTeX % 注释行（保留 \\% 百分号，绝不修改底层文件）', 'Visually fold LaTeX % comments (preserves \\% percents)')}" style="margin-left:4px">${icon('eyeOff', 12)}<span>${L('% 注释', 'Hide %')}</span></button>` +
    `<span class="tool-sep"></span>` +
    (comments.length > 0
      ? iconBtn('message', `${t(loc, 'ed.comments')} (${comments.length})`, 'data-action="toggle-comments"', {
          pressed: showCommentsDrawer,
          badge: comments.length
        })
      : '') +
    (extraNotesCount > 0
      ? iconBtn('flag', `${t(loc, 'ed.notes')} (${extraNotesCount})`, 'data-action="toggle-notes"', {
          pressed: showNotesDrawer,
          badge: extraNotesCount
        })
      : '') +
    iconBtn('refresh', t(loc, 'ed.refresh'), 'data-action="refresh"') +
    iconBtn('keyboard', L('快捷键', 'Shortcuts'), 'data-action="toggle-shortcuts" id="shortcuts-btn"', {
      pressed: shortcutsPopoverEl ? !shortcutsPopoverEl.hidden : false
    }) +
    iconBtn('panelRight', paneMode === 'review-only' ? L('显示 PDF', 'Show PDF') : L('收起 PDF', 'Hide PDF'), 'data-action="toggle-pdf"', {
      pressed: paneMode !== 'review-only'
    }) +
    `</div>`
}

function renderNotesDrawer(): void {
  if (!notesDrawerHostEl || !currentDoc) return
  const doc = currentDoc
  if (showCommentsDrawer && comments.length > 0) {
    notesDrawerHostEl.innerHTML =
      `<div class="notes-drawer"><div class="notes-head"><span>协作者批注 ${comments.length}</span>${iconBtn('x', '收起', 'data-action="toggle-comments"')}</div>` +
      `<div class="cmt-drawer-list">${comments.map((c) => renderCommentItemHtml(c, { inHunkId: null })).join('')}</div></div>`
    return
  }
  if (!showNotesDrawer || doc.unmatchedDecisions.length + doc.verifyWithAdvisor.length === 0) {
    notesDrawerHostEl.innerHTML = ''
    return
  }
  notesDrawerHostEl.innerHTML =
    `<div class="notes-drawer"><div class="notes-head"><span>未落到原稿的事项</span>${iconBtn('x', '收起', 'data-action="toggle-notes"')}</div>` +
    `<ul class="notes-list">` +
    doc.unmatchedDecisions
      .map(
        (u) =>
          `<li><strong>${escapeHtml(u.id)}</strong>（${escapeHtml(u.decisionTag || u.status)}）：${renderNoteWithMath(u.decisionDetail || u.rationale)}</li>`
      )
      .join('') +
    doc.verifyWithAdvisor.map((v) => `<li>${L('待复核：', 'Follow-up: ')}${renderNoteWithMath(v)}</li>`).join('') +
    `</ul></div>`
}

function snapToSafeProseOffset(lineText: string, col: number): number {
  const clamped = Math.max(0, Math.min(lineText.length, col))
  const atomicRe =
    /(\$(?:\\.|[^$\\])+\$|\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*(?:\{[^{}]*\})+)/g
  let m: RegExpExecArray | null
  while ((m = atomicRe.exec(lineText)) !== null) {
    const start = m.index
    const end = start + m[0].length
    if (clamped > start && clamped < end) {
      return end
    }
  }
  return clamped
}

function renderBlockWithLiveCursors(
  rawText: string,
  startLine: number,
  collabsInBlock: LiveCollaboratorCursor[],
  mode: 'prose' | 'code' = 'code',
  recentSyncedEdit?: ProvenanceEntry
): string {
  const hasMultiLineMath =
    mode === 'prose' &&
    /\\begin\{(?:equation|align|eqnarray|gather|multline)\*?\}|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]/.test(
      rawText
    )

  if (collabsInBlock.length === 0) {
    const snippet = recentSyncedEdit?.newSnippet?.trim() || ''
    if (!snippet || hasMultiLineMath) {
      return `<span class="tok-eq">${renderProseWithMath(rawText, mode)}</span>`
    }
    const lines = rawText.split('\n')
    const hintIdx =
      recentSyncedEdit?.lineHint !== undefined
        ? Math.max(0, Math.min(lines.length - 1, recentSyncedEdit.lineHint - startLine))
        : -1
    let highlighted = false
    const firstSnippetLine = snippet.split('\n')[0].trim()
    const out = lines.map((ln, idx) => {
      if (
        !highlighted &&
        firstSnippetLine.length > 0 &&
        (hintIdx < 0 || Math.abs(idx - hintIdx) <= 3) &&
        ln.includes(firstSnippetLine)
      ) {
        highlighted = true
        if (mode === 'code') {
          const at = ln.indexOf(firstSnippetLine)
          return (
            escapeHtml(ln.slice(0, at)) +
            `<span class="tok-cloud-synced" title="${escapeHtml(`☁️ ${recentSyncedEdit?.actorName || '云端'} 刚同步的修改`)}">${escapeHtml(firstSnippetLine)}</span>` +
            escapeHtml(ln.slice(at + firstSnippetLine.length))
          )
        }
        return `<span class="tok-cloud-synced" title="${escapeHtml(`☁️ ${recentSyncedEdit?.actorName || '云端'} 刚同步的修改`)}">${renderProseWithMath(ln, 'prose')}</span>`
      }
      return renderProseWithMath(ln, mode)
    })
    return `<span class="tok-eq">${out.join('\n')}</span>`
  }

  if (hasMultiLineMath) {
    const pills = collabsInBlock
      .map(
        (c) =>
          `<span class="live-cursor-pill" style="--collab-color:${escapeHtml(c.color)}">● ${escapeHtml(c.name)}${c.row ? ` L${c.row}` : ''}${c.column !== undefined ? `:${c.column}` : ''}</span>`
      )
      .join(' ')
    return `<div class="full-cursor-banner">${pills}</div><span class="tok-eq">${renderProseWithMath(rawText, 'prose')}</span>`
  }

  const lines = rawText.split('\n')
  return lines
    .map((ln, idx) => {
      const lineNo = startLine + idx
      const here = collabsInBlock.filter((c) => c.row === lineNo)
      if (here.length === 0) {
        return `<span class="tok-eq">${renderProseWithMath(ln, mode)}</span>`
      }
      const sorted = [...here].sort((a, b) => (a.column ?? 0) - (b.column ?? 0))
      let cursorPos = 0
      let html = ''
      for (const c of sorted) {
        const rawCol = Math.max(cursorPos, Math.min(ln.length, c.column ?? 0))
        const col = mode === 'prose' ? Math.max(cursorPos, snapToSafeProseOffset(ln, rawCol)) : rawCol
        const chunk = ln.slice(cursorPos, col)
        if (chunk) {
          html += renderProseWithMath(chunk, mode)
        }
        html += renderInlineCollaboratorCursorHtml({
          clientId: c.clientId,
          name: c.name,
          color: c.color,
          offset: rawCol,
          labelLoc: `L${lineNo}:${rawCol}`
        })
        cursorPos = col
      }
      const tail = ln.slice(cursorPos)
      if (tail) {
        html += renderProseWithMath(tail, mode)
      }
      return `<span class="live-cursor-line">${html}</span>`
    })
    .join('\n')
}

async function loadFullManuscriptCompare(file?: string, silent = false): Promise<void> {
  if (!currentDoc || !currentDoc.worktreePath) return
  fullCompareError = null
  if (!silent) {
    fullCompareLoading = true
    render()
  }
  try {
    const res = await orca.plugin.request(
      'studio.getFullManuscriptCompare',
      {
        worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
        ...(file ? { file } : fullCompareFile ? { file: fullCompareFile } : {})
      },
      { timeoutMs: 15_000 }
    )
    if (res.ok) {
      fullCompareData = res
      fullCompareFile = res.file
      fullCompareError = null
    } else {
      fullCompareError = res.error || L('加载双栏稿件未成功，请点击重试。', 'Failed to load full manuscript view.')
    }
  } catch (err) {
    fullCompareError = err instanceof Error ? err.message : String(err)
    if (!silent) {
      showToast(fullCompareError, 'error')
    }
  } finally {
    fullCompareLoading = false
    render()
    if (pendingFullScrollLine !== null || pendingFullScrollCollabId !== null) {
      const targetLine = pendingFullScrollLine ?? 1
      const targetCid = pendingFullScrollCollabId
      pendingFullScrollLine = null
      pendingFullScrollCollabId = null
      requestAnimationFrame(() => {
        if (targetCid) {
          const exactAnchor = document.querySelector(
            `.live-cursor-inline-anchor[data-collab-id="${CSS.escape(targetCid)}"]`
          ) as HTMLElement | null
          if (exactAnchor) {
            exactAnchor.scrollIntoView({ behavior: 'smooth', block: 'center' })
            exactAnchor.classList.add('cursor-flash')
            window.setTimeout(() => exactAnchor.classList.remove('cursor-flash'), 2200)
            return
          }
        }
        const rows = Array.from(document.querySelectorAll('.full-ms-row[data-left-line]')) as HTMLElement[]
        let best: HTMLElement | null = null
        let bestDist = 999999
        for (const r of rows) {
          const s = Number(r.dataset.leftLine || 1)
          const e = Number(r.dataset.leftEndLine || s)
          if (targetLine >= s && targetLine <= e) {
            best = r
            break
          }
          const d = Math.abs(s - targetLine)
          if (d < bestDist) {
            bestDist = d
            best = r
          }
        }
        if (best) {
          best.scrollIntoView({ behavior: 'smooth', block: 'center' })
          best.classList.add('flash-target')
          window.setTimeout(() => best?.classList.remove('flash-target'), 1800)
        }
      })
    }
  }
}

function renderFullManuscriptView(doc: ReviewDocument): string {
  try {
    return renderFullManuscriptViewInner(doc)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return (
      `<div class="empty-state">` +
      `<h3>${L('双栏视图渲染异常', 'Dual-column view render error')}</h3>` +
      `<p class="empty-sub">${escapeHtml(msg)}</p>` +
      `<button type="button" class="btn primary sm" data-action="retry-full-compare">${icon('refresh', 13)}${L('重新加载双栏视图', 'Retry')}</button>` +
      `</div>`
    )
  }
}

function renderFullManuscriptViewInner(doc: ReviewDocument): string {
  if (!fullCompareData && !fullCompareLoading && !fullCompareError) {
    void loadFullManuscriptCompare(fullCompareFile ?? doc.mainTex)
  }
  if (fullCompareLoading && !fullCompareData) {
    return `<div class="empty-state">${icon('loader', 18, 'spin')}<h3>${L('正在加载完整双栏稿件…', 'Loading full dual-column manuscript…')}</h3></div>`
  }
  if (fullCompareError && !fullCompareData) {
    return (
      `<div class="empty-state">` +
      `<h3>${L('双栏稿件暂时未能加载', 'Could not load dual-column manuscript')}</h3>` +
      `<p class="empty-sub">${escapeHtml(fullCompareError)}</p>` +
      `<button type="button" class="btn primary sm" data-action="retry-full-compare">${icon('refresh', 13)}${L('重新加载双栏视图', 'Retry')}</button>` +
      `</div>`
    )
  }
  const data = fullCompareData
  if (!data) {
    return `<div class="empty-state"><h3>${L('暂无可展示的稿件内容', 'No manuscript content available')}</h3></div>`
  }

  const allCollabs = (doc.liveCloud?.collaborators ?? data.collaborators ?? []).filter(
    (c) => c.connected && !c.isSelf
  )
  const fileCollabs = allCollabs.filter((c) => !c.file || c.file === data.file)
  const recentEdits = (doc.liveCloud?.recentCloudEdits ?? data.recentCloudEdits ?? []).filter(
    (e) => e.file === data.file
  )

  const fileTabsHtml = data.availableFiles
    .map((f) => {
      const short = f.split('/').pop() || f
      const collabsOnTab = allCollabs.filter((c) => c.file === f)
      const dots = collabsOnTab
        .map((c) => `<span class="tab-collab-dot" style="--collab-color:${escapeHtml(c.color)}" title="${escapeHtml(`${c.name}${c.row ? ` L${c.row}` : ''}`)}"></span>`)
        .join('')
      const hunkCount = doc.hunks.filter((h) => h.file === f).length
      return (
        `<button type="button" class="full-file-tab${f === data.file ? ' active' : ''}" data-action="full-pick-file" data-file="${escapeHtml(f)}" title="${escapeHtml(f)}">` +
        `${dots}<span>${escapeHtml(short)}</span>` +
        (hunkCount > 0 ? `<span class="tab-count">${hunkCount}</span>` : '') +
        `</button>`
      )
    })
    .join('')

  const aligned = alignFullManuscriptParagraphs(
    data.leftText,
    data.rightText,
    data.isLiveCloud ? data.baseText : undefined
  )
  const diffRowsCount = aligned.filter((r) => r.changed).length
  const cloudUntouchedCount = doc.hunks.filter(
    (h) => h.file === data.file && h.liveDirection === 'cloud-to-local'
  ).length

  const modeCls = typoMode === 'prose' ? 'prose-mode' : 'code-mode'
  const fileHunks = doc.hunks.filter((h) => h.file === data.file)

  const scoreOverlappingHunk = (h: ReviewHunk): number => {
    const hasSubstance = h.oldText.trim().length > 0 || h.newText.trim().length > 0
    const dirBonus =
      h.liveDirection === 'bidirectional-conflict'
        ? 100_000
        : h.liveDirection === 'cloud-to-local'
          ? 50_000
          : 10_000
    return (hasSubstance ? 1_000_000 : 0) + dirBonus + h.oldText.length + h.newText.length
  }

  const rowsHtml = aligned
    .map((row) => {
      if (fullOnlyDiffs && !row.changed) {
        const hasCursor = fileCollabs.some(
          (c) => c.row !== undefined && c.row >= row.leftStartLine && c.row <= row.leftEndLine
        )
        if (!hasCursor) return ''
      }

      const collabsHere = fileCollabs.filter(
        (c) => c.row !== undefined && c.row >= row.leftStartLine && c.row <= row.leftEndLine
      )
      const recentCloudHere = recentEdits.find(
        (e) =>
          e.lineHint !== undefined &&
          e.lineHint >= row.leftStartLine - 1 &&
          e.lineHint <= row.leftEndLine + 1 &&
          Date.now() - e.timestamp < 10 * 60 * 1000
      )

      const strictOverlaps = row.changed
        ? fileHunks.filter((h) => {
            const oOverlap =
              h.oldLines > 0
                ? h.oldStart <= row.leftEndLine && h.oldStart + h.oldLines - 1 >= row.leftStartLine
                : h.oldStart >= row.leftStartLine && h.oldStart <= row.leftEndLine
            const nOverlap =
              h.newLines > 0
                ? h.newStart <= row.rightEndLine && h.newStart + h.newLines - 1 >= row.rightStartLine
                : h.newStart >= row.rightStartLine && h.newStart <= row.rightEndLine
            return oOverlap || nOverlap
          })
        : []
      const overlappingHunks =
        strictOverlaps.length > 0
          ? [...strictOverlaps].sort((a, b) => scoreOverlappingHunk(b) - scoreOverlappingHunk(a))
          : row.changed
            ? fileHunks
                .filter((h) => {
                  const hEnd = h.newStart + Math.max(1, h.newLines) - 1
                  const oEnd = h.oldStart + Math.max(1, h.oldLines) - 1
                  return (
                    (h.newStart <= row.rightEndLine + 1 && hEnd >= row.rightStartLine - 1) ||
                    (h.oldStart <= row.leftEndLine + 1 && oEnd >= row.leftStartLine - 1)
                  )
                })
                .sort((a, b) => scoreOverlappingHunk(b) - scoreOverlappingHunk(a))
            : []
      const matchedHunk = overlappingHunks[0]

      if (
        actorFilter !== 'all' &&
        row.changed &&
        overlappingHunks.length > 0 &&
        !overlappingHunks.some((h) => h.actorKind === actorFilter)
      ) {
        return ''
      }

      let leftSource = row.leftText
      let rightSource = row.rightText
      let baseSource = row.baseText
      if (hideComments) {
        leftSource = foldLatexCommentLines(leftSource).visibleText
        rightSource = foldLatexCommentLines(rightSource).visibleText
        if (baseSource !== undefined) {
          baseSource = foldLatexCommentLines(baseSource).visibleText
        }
        if (!leftSource.trim() && !rightSource.trim() && collabsHere.length === 0) {
          return ''
        }
      }

      let leftInner = ''
      let rightInner = ''
      if (!row.changed || (hideComments && leftSource === rightSource)) {
        if (hideComments && collabsHere.length > 0) {
          const pills = collabsHere
            .map(
              (c) =>
                `<span class="live-cursor-pill" style="--collab-color:${escapeHtml(c.color)}">● ${escapeHtml(c.name)}${c.row ? ` L${c.row}` : ''}</span>`
            )
            .join(' ')
          leftInner =
            `<div class="full-cursor-banner">${pills}</div>` +
            `<div class="diff-text ${modeCls} full-cell-body"><span class="tok-eq">${renderProseWithMath(leftSource, typoMode)}</span></div>`
        } else {
          leftInner = `<div class="diff-text ${modeCls} full-cell-body">${renderBlockWithLiveCursors(row.leftText, row.leftStartLine, collabsHere, typoMode, recentCloudHere)}</div>`
        }
        rightInner = `<div class="diff-text ${modeCls} full-cell-body"><span class="tok-eq">${renderProseWithMath(rightSource, typoMode)}</span></div>`
      } else {
        const rowCursors = hideComments
          ? []
          : computeBlockCursorOffsets(row.leftText, row.leftStartLine, collabsHere)
        const cursorBanner =
          collabsHere.length > 0
            ? `<div class="full-cursor-banner">${collabsHere
                .map(
                  (c) =>
                    `<button type="button" class="collab-inline-badge" style="--collab-color:${escapeHtml(c.color)}" data-action="focus-card-cursor" data-collab-id="${escapeHtml(c.clientId)}">● ${escapeHtml(c.name)} ${L('正在编辑此段', 'editing here')} L${c.row}${c.column !== undefined ? `:${c.column}` : ''}</button>`
                )
                .join('')}</div>`
            : ''
        // In Live Cloud mode, EVERY changed row uses direct 3-way diff (`baseSource` vs `leftSource` vs `rightSource`)
        // in both Prose and Code modes, never misclassifying online collaborator additions as red deletions!
        let rowThreeWay =
          baseSource !== undefined
            ? computeThreeWayDiff(baseSource, leftSource, rightSource).segments
            : null
        if (
          !rowThreeWay &&
          !hideComments &&
          matchedHunk?.liveDirection === 'bidirectional-conflict' &&
          matchedHunk.baseText !== undefined
        ) {
          const idxL = leftSource.indexOf(matchedHunk.oldText)
          const idxR = rightSource.indexOf(matchedHunk.newText)
          if (idxL >= 0 && idxR >= 0) {
            const leadEq = leftSource.slice(0, idxL)
            const tailEq = leftSource.slice(idxL + matchedHunk.oldText.length)
            if (
              rightSource.slice(idxR) &&
              rightSource.slice(0, idxR) === leadEq &&
              rightSource.slice(idxR + matchedHunk.newText.length) === tailEq
            ) {
              rowThreeWay = computeThreeWayDiff(
                leadEq + matchedHunk.baseText + tailEq,
                leftSource,
                rightSource
              ).segments
            }
          }
        }

        const segs = rowThreeWay ? [] : computeWordDiff(leftSource, rightSource)
        leftInner =
          cursorBanner +
          `<div class="diff-text ${modeCls} full-cell-body">${
            rowThreeWay
              ? renderThreeWaySideHtml(rowThreeWay, 'cloud', typoMode, { cursors: rowCursors })
              : renderDiffSideHtml(
                  segs,
                  'old',
                  typoMode,
                  rowCursors.length > 0 ? { oldText: leftSource, marks: [], cursors: rowCursors } : undefined
                )
          }</div>`

        if (matchedHunk && editingHunkIds.has(matchedHunk.hunkId)) {
          const hid = escapeHtml(matchedHunk.hunkId)
          const saving = savingEditIds.has(matchedHunk.hunkId)
          const draft = inlineEditDrafts.get(matchedHunk.hunkId) ?? matchedHunk.newText
          rightInner =
            `<div class="inline-edit-wrap">` +
            `<textarea class="inline-edit-area" data-inline-edit="${hid}" spellcheck="false"${saving ? ' disabled' : ''}>${escapeHtml(draft)}</textarea>` +
            `<div class="inline-edit-foot"><span class="inline-edit-hint">⌘S 保存 · Esc 取消</span>` +
            `<div class="action-group">` +
            `<button class="btn quiet sm" data-action="cancel-inline-edit" data-hunk="${hid}">取消</button>` +
            `<button class="btn primary sm" data-action="save-inline-edit" data-hunk="${hid}">${icon('check', 12)}保存</button>` +
            `</div></div></div>`
        } else {
          let actionBar = ''
          if (matchedHunk && !data.isReadOnly) {
            const hid = escapeHtml(matchedHunk.hunkId)
            const pushing = pushingHunkIds.has(matchedHunk.hunkId)
            const canPush = Boolean(doc.isLiveCloudBaseline || doc.remoteBinding?.cookieConfigured)
            const cloudOnlyN = matchedHunk.threeWayStats?.cloudOnlyCount ?? 0
            const pushOrAbsorbBtn =
              matchedHunk.liveDirection === 'cloud-to-local'
                ? `<button type="button" class="btn primary sm cloud-absorb-btn" data-action="absorb-cloud-hunk" data-hunk="${hid}"${pushing ? ' disabled' : ''}>${icon('download', 12)}${L('同步到本地', 'Sync Local')}</button>`
                : matchedHunk.liveDirection === 'bidirectional-conflict'
                  ? (cloudOnlyN > 0
                      ? `<button type="button" class="btn primary sm cloud-absorb-btn" data-action="absorb-partial-cloud-hunk" data-hunk="${hid}"${pushing ? ' disabled' : ''}>${icon('download', 12)}${L(`并入云端新写 (${cloudOnlyN})`, `Merge Cloud (${cloudOnlyN})`)}</button>`
                      : '') +
                    (resolvedAiEngine !== 'none'
                      ? `<button type="button" class="btn sm" data-action="merge-conflict-bot" data-hunk="${hid}">${icon('sparkles', 12)}${L('Bot 融合三方', '3-Way Bot')}</button>`
                      : '') +
                    `<button type="button" class="btn quiet sm" data-action="push-hunk-cloud" data-hunk="${hid}" data-conflict-res="use-cloud"${pushing ? ' disabled' : ''}>${L('用云端', 'Use Cloud')}</button>` +
                    `<button type="button" class="btn quiet sm" data-action="push-hunk-cloud" data-hunk="${hid}" data-conflict-res="use-local"${pushing ? ' disabled' : ''}>${L('推本地', 'Overwrite')}</button>`
                  : canPush
                    ? `<button type="button" class="btn primary sm" data-action="push-hunk-cloud" data-hunk="${hid}"${pushing ? ' disabled' : ''}>${pushing ? icon('loader', 12, 'spin') : icon('cloudUpload', 12)}${L('推此段上云', 'Push')}</button>`
                    : `<button type="button" class="btn sm" data-action="set-status" data-hunk="${hid}" data-status="accepted">${icon('check', 12)}${L('采纳', 'Keep')}</button>`

            actionBar =
              `<div class="full-row-actions">` +
              `<span class="hunk-id">${hid}</span>` +
              renderStateHtml(matchedHunk) +
              `<div class="action-group" style="margin-left:auto">` +
              pushOrAbsorbBtn +
              (matchedHunk.liveDirection !== 'cloud-to-local' &&
              matchedHunk.liveDirection !== 'bidirectional-conflict'
                ? `<button type="button" class="btn quiet sm" data-action="set-status" data-hunk="${hid}" data-status="reverted">${icon('undo', 12)}${L('撤回', 'Revert')}</button>`
                : '') +
              `<button type="button" class="btn quiet sm" data-action="start-inline-edit" data-hunk="${hid}">${icon('pencil', 12)}${L('编辑', 'Edit')}</button>` +
              (resolvedAiEngine !== 'none' && matchedHunk.liveDirection !== 'bidirectional-conflict'
                ? `<button type="button" class="btn quiet sm" data-action="full-open-composer" data-hunk="${hid}">${icon('sparkles', 12)}Bot</button>`
                : '') +
              `</div></div>`
          }
          rightInner =
            actionBar +
            `<div class="diff-text ${modeCls} full-cell-body"${matchedHunk && !data.isReadOnly ? ` data-split-editable="${escapeHtml(matchedHunk.hunkId)}"` : ''}>${
              rowThreeWay
                ? renderThreeWaySideHtml(rowThreeWay, 'local', typoMode)
                : renderDiffSideHtml(segs, 'new', typoMode)
            }</div>`
        }
      }

      const cloudRecentTag = recentCloudHere
        ? `<div class="cloud-recent-tag" style="--collab-color:${escapeHtml(recentCloudHere.actorColor || '#8b5cf6')}">☁️ ${escapeHtml(recentCloudHere.actorName)} ${L('刚修改过此段', 'recently edited')}</div>`
        : ''
      const dirCls = matchedHunk?.liveDirection ? ` dir-${matchedHunk.liveDirection}` : ''

      return (
        `<div class="full-ms-row${row.changed ? ' is-diff' : ' is-equal'}${recentCloudHere ? ' has-cloud-edit' : ''}${collabsHere.length > 0 ? ' has-live-cursor' : ''}${dirCls}" ` +
        `data-left-line="${row.leftStartLine}" data-left-end-line="${row.leftEndLine}" data-right-line="${row.rightStartLine}" data-file="${escapeHtml(data.file)}">` +
        `<div class="full-ms-cell left"><div class="full-gutter">L${row.leftStartLine}</div><div class="full-content">${cloudRecentTag}${leftInner}</div></div>` +
        `<div class="full-ms-cell right"><div class="full-gutter">L${row.rightStartLine}</div><div class="full-content">${rightInner}</div></div>` +
        `</div>`
      )
    })
    .join('')

  return (
    `<section class="full-ms-container">` +
    `<div class="full-ms-toolbar">` +
    `<div class="full-file-tabs">${fileTabsHtml}</div>` +
    `<div class="full-ms-controls">` +
    (cloudUntouchedCount > 0 && !data.isReadOnly
      ? `<button type="button" class="btn primary sm" data-action="absorb-all-cloud">${icon('download', 12)}${L(`同步未冲突云端改动 (${cloudUntouchedCount})`, `Sync Cloud (${cloudUntouchedCount})`)}</button>`
      : '') +
    `<button type="button" class="btn quiet sm${fullOnlyDiffs ? ' active' : ''}" data-action="full-toggle-only-diff" aria-pressed="${fullOnlyDiffs}">${L(`仅看差异段 (${diffRowsCount})`, `Diffs Only (${diffRowsCount})`)}</button>` +
    (diffRowsCount > 0
      ? `<button type="button" class="btn quiet sm" data-action="full-next-diff">${L('下一处差异 ↓', 'Next Diff ↓')}</button>`
      : '') +
    `<button type="button" class="btn quiet sm" data-stream-view="cards">${icon('layers', 12)}${L('收起为卡片流', 'Collapse to Cards')}</button>` +
    `</div></div>` +
    `<div class="full-ms-col-headers">` +
    `<div class="full-col-title left"><span>${escapeHtml(data.leftTitle)}</span>` +
    (fileCollabs.length > 0
      ? `<span class="full-col-sub">${escapeHtml(L(`${fileCollabs.length} 人在线`, `${fileCollabs.length} online`))}</span>`
      : '') +
    (data.isLiveCloud
      ? `<span class="full-col-sub">${L('🟣 云端新改 · 🔴 本地删改前原稿', '🟣 Cloud new · 🔴 Replaced by local')}</span>`
      : '') +
    `</div>` +
    `<div class="full-col-title right"><span>${escapeHtml(data.rightTitle)}</span>` +
    (data.isLiveCloud
      ? `<span class="full-col-sub">${L('🟢 本地新改 · ', '🟢 Local edit · ')}<s>${L('灰色删除线=旧原稿待同步', 'Grey strike = stale base')}</s></span>`
      : '') +
    `</div>` +
    `</div>` +
    `<div class="full-ms-grid">${rowsHtml || `<div class="empty-state"><p>${L('当前筛选条件下没有差异段落', 'No differing paragraphs match current filter')}</p></div>`}</div>` +
    `</section>`
  )
}
function autoSizeInlineTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto'
  const h = Math.max(96, Math.min(460, ta.scrollHeight + 4))
  ta.style.height = `${h}px`
}

function disconnectCardsSentinelObserver(): void {
  if (cardsSentinelObserver) {
    cardsSentinelObserver.disconnect()
    cardsSentinelObserver = null
  }
}

function buildCardsWindowSentinelHtml(renderedCount: number, totalCount: number): string {
  const remaining = totalCount - renderedCount
  if (remaining <= 0) return ''
  const step = Math.min(CARD_WINDOW_STEP, remaining)
  return (
    `<div class="cards-window-sentinel" data-cards-sentinel="1">` +
    `<span class="cws-info">${L(
      `已渲染前 ${renderedCount} / ${totalCount} 处文字改动（向下滚动自动增量加载，保持大稿件流畅响应）`,
      `Showing ${renderedCount} of ${totalCount} text hunks (scroll to auto-load smoothly)`
    )}</span>` +
    `<div class="cws-actions">` +
    `<button type="button" class="btn sm" data-action="load-more-cards">${L(
      `加载后 ${step} 处`,
      `Load Next ${step}`
    )}</button>` +
    `<button type="button" class="btn quiet sm" data-action="load-all-cards">${L(
      `展开全部剩余 (${remaining})`,
      `Show Remaining (${remaining})`
    )}</button>` +
    `</div></div>`
  )
}

function appendNextCardWindowChunk(expandAll = false): void {
  if (!currentDoc || !reviewStreamHostEl || streamViewMode !== 'cards') return
  const sentinel = reviewStreamHostEl.querySelector('[data-cards-sentinel="1"]') as HTMLElement | null
  const visible = filterHunks(currentDoc)
  if (!sentinel || renderedCardsLimit >= visible.length) {
    disconnectCardsSentinelObserver()
    sentinel?.remove()
    return
  }
  const multiFile = new Set(currentDoc.hunks.map((h) => h.file)).size > 1
  const nextLimit = expandAll
    ? visible.length
    : Math.min(visible.length, renderedCardsLimit + CARD_WINDOW_STEP)
  const slice = visible.slice(renderedCardsLimit, nextLimit)
  renderedCardsLimit = nextLimit
  if (slice.length > 0) {
    sentinel.insertAdjacentHTML(
      'beforebegin',
      slice.map((h) => renderCardHtml(h, multiFile)).join('')
    )
    for (const ta of reviewStreamHostEl.querySelectorAll('textarea[data-inline-edit]')) {
      autoSizeInlineTextarea(ta as HTMLTextAreaElement)
    }
  }
  if (renderedCardsLimit >= visible.length) {
    disconnectCardsSentinelObserver()
    sentinel.remove()
  } else {
    const replacement = buildCardsWindowSentinelHtml(renderedCardsLimit, visible.length)
    sentinel.outerHTML = replacement
    attachCardsWindowSentinel()
  }
}

function attachCardsWindowSentinel(): void {
  disconnectCardsSentinelObserver()
  if (!reviewStreamHostEl || typeof IntersectionObserver === 'undefined') return
  const sentinel = reviewStreamHostEl.querySelector('[data-cards-sentinel="1"]') as HTMLElement | null
  if (!sentinel) return
  let scheduled = false
  cardsSentinelObserver = new IntersectionObserver(
    (entries) => {
      if (scheduled) return
      if (entries.some((e) => e.isIntersecting)) {
        scheduled = true
        requestAnimationFrame(() => {
          scheduled = false
          appendNextCardWindowChunk(false)
        })
      }
    },
    {
      root: reviewPaneEl ?? null,
      rootMargin: '640px 0px'
    }
  )
  cardsSentinelObserver.observe(sentinel)
}

interface ViewportScrollAnchor {
  selector: string | null
  offsetFromPaneTop: number
  fallbackScrollTop: number
}

function captureViewportScrollAnchor(preferredHunkId?: string | null): ViewportScrollAnchor {
  const fallbackScrollTop = reviewPaneEl ? reviewPaneEl.scrollTop : 0
  if (!reviewPaneEl || !reviewStreamHostEl) {
    return { selector: null, offsetFromPaneTop: 0, fallbackScrollTop }
  }
  const paneRect = reviewPaneEl.getBoundingClientRect()
  if (paneRect.height <= 0) {
    return { selector: null, offsetFromPaneTop: 0, fallbackScrollTop }
  }
  const isOverlappingPane = (el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    return r.height > 0 && r.bottom > paneRect.top + 6 && r.top < paneRect.bottom - 6
  }

  // 1. Prefer anchoring to a visible card that has active focus or an open composer / inline editor
  const candidateHunkIds: string[] = []
  if (preferredHunkId) candidateHunkIds.push(preferredHunkId)
  for (const hid of openComposerIds) if (!candidateHunkIds.includes(hid)) candidateHunkIds.push(hid)
  for (const hid of editingHunkIds) if (!candidateHunkIds.includes(hid)) candidateHunkIds.push(hid)
  if (focusedHunkId && !candidateHunkIds.includes(focusedHunkId)) candidateHunkIds.push(focusedHunkId)

  for (const hid of candidateHunkIds) {
    const sel = `[data-hunk-card="${CSS.escape(hid)}"]`
    const el = reviewStreamHostEl.querySelector(sel) as HTMLElement | null
    if (el && isOverlappingPane(el)) {
      return {
        selector: sel,
        offsetFromPaneTop: el.getBoundingClientRect().top - paneRect.top,
        fallbackScrollTop
      }
    }
  }

  // 2. Otherwise anchor to the topmost visible card or dual-column row inside the viewport
  const items = reviewStreamHostEl.querySelectorAll(
    '[data-hunk-card], [data-image-card], .full-ms-row[data-right-line]'
  )
  for (const node of items) {
    const el = node as HTMLElement
    if (!isOverlappingPane(el)) continue
    let selector: string | null = null
    if (el.dataset.hunkCard) {
      selector = `[data-hunk-card="${CSS.escape(el.dataset.hunkCard)}"]`
    } else if (el.dataset.imageCard) {
      selector = `[data-image-card="${CSS.escape(el.dataset.imageCard)}"]`
    } else if (el.dataset.rightLine) {
      selector = `.full-ms-row[data-right-line="${CSS.escape(el.dataset.rightLine)}"]`
    }
    if (selector) {
      return {
        selector,
        offsetFromPaneTop: el.getBoundingClientRect().top - paneRect.top,
        fallbackScrollTop
      }
    }
  }
  return { selector: null, offsetFromPaneTop: 0, fallbackScrollTop }
}

function restoreViewportScrollAnchor(anchor: ViewportScrollAnchor): void {
  if (!reviewPaneEl) return
  reviewPaneEl.scrollTop = anchor.fallbackScrollTop
  if (!anchor.selector || !reviewStreamHostEl) return
  const el = reviewStreamHostEl.querySelector(anchor.selector) as HTMLElement | null
  if (!el) return
  const paneTop = reviewPaneEl.getBoundingClientRect().top
  const currentOffset = el.getBoundingClientRect().top - paneTop
  const delta = currentOffset - anchor.offsetFromPaneTop
  if (Math.abs(delta) >= 0.5) {
    reviewPaneEl.scrollTop += delta
  }
}

function buildCardsLiveCursorStripHtml(doc: ReviewDocument): string {
  const onlineCollabs = (doc.liveCloud?.collaborators ?? []).filter(
    (c) => c.connected && !c.isSelf
  )
  if (!doc.isLiveCloudBaseline || onlineCollabs.length === 0) return ''
  const itemsHtml = onlineCollabs
    .map((c) => {
      const shortF = (c.file || doc.mainTex).split('/').pop() || c.file || doc.mainTex
      const hostHunk = doc.hunks.find(
        (h) =>
          (!c.file || c.file === h.file) &&
          c.row !== undefined &&
          c.row >= h.oldStart &&
          c.row <= h.oldStart + Math.max(1, h.oldLines) - 1
      )
      const posLabel = `${shortF}${c.row ? `:L${c.row}` : ''}`
      if (hostHunk) {
        return (
          `<button type="button" class="cursor-strip-chip in-hunk" style="--collab-color:${escapeHtml(c.color)}" ` +
          `data-action="focus-card-cursor" data-hunk="${escapeHtml(hostHunk.hunkId)}" data-collab-id="${escapeHtml(c.clientId)}" ` +
          `title="${escapeHtml(L(`点击滚动到 ${hostHunk.hunkId} 段落内的精确光标位置`, `Scroll directly to ${c.name}'s inline cursor in ${hostHunk.hunkId}`))}">` +
          `<span class="collab-dot"></span><strong>${escapeHtml(c.name)}</strong>` +
          `<span class="cs-loc">${escapeHtml(posLabel)} · ${L(`位于 ${hostHunk.hunkId}`, `in ${hostHunk.hunkId}`)}</span>` +
          `<span class="cs-cta">${L('定位光标 →', 'Locate →')}</span></button>`
        )
      }
      return (
        `<button type="button" class="cursor-strip-chip untouched" style="--collab-color:${escapeHtml(c.color)}" ` +
        `data-action="jump-collaborator" data-collab-id="${escapeHtml(c.clientId)}" data-file="${escapeHtml(c.file || doc.mainTex)}" data-row="${c.row ?? 1}" ` +
        `title="${escapeHtml(L(`${c.name} 当前位于未改动正文，点击打开「全文双栏」直接查看实时光标`, `${c.name} is on an unchanged paragraph — click to view cursor in Full Dual-Column View`))}">` +
        `<span class="collab-dot"></span><strong>${escapeHtml(c.name)}</strong>` +
        `<span class="cs-loc">${escapeHtml(posLabel)} · ${L('未改动段', 'unchanged text')}</span>` +
        `<span class="cs-cta">${L('双栏看光标 →', 'Full View →')}</span></button>`
      )
    })
    .join('')
  return (
    `<div class="cards-live-cursor-strip">` +
    `<span class="cs-title">👀 ${L('实时在线光标', 'Live Cursors')}</span>` +
    `<div class="cs-items">${itemsHtml}</div>` +
    `</div>`
  )
}

function updateCardsLiveCursorStripInPlace(): void {
  if (!currentDoc || !reviewStreamHostEl || streamViewMode !== 'cards') return
  const nextHtml = buildCardsLiveCursorStripHtml(currentDoc)
  const existing = reviewStreamHostEl.querySelector('.cards-live-cursor-strip') as HTMLElement | null
  if (!existing && !nextHtml) return
  const anchor = captureViewportScrollAnchor()
  if (existing && nextHtml) {
    existing.outerHTML = nextHtml
  } else if (existing && !nextHtml) {
    existing.remove()
  } else if (!existing && nextHtml) {
    reviewStreamHostEl.insertAdjacentHTML('afterbegin', nextHtml)
  }
  restoreViewportScrollAnchor(anchor)
}

function isUserBusyEditingOrScrolling(): boolean {
  if (isImeComposing) return true
  const activeEl = document.activeElement
  if (
    activeEl instanceof HTMLTextAreaElement ||
    (activeEl instanceof HTMLInputElement &&
      activeEl.type !== 'checkbox' &&
      activeEl.type !== 'radio' &&
      activeEl.type !== 'range')
  ) {
    return true
  }
  const sinceScroll = Date.now() - lastReviewScrollAt
  if (sinceScroll < 900) return true
  if (
    (openComposerIds.size > 0 || editingHunkIds.size > 0 || openImageComposerIds.size > 0) &&
    sinceScroll < 2200
  ) {
    return true
  }
  return false
}

function scheduleDeferredBackgroundRenderFlush(delayMs = 500): void {
  if (deferredBackgroundRenderTimer !== null) window.clearTimeout(deferredBackgroundRenderTimer)
  deferredBackgroundRenderTimer = window.setTimeout(() => {
    deferredBackgroundRenderTimer = null
    if (!deferredBackgroundRender) return
    if (isUserBusyEditingOrScrolling()) {
      scheduleDeferredBackgroundRenderFlush(500)
      return
    }
    deferredBackgroundRender = false
    if (streamViewMode === 'full' && currentDoc) {
      void loadFullManuscriptCompare(fullCompareFile ?? currentDoc.mainTex, true)
    } else {
      render()
    }
  }, delayMs)
}

/**
 * Safely apply background updates (collaborator edits/cursors, file-watcher ticks, job status polls)
 * without destroying an actively focused `<textarea>`, interrupting Chinese IME composition,
 * or yanking `reviewPaneEl.scrollTop` while the user is scrolling toward an open input box.
 */
function requestBackgroundRender(): void {
  if (!isUserBusyEditingOrScrolling()) {
    render()
    return
  }
  const root = document.getElementById('root')
  if (root) {
    mountShell(root)
    renderTopbar()
    renderCompareBar()
    renderTimelineBar()
    renderStudioBanners()
    const activeEl = document.activeElement as HTMLElement | null
    if (!activeEl?.hasAttribute('data-global-input')) {
      renderGlobalBar()
    }
    renderPdfStatusBar()
    if (streamViewMode === 'cards') {
      updateCardsLiveCursorStripInPlace()
    }
  }
  deferredBackgroundRender = true
  scheduleDeferredBackgroundRenderFlush(500)
}

function render(): void {
  const root = document.getElementById('root')
  if (!root) return
  deferredBackgroundRender = false
  if (deferredBackgroundRenderTimer !== null) {
    window.clearTimeout(deferredBackgroundRenderTimer)
    deferredBackgroundRenderTimer = null
  }
  mountShell(root)
  disconnectCardsSentinelObserver()

  // Preserve the caret in an open comment box or inline editor across re-renders,
  // and capture viewport element scroll anchoring so offscreen edits above never jump the screen.
  const active = document.activeElement as HTMLTextAreaElement | null
  const activeCommentId = active?.dataset?.commentInput ?? null
  const activeImgCommentId = active?.dataset?.imgCommentInput ?? null
  const activeInlineEditId = active?.dataset?.inlineEdit ?? null
  const activeGlobalInput = Boolean(active?.hasAttribute('data-global-input'))
  const selStart = activeCommentId || activeImgCommentId || activeInlineEditId || activeGlobalInput ? active!.selectionStart : 0
  const selEnd = activeCommentId || activeImgCommentId || activeInlineEditId || activeGlobalInput ? active!.selectionEnd : 0
  const activeTaScrollTop = activeCommentId || activeImgCommentId || activeInlineEditId ? active!.scrollTop : 0
  const scrollAnchor = captureViewportScrollAnchor(activeCommentId ?? activeInlineEditId)

  renderTopbar()
  renderCompareBar()
  renderTimelineBar()
  renderStudioBanners()
  renderGlobalBar()
  renderPdfStatusBar()
  applyPaneLayout()
  renderNotesDrawer()

  if (!reviewStreamHostEl) return
  reviewStreamHostEl.classList.toggle('is-full-manuscript', streamViewMode === 'full')
  if (!currentDoc || !currentDoc.worktreePath) {
    reviewStreamHostEl.innerHTML =
      `<div class="empty-state"><h3>还没有审阅数据</h3>` +
      `<p>在右侧「LaTeX 审阅台」面板里选一个论文分支或工作树，点「打开审阅台」。</p></div>`
    return
  }

  const doc = currentDoc
  if (doc.worktreePath !== lastRenderedWorktree) {
    lastRenderedWorktree = doc.worktreePath
    renderedCardsLimit = CARD_WINDOW_STEP
    fileFilter = 'all'
  }
  if (fileFilter !== 'all' && !doc.hunks.some((h) => h.file === fileFilter)) {
    fileFilter = 'all'
  }
  if (streamViewMode === 'full') {
    reviewStreamHostEl.innerHTML = renderFullManuscriptView(doc)
  } else {
    const liveCursorStripHtml = buildCardsLiveCursorStripHtml(doc)

    const allHunkFiles = Array.from(new Set(doc.hunks.map((h) => h.file)))
    const multiFile = allHunkFiles.length > 1
    const baseMatched = filterHunksWithoutFile(doc)
    const visible = filterHunks(doc)
    let fileFilterBarHtml = ''
    if (multiFile && filter !== 'images') {
      const countsByFile = new Map<string, number>()
      for (const h of baseMatched) {
        countsByFile.set(h.file, (countsByFile.get(h.file) ?? 0) + 1)
      }
      const pillsHtml =
        `<button type="button" class="file-filter-pill${fileFilter === 'all' ? ' active' : ''}" data-file-filter="all" aria-pressed="${fileFilter === 'all'}">` +
        `<span>${L('全部文件', 'All Files')}</span><span class="tab-count">${baseMatched.length}</span></button>` +
        allHunkFiles
          .map((f) => {
            const shortName = f.split('/').pop() || f
            const cnt = countsByFile.get(f) ?? 0
            return (
              `<button type="button" class="file-filter-pill${fileFilter === f ? ' active' : ''}" data-file-filter="${escapeHtml(f)}" aria-pressed="${fileFilter === f}" title="${escapeHtml(f)}">` +
              `<span class="ff-name">${escapeHtml(shortName)}</span><span class="tab-count">${cnt}</span></button>`
            )
          })
          .join('')
      const allVisibleSelected = visible.length > 0 && visible.every((h) => selectedHunkIds.has(h.hunkId))
      const selectBatchBtnHtml =
        !doc.isReadOnly && visible.length > 0
          ? `<button type="button" class="btn quiet sm" data-action="toggle-select-visible">` +
            `${allVisibleSelected ? L('取消全选当前列表', 'Deselect Visible') : L(`全选当前列表 (${visible.length})`, `Select Visible (${visible.length})`)}</button>`
          : ''
      fileFilterBarHtml =
        `<div class="cards-file-filter-bar">` +
        `<div class="cff-pills" role="group" aria-label="${L('按文件筛选', 'Filter by file')}">${pillsHtml}</div>` +
        (selectBatchBtnHtml ? `<div class="cff-right">${selectBatchBtnHtml}</div>` : '') +
        `</div>`
    }
    const visibleImages =
      fileFilter === 'all' ? (doc.imageChanges ?? []).filter((im) => matchesImageFilter(im, filter)) : []
    const otherHtml =
      fileFilter === 'all' && (filter === 'all' || filter === 'pending') ? renderOtherFilesSection(doc) : ''
    if (visible.length === 0 && visibleImages.length === 0 && !otherHtml) {
      const latestCp = (doc.checkpoints ?? [])[0] ?? null
      const isLastPassClean = filter === 'all' && doc.baseMode === 'last-pass' && latestCp
      const copy: Record<FilterKind, string> = {
        all: fileFilter !== 'all'
          ? L('当前所选文件在该筛选条件下没有改动项。', 'No changes in the selected file match current filters.')
          : actorFilter !== 'all'
          ? L('当前所选修改人筛选下没有改动项。', 'No changes match the selected author filter.')
          : doc.isLiveCloudBaseline
            ? doc.isOfflineCloudSnapshot
              ? L(
                  '🟠 本地工作稿与上次在线云端快照一致（当前处于离线状态，网络恢复后自动重连）。',
                  '🟠 Local draft matches the last persisted cloud snapshot (offline; auto-reconnects when online).'
                )
              : L('🟢 本地工作稿与云端实时原稿完全一致（零差异）。', '🟢 Local working draft is 100% in sync with Live Overleaf.')
            : isLastPassClean
              ? L(
                  `已敲定小轮 #${latestCp.passNumber}（${escapeHtml(latestCp.label)}），此后尚未产生新改动。`,
                  `Pass #${latestCp.passNumber} (${escapeHtml(latestCp.label)}) is finalized with no newer edits yet.`
                )
              : `当前分支（${escapeHtml(doc.branch)}）与基线（${escapeHtml(doc.baseLabel || doc.baseCommit.slice(0, 7))}）之间没有改动。`,
        pending: '每一处都已经处理过了。',
        images: '没有检测到图片文件变化。',
        decision: '没有需要你拍板或复核的地方了。',
        active: '目前没有 Bot 在做二次修改。'
      }
      const recentCloudList = (doc.liveCloud?.recentCloudEdits ?? []).slice(0, 4)
      const recentCloudHtml =
        doc.isLiveCloudBaseline && filter === 'all' && actorFilter === 'all' && fileFilter === 'all' && recentCloudList.length > 0
          ? `<div class="recent-cloud-activity">` +
            `<div class="recent-cloud-head">☁️ ${L('近期已同步的云端修改动态', 'Recently Synced Cloud Activity')}</div>` +
            `<ul class="recent-cloud-list">` +
            recentCloudList
              .map((ev) => {
                const shortF = ev.file.split('/').pop() || ev.file
                const snip = (ev.newSnippet || ev.oldSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 56)
                return (
                  `<li>` +
                  `<span class="cloud-recent-tag" style="--collab-color:${escapeHtml(ev.actorColor || '#8b5cf6')}">☁️ ${escapeHtml(ev.actorName)}</span>` +
                  `<code>${escapeHtml(shortF)}${ev.lineHint ? `:L${ev.lineHint}` : ''}</code>` +
                  (snip ? `<span class="recent-cloud-snip">“${escapeHtml(snip)}”</span>` : '') +
                  `<button type="button" class="btn quiet sm" data-action="jump-collaborator" data-file="${escapeHtml(ev.file)}" data-row="${ev.lineHint ?? 1}">${L('定位查看', 'Locate')}</button>` +
                  `</li>`
                )
              })
              .join('') +
            `</ul></div>`
          : ''

      reviewStreamHostEl.innerHTML =
        liveCursorStripHtml +
        fileFilterBarHtml +
        `<div class="empty-state"><h3>${copy[filter]}</h3>` +
        (doc.isLiveCloudBaseline && filter === 'all' && actorFilter === 'all' && fileFilter === 'all'
          ? `<p class="empty-sub">${L('协作者在云端的新输入会以紫色「🟣 云端新改」实时出现在此处与全文双栏中；你也可以随时让 Bot 修改本地工作稿。', 'Incoming collaborator edits appear here live in purple; you can also switch to Full Dual-Column View anytime.')}</p>` +
            `<button class="btn sm" data-stream-view="full">${icon('bookOpen', 13)}${L('打开全文双栏实时视图', 'Open Full Dual-Column Live View')}</button>` +
            recentCloudHtml
          : '') +
        (isLastPassClean && !doc.remoteBinding
          ? `<p class="empty-sub">${L('接下来在工作树或通过 Bot 做的新改动都会单独出现在这里；历史已采纳记录随时可点击上方时间线节点查看。', 'New edits made from now on will appear here; click any milestone on the timeline above to inspect prior history.')}</p>` +
            `<button class="btn sm" data-action="pick-base" data-base-mode="merge-base">${L(`切回整轮分叉点（${escapeHtml(doc.defaultBranch || 'main')}）`, `Switch to Full Round (${escapeHtml(doc.defaultBranch || 'main')})`)}</button>`
          : '') +
        (fileFilter !== 'all'
          ? `<button class="btn sm" data-file-filter="all">${L('显示全部文件', 'Show All Files')}</button>`
          : actorFilter !== 'all'
          ? `<button class="btn sm" data-actor-filter="all">${L('重置修改人筛选', 'Show All Authors')}</button>`
          : filter !== 'all'
            ? `<button class="btn" data-filter="all">查看全部</button>`
            : '') +
        `</div>`
    } else {
      if (focusedHunkId) {
        const focusedIdx = visible.findIndex((h) => h.hunkId === focusedHunkId)
        if (focusedIdx >= renderedCardsLimit) {
          renderedCardsLimit = Math.min(
            visible.length,
            Math.ceil((focusedIdx + 1) / CARD_WINDOW_STEP) * CARD_WINDOW_STEP
          )
        }
      }
      const windowedVisible = visible.slice(0, renderedCardsLimit)
      reviewStreamHostEl.innerHTML =
        liveCursorStripHtml +
        fileFilterBarHtml +
        windowedVisible.map((h) => renderCardHtml(h, multiFile)).join('') +
        buildCardsWindowSentinelHtml(windowedVisible.length, visible.length) +
        visibleImages.map((im) => renderImageCardHtml(doc, im)).join('') +
        otherHtml
      attachCardsWindowSentinel()
    }
  }

  for (const ta of reviewStreamHostEl.querySelectorAll('textarea[data-inline-edit]')) {
    autoSizeInlineTextarea(ta as HTMLTextAreaElement)
  }

  restoreViewportScrollAnchor(scrollAnchor)
  const lockedPaneScrollTop = reviewPaneEl ? reviewPaneEl.scrollTop : 0

  if (activeCommentId) {
    const ta = document.querySelector(
      `textarea[data-comment-input="${CSS.escape(activeCommentId)}"]`
    ) as HTMLTextAreaElement | null
    if (ta) {
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(selStart, selEnd)
      ta.scrollTop = activeTaScrollTop
    }
  } else if (activeImgCommentId) {
    const ta = document.querySelector(
      `textarea[data-img-comment-input="${CSS.escape(activeImgCommentId)}"]`
    ) as HTMLTextAreaElement | null
    if (ta) {
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(selStart, selEnd)
      ta.scrollTop = activeTaScrollTop
    }
  } else if (activeInlineEditId) {
    const ta = document.querySelector(
      `textarea[data-inline-edit="${CSS.escape(activeInlineEditId)}"]`
    ) as HTMLTextAreaElement | null
    if (ta) {
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(selStart, selEnd)
      ta.scrollTop = activeTaScrollTop
    }
  } else if (activeGlobalInput) {
    const ta = document.querySelector('textarea[data-global-input]') as HTMLTextAreaElement | null
    if (ta) {
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(selStart, selEnd)
    }
  }

  // Prevent Chromium's `setSelectionRange()` caret-reveal from scrolling `reviewPaneEl`
  // when a focused textarea happens to be outside the current scroll viewport.
  if (reviewPaneEl && reviewPaneEl.scrollTop !== lockedPaneScrollTop) {
    reviewPaneEl.scrollTop = lockedPaneScrollTop
  }
}

/* --------------------------------------------------------------- actions */

function toggleShortcuts(force?: boolean): void {
  if (!shortcutsPopoverEl) return
  const show = force ?? shortcutsPopoverEl.hidden
  if (show) {
    const btn = document.getElementById('shortcuts-btn')
    const r = btn?.getBoundingClientRect()
    shortcutsPopoverEl.style.top = `${(r?.bottom ?? 44) + 6}px`
    shortcutsPopoverEl.style.right = `${Math.max(8, window.innerWidth - (r?.right ?? window.innerWidth - 8))}px`
  }
  shortcutsPopoverEl.hidden = !show
  btnPressed('#shortcuts-btn', show)
}

function btnPressed(selector: string, pressed: boolean): void {
  document.querySelector(selector)?.setAttribute('aria-pressed', String(pressed))
}

async function setStatus(hunkId: string, status: 'pending' | 'accepted' | 'reverted'): Promise<void> {
  if (!currentDoc) return
  const res = await orca.plugin.request('studio.setHunkStatus', {
    worktreePath: currentDoc.worktreePath,
    hunkId,
    status
  })
  if (!res.ok) {
    showToast(`没能更新 ${hunkId}：${res.error || '工作树里找不到这处修改'}`, 'error')
    return
  }
  if (res.document) {
    applyCommentDrafts(res.document)
    currentDoc = res.document
  }
  editingHunkIds.delete(hunkId)
  inlineEditDrafts.delete(hunkId)
  expandedAcceptedIds.delete(hunkId)
  render()
  if (status !== 'pending' && focusedHunkId === hunkId) focusNextPending(hunkId)
}

function startInlineEdit(hunkId: string): void {
  if (!currentDoc) return
  const hunk = currentDoc.hunks.find((h) => h.hunkId === hunkId)
  if (!hunk) return
  diffMode = 'split'
  expandedAcceptedIds.add(hunkId)
  focusedHunkId = hunkId
  if (!inlineEditDrafts.has(hunkId)) {
    inlineEditDrafts.set(hunkId, hunk.newText)
  }
  editingHunkIds.add(hunkId)
  render()
  const ta = document.querySelector(
    `textarea[data-inline-edit="${CSS.escape(hunkId)}"]`
  ) as HTMLTextAreaElement | null
  if (ta) {
    autoSizeInlineTextarea(ta)
    ta.focus({ preventScroll: true })
    ta.setSelectionRange(ta.value.length, ta.value.length)
  }
}

function cancelInlineEdit(hunkId: string): void {
  if (savingEditIds.has(hunkId)) return
  editingHunkIds.delete(hunkId)
  inlineEditDrafts.delete(hunkId)
  render()
}

async function saveInlineEdit(hunkId: string): Promise<void> {
  if (!currentDoc || savingEditIds.has(hunkId)) return
  const hunk = currentDoc.hunks.find((h) => h.hunkId === hunkId)
  if (!hunk) return
  const ta = document.querySelector(
    `textarea[data-inline-edit="${CSS.escape(hunkId)}"]`
  ) as HTMLTextAreaElement | null
  const nextText = (ta?.value ?? inlineEditDrafts.get(hunkId) ?? hunk.newText).replace(/\r\n/g, '\n')
  if (nextText === hunk.newText && hunk.status !== 'reverted') {
    editingHunkIds.delete(hunkId)
    inlineEditDrafts.delete(hunkId)
    render()
    return
  }

  savingEditIds.add(hunkId)
  render()
  try {
    const res = await orca.plugin.request('studio.editHunkText', {
      worktreePath: currentDoc.worktreePath,
      hunkId,
      newText: nextText
    })
    if (!res.ok) {
      showToast(`保存失败：${res.error || '未能写入 .tex 文件'}`, 'error')
      return
    }
    if (res.document) {
      applyCommentDrafts(res.document)
      currentDoc = res.document
    }
    editingHunkIds.delete(hunkId)
    inlineEditDrafts.delete(hunkId)
    showToast(`已保存 ${hunkId} 到 .tex。需要更新预览时点「重编 PDF」。`)
  } finally {
    savingEditIds.delete(hunkId)
    render()
  }
}

async function handleAction(el: HTMLElement): Promise<void> {
  const action = el.dataset.action
  const hunkId = el.dataset.hunk || ''

  if (action === 'dismiss-toast') {
    if (toastEl) toastEl.hidden = true
    return
  }
  if (action === 'toggle-shortcuts') {
    toggleShortcuts()
    return
  }
  if (!currentDoc) return

  switch (action) {
    case 'toggle-hide-comments':
      hideComments = !hideComments
      render()
      showToast(
        hideComments
          ? L('已视觉折叠 % 注释行（保留 \\% 百分号，底层文件零改动）', 'Folded % comments visually (\\% preserved)')
          : L('已恢复显示全部 % 注释行', 'Showing all % comments')
      )
      return
    case 'toggle-timeline-bar':
      showTimelineBar = !showTimelineBar
      renderTimelineBar()
      renderCompareBar()
      return
    case 'timeline-pick-milestone': {
      const tag = el.dataset.passTag
      if (tag) await pickMilestoneForward(tag)
      return
    }
    case 'timeline-step-prev':
      await stepMilestoneTimeline(-1)
      return
    case 'timeline-step-next':
      await stepMilestoneTimeline(1)
      return
    case 'connect-live-from-sync': {
      showSyncModal = false
      renderSyncModal()
      manualLiveDisconnect = false
      if (!isConnectingLive) {
        isConnectingLive = true
        renderCompareBar()
        try {
          const res = await orca.plugin.request('studio.connectLiveCloud', {
            worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
            enabled: true
          })
          if (res.document) {
            applyCommentDrafts(res.document)
            currentDoc = res.document
          } else if (res.liveCloud) {
            currentDoc.liveCloud = res.liveCloud
          }
          fullCompareData = null
          render()
        } finally {
          isConnectingLive = false
          renderCompareBar()
        }
      }
      return
    }
    case 'connect-live-cloud': {
      manualLiveDisconnect = false
      if (isConnectingLive) return
      isConnectingLive = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request('studio.connectLiveCloud', {
          worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
          enabled: true
        })
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        } else if (res.liveCloud) {
          currentDoc.liveCloud = res.liveCloud
        }
        fullCompareData = null
        render()
        if (res.ok) {
          const onlineN = (res.liveCloud?.collaborators ?? []).filter((c) => c.connected && !c.isSelf).length
          showToast(
            L(
              `已连接云端实时协同（当前 ${onlineN} 位协作者同时在线）`,
              `Connected to Live Overleaf (${onlineN} collaborator(s) online)`
            )
          )
        } else {
          showToast(res.error || L('实时云端连接未成功，请检查网络或 Cookie。', 'Live cloud connection failed.'), 'error')
        }
      } finally {
        isConnectingLive = false
        renderCompareBar()
      }
      return
    }
    case 'retry-full-compare': {
      fullCompareError = null
      await loadFullManuscriptCompare(fullCompareFile ?? currentDoc.mainTex)
      return
    }
    case 'pick-live-cloud-base': {
      manualLiveDisconnect = false
      closeCompareMenu()
      if (!currentDoc.liveCloud?.connected && currentDoc.remoteBinding?.cookieConfigured) {
        const res = await orca.plugin.request('studio.connectLiveCloud', {
          worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
          enabled: true
        })
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        } else if (res.liveCloud) {
          currentDoc.liveCloud = res.liveCloud
        }
        fullCompareData = null
        fullCompareError = null
        render()
      }
      await returnToLiveWorktree()
      return
    }
    case 'pick-milestone-from-menu': {
      const tag = el.dataset.passTag
      closeCompareMenu()
      if (showRoundModal) {
        showRoundModal = false
        renderRoundModal()
      }
      if (tag) await pickMilestoneForward(tag)
      return
    }
    case 'disconnect-live-cloud': {
      manualLiveDisconnect = true
      const res = await orca.plugin.request('studio.connectLiveCloud', {
        worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
        enabled: false
      })
      if (res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
      } else {
        currentDoc.liveCloud = null
      }
      fullCompareData = null
      fullCompareError = null
      render()
      if (showSyncModal) renderSyncModal()
      showToast(
        L(
          '已暂停实时通道（当前锁定上次在线云端快照对比，随时可点「重连云端」恢复）',
          'Paused Live Cloud channel (locked to last cloud snapshot)'
        )
      )
      return
    }
    case 'open-changelog-from-sync': {
      showSyncModal = false
      renderSyncModal()
      openChangelogModal()
      return
    }
    case 'toggle-live-auto-absorb': {
      const nextAuto = !Boolean(currentDoc.liveCloud?.autoAbsorbEnabled)
      const res = await orca.plugin.request('studio.connectLiveCloud', {
        worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
        enabled: true,
        autoAbsorb: nextAuto
      })
      if (res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
      } else if (res.liveCloud) {
        currentDoc.liveCloud = res.liveCloud
      }
      render()
      if (showSyncModal) renderSyncModal()
      showToast(
        nextAuto
          ? L('已开启自动落盘：协作者停笔 5s 后自动将未冲突改动写入本地', 'Auto-sync ON: untouched cloud edits auto-write after 5s idle')
          : L('已切换为手动同步：云端新改保持紫色高亮，点击「同步到本地」后再落盘', 'Manual sync ON: incoming cloud edits stay highlighted in purple')
      )
      return
    }
    case 'focus-card-cursor': {
      const hid = el.dataset.hunk
      const cid = el.dataset.collabId
      if (hid) {
        expandedAcceptedIds.add(hid)
        expandedLongDiffIds.add(hid)
        focusedHunkId = hid
        render()
      }
      requestAnimationFrame(() => {
        const selector = cid
          ? `.live-cursor-inline-anchor[data-collab-id="${CSS.escape(cid)}"]`
          : hid
            ? `[data-hunk-card="${CSS.escape(hid)}"] .live-cursor-inline-anchor`
            : '.live-cursor-inline-anchor'
        const anchor = document.querySelector(selector) as HTMLElement | null
        if (anchor) {
          anchor.scrollIntoView({ behavior: 'smooth', block: 'center' })
          anchor.classList.add('cursor-flash')
          window.setTimeout(() => anchor.classList.remove('cursor-flash'), 2200)
        } else if (hid) {
          const card = document.querySelector(`[data-hunk-card="${CSS.escape(hid)}"]`) as HTMLElement | null
          card?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      })
      return
    }
    case 'jump-collaborator': {
      const targetFile = el.dataset.file || currentDoc.mainTex
      const targetRow = Number(el.dataset.row || 1)
      const targetCid = el.dataset.collabId || null
      streamViewMode = 'full'
      fullCompareFile = targetFile
      pendingFullScrollLine = targetRow
      pendingFullScrollCollabId = targetCid
      await loadFullManuscriptCompare(targetFile)
      return
    }
    case 'full-pick-file': {
      const f = el.dataset.file
      if (f && f !== fullCompareFile) {
        fullCompareFile = f
        fullDiffJumpCursor = -1
        await loadFullManuscriptCompare(f)
      }
      return
    }
    case 'full-toggle-only-diff':
      fullOnlyDiffs = !fullOnlyDiffs
      render()
      return
    case 'full-next-diff': {
      const diffEls = Array.from(document.querySelectorAll('.full-ms-row.is-diff')) as HTMLElement[]
      if (diffEls.length === 0) return
      fullDiffJumpCursor = (fullDiffJumpCursor + 1) % diffEls.length
      const nextEl = diffEls[fullDiffJumpCursor]
      nextEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      nextEl.classList.add('flash-target')
      window.setTimeout(() => nextEl.classList.remove('flash-target'), 1400)
      return
    }
    case 'full-open-composer': {
      if (!hunkId) return
      streamViewMode = 'cards'
      focusedHunkId = hunkId
      openComposerIds.add(hunkId)
      void ensureBotsLoaded()
      render()
      setFocusedHunk(hunkId, { scroll: true, sync: false })
      const ta = document.querySelector(
        `textarea[data-comment-input="${CSS.escape(hunkId)}"]`
      ) as HTMLTextAreaElement | null
      ta?.focus()
      return
    }
    case 'push-hunk-cloud': {
      if (!hunkId || pushingHunkIds.has(hunkId)) return
      const conflictRes = el.dataset.conflictRes as 'use-local' | 'use-cloud' | undefined
      if (conflictRes === 'use-local') {
        const targetHunk = currentDoc.hunks.find((x) => x.hunkId === hunkId)
        const cloudAdditions = targetHunk?.threeWayStats?.cloudOnlyCount ?? 0
        if (cloudAdditions > 0) {
          const ok = await showConfirmDialog({
            title: L('防止误删云端协作者新写内容', 'Protect Co-Author Cloud Additions'),
            message: L(
              `本段检测到云端协作者有 ${cloudAdditions} 处后来新写/修改的文字（紫色高亮部分），尚未并入你的本地工作稿。\n\n如果直接「整段推本地」，会把对方新写的内容从云端覆盖删掉！\n\n强烈建议取消并先点击「并入云端新写」或「让 Bot 融合三方」。确定仍要强制覆盖云端吗？`,
              `This paragraph contains ${cloudAdditions} new/edited span(s) written online by a collaborator (highlighted in purple).\n\nOverwriting with your local paragraph will DELETE their newly written text! Cancel and click "Merge Cloud Additions" or "3-Way Bot Merge" instead?`
            ),
            confirmLabel: L('强制覆盖云端', 'Overwrite Anyway'),
            danger: true
          })
          if (!ok) return
        }
      }
      pushingHunkIds.add(hunkId)
      render()
      try {
        const res = await orca.plugin.request(
          'studio.pushHunksToCloud',
          {
            worktreePath: currentDoc.worktreePath,
            hunkIds: [hunkId],
            ...(conflictRes ? { conflictResolution: conflictRes } : {})
          },
          { timeoutMs: 60_000 }
        )
        if (res.ok) {
          selectedHunkIds.delete(hunkId)
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        fullCompareData = null
        if (res.ok) {
          showToast(res.summary || L(`已将 ${hunkId} 无损实时推上云端`, `Pushed ${hunkId} to cloud`))
          if (focusedHunkId && pdfAutoFollow && paneMode !== 'review-only') {
            const nextFocusHunk = currentDoc.hunks.find((h) => h.hunkId === focusedHunkId)
            if (nextFocusHunk) void syncHunkToPdf(nextFocusHunk)
          }
        } else {
          showToast(res.error || res.summary || L('推送失败', 'Push failed'), 'error')
        }
      } finally {
        pushingHunkIds.delete(hunkId)
        render()
      }
      return
    }
    case 'push-img-cloud': {
      const imgId = el.dataset.img
      if (!imgId || pushingImageIds.has(imgId)) return
      const targetImg = (currentDoc.imageChanges ?? []).find((im) => im.imageId === imgId)
      if (targetImg?.changeKind === 'deleted') {
        const ok = await showConfirmDialog({
          title: L('确认从云端删除该图片文件', 'Confirm Cloud File Deletion'),
          message: L(
            `本地已删除图片「${targetImg.file}」${targetImg.texRefs.length === 0 ? '（当前 .tex 正文中未检测到直接引用）' : ''}。\n\n继续操作将同步从 Overleaf 云端项目中删除该文件（若只想在本地标记已审阅、不动云端文件，请点「仅本地采纳」）。确定从云端删除吗？`,
            `Delete "${targetImg.file}" from the remote Overleaf project as well? (Choose "Accept Locally" instead if you want to keep the file on Overleaf.)`
          ),
          confirmLabel: L('从云端删除并采纳', 'Delete on Cloud'),
          danger: true
        })
        if (!ok) return
      }
      pushingImageIds.add(imgId)
      render()
      try {
        const res = await orca.plugin.request(
          'studio.pushHunksToCloud',
          {
            worktreePath: currentDoc.worktreePath,
            imageIds: [imgId]
          },
          { timeoutMs: 90_000 }
        )
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.ok) {
          selectedImageIds.delete(imgId)
          showToast(res.summary || L(`已上传图表 ${imgId} 到云端`, `Uploaded ${imgId} to cloud`))
        } else {
          showToast(res.error || res.summary || L('图表上传失败', 'Upload failed'), 'error')
        }
      } finally {
        pushingImageIds.delete(imgId)
        render()
      }
      return
    }
    case 'push-selected-cloud': {
      if (isBatchPushingCloud || (selectedHunkIds.size === 0 && selectedImageIds.size === 0)) return
      isBatchPushingCloud = true
      renderGlobalBar()
      try {
        const res = await orca.plugin.request(
          'studio.pushHunksToCloud',
          {
            worktreePath: currentDoc.worktreePath,
            hunkIds: [...selectedHunkIds],
            imageIds: [...selectedImageIds]
          },
          { timeoutMs: 90_000 }
        )
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        fullCompareData = null
        if (res.ok) {
          selectedHunkIds.clear()
          selectedImageIds.clear()
          showToast(res.summary)
        } else {
          showToast(res.error || res.summary, 'error')
        }
      } finally {
        isBatchPushingCloud = false
        render()
      }
      return
    }
    case 'push-accepted-cloud': {
      if (isBatchPushingCloud) return
      const acceptedIds = currentDoc.hunks
        .filter((h) => h.status === 'accepted' && h.liveDirection === 'local-to-cloud')
        .map((h) => h.hunkId)
      if (acceptedIds.length === 0) return
      isBatchPushingCloud = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request(
          'studio.pushHunksToCloud',
          {
            worktreePath: currentDoc.worktreePath,
            hunkIds: acceptedIds
          },
          { timeoutMs: 90_000 }
        )
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        fullCompareData = null
        if (res.ok) showToast(res.summary)
        else showToast(res.error || res.summary, 'error')
      } finally {
        isBatchPushingCloud = false
        render()
      }
      return
    }
    case 'absorb-partial-cloud-hunk': {
      if (!hunkId || pushingHunkIds.has(hunkId)) return
      pushingHunkIds.add(hunkId)
      render()
      try {
        const res = await orca.plugin.request('studio.absorbCloudHunk', {
          worktreePath: currentDoc.worktreePath,
          hunkId,
          onlyNonConflicting: true
        })
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        fullCompareData = null
        if (res.ok) showToast(res.summary || L('已无损并入云端新写内容', 'Merged non-conflicting cloud additions'))
        else showToast(res.error || L('局部并入未完成', 'Partial merge skipped'), 'error')
      } finally {
        pushingHunkIds.delete(hunkId)
        render()
      }
      return
    }
    case 'absorb-cloud-hunk': {
      if (!hunkId || pushingHunkIds.has(hunkId)) return
      pushingHunkIds.add(hunkId)
      render()
      try {
        const res = await orca.plugin.request('studio.absorbCloudHunk', {
          worktreePath: currentDoc.worktreePath,
          hunkId
        })
        if (res.ok) {
          selectedHunkIds.delete(hunkId)
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        fullCompareData = null
        if (res.ok) {
          showToast(res.summary || L('已同步云端改动到本地', 'Synced cloud edit locally'))
          if (focusedHunkId && pdfAutoFollow && paneMode !== 'review-only') {
            const nextFocusHunk = currentDoc.hunks.find((h) => h.hunkId === focusedHunkId)
            if (nextFocusHunk) void syncHunkToPdf(nextFocusHunk)
          }
        } else showToast(res.error || L('同步失败', 'Sync failed'), 'error')
      } finally {
        pushingHunkIds.delete(hunkId)
        render()
      }
      return
    }
    case 'absorb-all-cloud': {
      const res = await orca.plugin.request('studio.absorbCloudHunk', {
        worktreePath: currentDoc.worktreePath,
        allUntouched: true
      })
      if (res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
      }
      fullCompareData = null
      render()
      if (res.ok) showToast(res.summary || L('已同步全部未冲突云端改动', 'Synced all untouched cloud edits'))
      else showToast(res.error || L('同步失败', 'Sync failed'), 'error')
      return
    }
    case 'merge-conflict-bot': {
      if (!hunkId) return
      const hunk = currentDoc.hunks.find((x) => x.hunkId === hunkId)
      if (!hunk) return
      streamViewMode = 'cards'
      focusedHunkId = hunkId
      openComposerIds.add(hunkId)
      if (!hunk.draftComment.trim()) {
        const baseBlock = hunk.baseText
          ? `【共同原稿基线（双方修改前的版本）】：\n${hunk.baseText}\n\n`
          : ''
        const prompt =
          `请对比以下三方版本，将「云端协作者最新修改/扩写」与「我本地早先的修改」做严谨的三方学术融合：\n` +
          `1. 必须完整保留云端协作者后来新扩写的句子与最新符号/物理量约定（绝对不能误删云端新增段落）；\n` +
          `2. 将我本地修改稿中已算出的具体数值、补充的文献或文字优化准确融入对应位置（包括填入云端预留的 XXX 占位符）；\n` +
          `3. 若双方对同一物理量的维度或符号定义有调整（例如二维投影 vs 三维分布），请按物理一致性统一符号与数值并在说明中指出。\n\n` +
          baseBlock +
          `【云端协作者最新段落】：\n${hunk.oldText}\n`
        hunk.draftComment = prompt
        commentDrafts.set(draftKey(currentDoc.worktreePath, hunkId), prompt)
        persistDraftsSoon()
      }
      void ensureBotsLoaded()
      render()
      const ta = document.querySelector(
        `textarea[data-comment-input="${CSS.escape(hunkId)}"]`
      ) as HTMLTextAreaElement | null
      ta?.focus()
      return
    }
    case 'toggle-comments':
      showCommentsDrawer = !showCommentsDrawer
      if (showCommentsDrawer) showNotesDrawer = false
      renderNotesDrawer()
      renderTopbar()
      return
    case 'hunk-comments': {
      const ids = commentsForHunk(hunkId).map((c) => c.id)
      if (hunkId && hunkId !== focusedHunkId) setFocusedHunk(hunkId, { sync: false })
      showCommentPopover(ids, el)
      return
    }
    case 'close-comment-popover':
      hideCommentPopover()
      return
    case 'comment-goto-hunk': {
      hideCommentPopover()
      if (!hunkId) return
      const hunk = currentDoc.hunks.find((x) => x.hunkId === hunkId)
      if (!hunk) return
      if (!matchesFilter(hunk, filter)) filter = 'all'
      expandedAcceptedIds.add(hunkId)
      diffMode = 'split'
      focusedHunkId = hunkId
      render()
      setFocusedHunk(hunkId, { scroll: true, sync: 'auto' })
      return
    }
    case 'comment-show-pdf': {
      hideCommentPopover()
      const id = el.dataset.cmtId
      if (!id) return
      pendingCommentReveal = id
      if (paneMode === 'review-only') setPaneMode('split')
      if (pdfKind !== 'original') {
        pdfKind = 'original'
        pdfMatchCache.clear()
        renderPdfFloatingBar()
      }
      await ensurePdfLoaded(false)
      return
    }
    case 'toggle-notes':
      showNotesDrawer = !showNotesDrawer
      if (showNotesDrawer) showCommentsDrawer = false
      renderNotesDrawer()
      renderTopbar()
      return
    case 'toggle-pdf':
      setPaneMode(paneMode === 'split' ? 'review-only' : 'split')
      return
    case 'restore-split':
      setPaneMode('split')
      return
    case 'sync-to-pdf': {
      if (pdfSyncing) return
      const target =
        currentDoc.hunks.find((h) => h.hunkId === focusedHunkId) ||
        filterHunks(currentDoc)[0] ||
        currentDoc.hunks[0]
      if (!target) return
      setFocusedHunk(target.hunkId, { scroll: true, sync: 'force' })
      return
    }
    case 'jump-pdf-hunk':
      if (hunkId) setFocusedHunk(hunkId, { sync: 'force' })
      return
    case 'expand-long-diff':
      if (hunkId) {
        expandedLongDiffIds.add(hunkId)
        render()
      }
      return
    case 'focus-hunk': {
      if (!hunkId) return
      const hunk = currentDoc.hunks.find((x) => x.hunkId === hunkId)
      if (hunk && isHunkCollapsed(hunk)) {
        expandedAcceptedIds.add(hunkId)
        focusedHunkId = hunkId
        render()
        return
      }
      setFocusedHunk(hunkId, { sync: 'auto' })
      return
    }
    case 'toggle-collapse':
      if (expandedAcceptedIds.has(hunkId)) expandedAcceptedIds.delete(hunkId)
      else expandedAcceptedIds.add(hunkId)
      render()
      return
    case 'toggle-composer': {
      focusedHunkId = hunkId
      const opening = !openComposerIds.has(hunkId)
      if (!opening) {
        openComposerIds.delete(hunkId)
        if (mentionState?.targetKey === hunkId) closeMentionPopover()
      } else {
        openComposerIds.add(hunkId)
        void ensureBotsLoaded()
      }
      render()
      if (opening) {
        const ta = document.querySelector(
          `textarea[data-comment-input="${CSS.escape(hunkId)}"]`
        ) as HTMLTextAreaElement | null
        if (ta) {
          const lockedTop = reviewPaneEl ? reviewPaneEl.scrollTop : 0
          ta.focus({ preventScroll: true })
          ta.setSelectionRange(ta.value.length, ta.value.length)
          if (reviewPaneEl) {
            reviewPaneEl.scrollTop = lockedTop
            const paneRect = reviewPaneEl.getBoundingClientRect()
            const taRect = ta.getBoundingClientRect()
            if (taRect.bottom > paneRect.bottom - 16) {
              reviewPaneEl.scrollTop += taRect.bottom - paneRect.bottom + 24
            } else if (taRect.top < paneRect.top + 12) {
              reviewPaneEl.scrollTop -= paneRect.top + 16 - taRect.top
            }
          }
        }
      }
      return
    }
    case 'insert-mention': {
      void ensureBotsLoaded()
      const targetKey = el.dataset.mentionTarget || hunkId
      if (!targetKey) return
      const ta = findMentionTextarea(targetKey)
      if (!ta) return
      const start = ta.selectionStart ?? ta.value.length
      const end = ta.selectionEnd ?? ta.value.length
      const prev = start > 0 ? ta.value[start - 1] : ''
      const prefix = prev && /[A-Za-z0-9_.-]/.test(prev) ? ' @' : '@'
      const nextVal = ta.value.slice(0, start) + prefix + ta.value.slice(end)
      const nextCaret = start + prefix.length
      ta.value = nextVal
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(nextCaret, nextCaret)
      persistMentionTargetValue(targetKey, nextVal)
      updateMentionChips(targetKey, nextVal)
      syncMentionForTextarea(ta)
      return
    }
    case 'toggle-composer-opts':
      if (composerOptsOpen.has(hunkId)) composerOptsOpen.delete(hunkId)
      else composerOptsOpen.add(hunkId)
      render()
      return
    case 'close-composer':
      openComposerIds.delete(hunkId)
      if (mentionState?.targetKey === hunkId) closeMentionPopover()
      render()
      return
    case 'start-inline-edit':
      if (hunkId) startInlineEdit(hunkId)
      return
    case 'cancel-inline-edit':
      if (hunkId) cancelInlineEdit(hunkId)
      return
    case 'save-inline-edit':
      if (hunkId) await saveInlineEdit(hunkId)
      return
    case 'set-status':
      await setStatus(hunkId, (el.dataset.status as 'pending' | 'accepted' | 'reverted') || 'accepted')
      return
    case 'dispatch-refine': {
      const hunk = currentDoc.hunks.find((h) => h.hunkId === hunkId)
      const ta = document.querySelector(
        `textarea[data-comment-input="${CSS.escape(hunkId)}"]`
      ) as HTMLTextAreaElement | null
      const comment = (ta?.value ?? hunk?.draftComment ?? '').trim()
      if (!comment) {
        showToast('先写下你希望怎么改。')
        ta?.focus()
        return
      }
      const runnerVal = (composerRunner.get(hunkId) || '') as RunnerMode | ''
      const res = await orca.plugin.request('studio.dispatchRefine', {
        worktreePath: currentDoc.worktreePath,
        hunkId,
        comment,
        structuralMode: composerStructural.has(hunkId),
        ...(runnerVal ? { runnerOverride: runnerVal } : {})
      })
      if (!res.ok) {
        showToast(`没有发出去：${res.error || 'Bot 暂时不可用'}`, 'error')
        return
      }
      closeMentionPopover()
      openComposerIds.delete(hunkId)
      commentDrafts.set(draftKey(currentDoc.worktreePath, hunkId), '')
      if (hunk) {
        hunk.draftComment = ''
      }
      persistDraftsSoon()
      if (res.job) applyIncomingJobs([res.job, ...jobs.filter((j) => j.jobId !== res.job!.jobId)])
      render()
      const mentioned = findMentionedBotsInText(comment)
      const mentionHint =
        mentioned.length > 0 ? `（将联动咨询 ${mentioned.map((b) => `@${b.name}`).join('、')}）` : ''
      showToast(`已发给 Bot${mentionHint}。${hunkId} 的新版本回来后会出现在这张卡片里。`)
      return
    }
    case 'cancel-job':
      if (!el.dataset.job) return
      await orca.plugin.request('studio.cancelJob', { jobId: el.dataset.job })
      applyIncomingJobs((await orca.plugin.request('studio.getJobs', { worktreePath: currentDoc.worktreePath })).jobs)
      render()
      return
    case 'apply-one': {
      isApplying = true
      render()
      try {
        const res = await orca.plugin.request('studio.applyProposals', {
          worktreePath: currentDoc.worktreePath,
          hunkIds: [hunkId],
          recompile: false
        })
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.appliedCount > 0) {
          editingHunkIds.delete(hunkId)
          inlineEditDrafts.delete(hunkId)
          showToast(`${hunkId} 的新版本已写入 .tex。`)
        } else showToast(`没有写入：${res.skipped[0]?.reason || res.error || '源码和预期不一致'}`, 'error')
      } finally {
        isApplying = false
        render()
      }
      return
    }
    case 'img-mode': {
      const imgId = el.dataset.img
      const mode = el.dataset.mode as ImageCompareMode | undefined
      if (imgId && mode) {
        imageCompareModes.set(imgId, mode)
        render()
      }
      return
    }
    case 'toggle-img-collapse': {
      const imgId = el.dataset.img
      if (!imgId) return
      if (expandedAcceptedImgIds.has(imgId)) expandedAcceptedImgIds.delete(imgId)
      else expandedAcceptedImgIds.add(imgId)
      render()
      return
    }
    case 'set-img-status': {
      const imgId = el.dataset.img
      const status = (el.dataset.status as 'pending' | 'accepted' | 'reverted') || 'accepted'
      if (!imgId) return
      const res = await orca.plugin.request('studio.setImageStatus', {
        worktreePath: currentDoc.worktreePath,
        imageId: imgId,
        status
      })
      if (!res.ok) {
        showToast(`更新图片 ${imgId} 失败：${res.error || '未知错误'}`, 'error')
        return
      }
      if (res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
      }
      expandedAcceptedImgIds.delete(imgId)
      render()
      return
    }
    case 'toggle-img-composer': {
      const imgId = el.dataset.img
      if (!imgId) return
      if (openImageComposerIds.has(imgId)) {
        openImageComposerIds.delete(imgId)
        if (mentionState?.targetKey === `img:${imgId}`) closeMentionPopover()
      } else {
        openImageComposerIds.add(imgId)
        void ensureBotsLoaded()
      }
      render()
      if (openImageComposerIds.has(imgId)) {
        const ta = document.querySelector(
          `textarea[data-img-comment-input="${CSS.escape(imgId)}"]`
        ) as HTMLTextAreaElement | null
        if (ta) {
          ta.focus()
          ta.setSelectionRange(ta.value.length, ta.value.length)
        }
      }
      return
    }
    case 'img-jump-ref': {
      const relFile = el.dataset.file
      const snippet = el.dataset.snippet || ''
      const pdfPath = getActivePdfPath()
      if (pdfPath && snippet) {
        if (paneMode === 'review-only') setPaneMode('split')
        const imgName = snippet.match(/\{([^}]+)\}/)?.[1]?.split('/').pop()?.replace(/\.[^.]+$/, '') || ''
        const found = await orca.plugin.request('studio.pdfFindText', {
          pdfPath,
          snippets: [snippet, imgName].filter((s) => s.length >= 4)
        })
        if (found.ok && found.page) {
          await ensurePdfLoaded(false)
          pdfViewer?.scrollToAndHighlight(found.page, found.rects || [])
          return
        }
      }
      if (relFile) {
        await orca.plugin.request('studio.openTexFile', {
          worktreePath: currentDoc.worktreePath,
          relPath: relFile
        })
      }
      return
    }
    case 'dispatch-img-refine': {
      const imgId = el.dataset.img
      if (!imgId) return
      const ta = document.querySelector(
        `textarea[data-img-comment-input="${CSS.escape(imgId)}"]`
      ) as HTMLTextAreaElement | null
      const instruction = (ta?.value ?? imageCommentDrafts.get(imgId) ?? '').trim()
      if (!instruction) {
        showToast('请先写下希望如何修改这张图。')
        ta?.focus()
        return
      }
      if (dispatchingImageIds.has(imgId)) return
      dispatchingImageIds.add(imgId)
      render()
      try {
        const res = await orca.plugin.request('studio.dispatchGlobal', {
          worktreePath: currentDoc.worktreePath,
          instruction,
          selectedImageIds: [imgId]
        })
        if (!res.ok) {
          showToast(`派发改图失败：${res.error || 'Bot 暂时不可用'}`, 'error')
          return
        }
        openImageComposerIds.delete(imgId)
        imageCommentDrafts.set(imgId, '')
        closeMentionPopover()
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.job) applyIncomingJobs([res.job, ...jobs.filter((j) => j.jobId !== res.job!.jobId)])
        render()
        showToast(`已保存安全快照并派发 ${imgId} 给 Bot，完成后审阅台将自动刷新。`)
      } finally {
        dispatchingImageIds.delete(imgId)
        render()
      }
      return
    }
    case 'dispatch-global': {
      const ta = document.querySelector('textarea[data-global-input]') as HTMLTextAreaElement | null
      const instruction = (ta?.value ?? globalInstructionDraft).trim()
      if (!instruction) {
        showToast('先输入要发给 Bot 的指令。')
        ta?.focus()
        return
      }
      isDispatchingGlobal = true
      renderGlobalBar()
      try {
        const res = await orca.plugin.request('studio.dispatchGlobal', {
          worktreePath: currentDoc.worktreePath,
          instruction,
          selectedHunkIds: [...selectedHunkIds],
          selectedImageIds: [...selectedImageIds]
        })
        if (!res.ok) {
          showToast(`指令未发出：${res.error || 'Bot 暂时不可用'}`, 'error')
          return
        }
        globalInstructionDraft = ''
        selectedHunkIds.clear()
        selectedImageIds.clear()
        globalBarExpanded = false
        closeMentionPopover()
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.job) applyIncomingJobs([res.job, ...jobs.filter((j) => j.jobId !== res.job!.jobId)])
        render()
        showToast(`已存派发前安全快照并通知 Bot 在分支 ${currentDoc.branch} 执行，完成后将自动同步新改动。`)
      } finally {
        isDispatchingGlobal = false
        renderGlobalBar()
      }
      return
    }
    case 'clear-batch-sel':
      selectedHunkIds.clear()
      selectedImageIds.clear()
      render()
      return
    case 'load-more-cards':
      appendNextCardWindowChunk(false)
      return
    case 'load-all-cards':
      appendNextCardWindowChunk(true)
      return
    case 'toggle-select-visible': {
      const vis = filterHunks(currentDoc)
      if (vis.length === 0) return
      const allSelected = vis.every((h) => selectedHunkIds.has(h.hunkId))
      if (allSelected) {
        for (const h of vis) selectedHunkIds.delete(h.hunkId)
      } else {
        for (const h of vis) selectedHunkIds.add(h.hunkId)
        globalBarDismissed = false
      }
      render()
      return
    }
    case 'toggle-snapshots':
      showSnapshotsDrawer = !showSnapshotsDrawer
      renderGlobalBar()
      return
    case 'restore-snapshot': {
      const snapId = el.dataset.snap
      if (!snapId || isRestoringSnapshot) return
      const snap = (currentDoc.recentSnapshots ?? []).find((s) => s.snapshotId === snapId)
      const ok = await showConfirmDialog({
        title: L('确认回退安全快照', 'Restore Safety Snapshot'),
        message: `确定要将当前工作树（${currentDoc.branch}）一键回退到快照「${snap?.label || snapId}」吗？\n\n这会撤销该次 Bot 指令之后的所有文本与图片改动（不会影响主分支 main）。`,
        confirmLabel: L('确认回退', 'Restore'),
        danger: true
      })
      if (!ok) return
      isRestoringSnapshot = true
      renderGlobalBar()
      try {
        const res = await orca.plugin.request('studio.restoreSnapshot', {
          worktreePath: currentDoc.worktreePath,
          snapshotId: snapId
        })
        if (!res.ok) {
          showToast(`回退失败：${res.error || '未知错误'}`, 'error')
          return
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        imageAssetsCache.clear()
        showSnapshotsDrawer = false
        render()
        showToast(res.summary || '已回退到所选安全快照。')
      } finally {
        isRestoringSnapshot = false
        renderGlobalBar()
      }
      return
    }
    case 'open-base-menu':
      openCompareDropdown('base', el)
      return
    case 'open-target-menu':
      openCompareDropdown('target', el)
      return
    case 'pick-base': {
      const mode = (el.dataset.baseMode as BaseRefMode) || 'merge-base'
      await switchBaseComparison(mode, el.dataset.customRef)
      return
    }
    case 'open-round-modal':
      openRoundModal()
      return
    case 'close-round-modal':
      if (roundBusy) return
      showRoundModal = false
      renderRoundModal()
      return
    case 'submit-checkpoint-pass':
      await submitCheckpointPass()
      return
    case 'submit-finish-round':
      await submitFinishRound()
      return
    case 'pick-checkpoint-base': {
      const tag = el.dataset.tag
      showRoundModal = false
      renderRoundModal()
      if (tag) await switchBaseComparison('custom', tag)
      return
    }
    case 'round-plain-commit': {
      if (roundBusy || isGitClosing) return
      showRoundModal = false
      renderRoundModal()
      const acceptedCount = currentDoc.hunks.filter((h) => h.status === 'accepted').length
      const defaultMsg = `Revise ${currentDoc.paperSlug} (${currentDoc.branch}): ${acceptedCount}/${currentDoc.hunks.length} reviewed`
      const msg = await showPromptDialog({
        title: L('本地整理提交', 'Local Commit'),
        message: `在工作树分支 ${currentDoc.branch} 创建本地整理提交（不影响 main）：`,
        defaultValue: defaultMsg,
        confirmLabel: L('提交', 'Commit')
      })
      if (!msg || !msg.trim()) return
      isGitClosing = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request('studio.gitCommitWorktree', {
          worktreePath: currentDoc.worktreePath,
          message: msg.trim()
        })
        if (!res.ok) {
          showToast(`提交未完成：${res.error || '未知错误'}`, 'error')
          return
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        render()
        showToast(res.summary || '本地整理提交已完成。')
      } finally {
        isGitClosing = false
        renderCompareBar()
      }
      return
    }
    case 'apply-custom-base': {
      const inp = comparePopoverEl?.querySelector('input[data-custom-base-input]') as HTMLInputElement | null
      const ref = (inp?.value ?? customBaseInputDraft).trim()
      if (!ref) {
        showToast('请输入有效的 Commit SHA 或分支名。')
        inp?.focus()
        return
      }
      await switchBaseComparison('custom', ref)
      return
    }
    case 'pick-target': {
      const br = el.dataset.branch
      if (br) await switchTargetBranch(br)
      return
    }
    case 'pick-target-stage': {
      const targetRef = el.dataset.customTarget
      if (targetRef) await switchStageComparison({ customTargetRef: targetRef })
      return
    }
    case 'apply-custom-target': {
      const inp = comparePopoverEl?.querySelector('input[data-custom-target-input]') as HTMLInputElement | null
      const ref = (inp?.value ?? customTargetInputDraft).trim()
      if (!ref) {
        showToast(L('请输入有效的目标 Commit SHA 或 Tag。', 'Please enter a valid target Commit SHA or Tag.'))
        inp?.focus()
        return
      }
      await switchStageComparison({ customTargetRef: ref })
      return
    }
    case 'pick-pass-increment': {
      const passTag = el.dataset.passTag
      if (showRoundModal) {
        showRoundModal = false
        renderRoundModal()
      }
      if (passTag) await previewPassIncrement(passTag)
      return
    }
    case 'return-live-worktree': {
      await returnToLiveWorktree()
      return
    }
    case 'preview-online-updates': {
      await previewOnlineUpdates()
      return
    }
    case 'check-online-updates': {
      await checkOnlineUpdatesAction()
      return
    }
    case 'merge-online-updates': {
      await mergeOnlineUpdatesAction()
      return
    }
    case 'dismiss-online-banner': {
      if (currentDoc.remoteMirror?.commit) {
        dismissedOnlineMirrorCommit = currentDoc.remoteMirror.commit
      }
      renderStudioBanners()
      return
    }
    case 'git-commit-wt': {
      if (isGitClosing) return
      const acceptedCount = currentDoc.hunks.filter((h) => h.status === 'accepted').length
      const defaultMsg = `Revise ${currentDoc.paperSlug} (${currentDoc.branch}): ${acceptedCount}/${currentDoc.hunks.length} reviewed`
      const msg = await showPromptDialog({
        title: L('本地整理提交', 'Local Commit'),
        message: `在工作树分支 ${currentDoc.branch} 创建本地整理提交（不影响 main）：`,
        defaultValue: defaultMsg,
        confirmLabel: L('提交', 'Commit')
      })
      if (!msg || !msg.trim()) return
      isGitClosing = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request('studio.gitCommitWorktree', {
          worktreePath: currentDoc.worktreePath,
          message: msg.trim()
        })
        if (!res.ok) {
          showToast(`提交未完成：${res.error || '未知错误'}`, 'error')
          return
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        render()
        showToast(res.summary || '本地整理提交已完成。')
      } finally {
        isGitClosing = false
        renderCompareBar()
      }
      return
    }
    case 'git-merge-main': {
      if (isGitClosing) return
      const defBr = currentDoc.defaultBranch || 'main'
      const ok = await showConfirmDialog({
        title: L(`合并到 ${defBr}`, `Merge into ${defBr}`),
        message: `确定要将分支「${currentDoc.branch}」合并到本地主分支「${defBr}」吗？\n\n如果当前工作树还有未提交改动，将自动先整理提交再合并；若合并遇到冲突会自动中止以保护现场。`,
        confirmLabel: L('确认合并', 'Merge')
      })
      if (!ok) return
      isGitClosing = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request('studio.gitMergeToMain', {
          worktreePath: currentDoc.worktreePath,
          commitDirtyFirst: true,
          commitMessage: `Revise closeout (${currentDoc.branch})`
        })
        if (!res.ok) {
          showToast(`合并未完成：${res.error || '未知错误'}`, 'error')
          return
        }
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        render()
        showToast(res.summary || `已合并到本地 ${defBr}。`)
      } finally {
        isGitClosing = false
        renderCompareBar()
      }
      return
    }
    case 'toggle-global-bar': {
      const selCount = selectedHunkIds.size + selectedImageIds.size
      const activeGlobalJobs = getActiveGlobalJobs(currentDoc.worktreePath)
      if (isGlobalBarShouldExpand() && selCount === 0 && activeGlobalJobs.length === 0) {
        globalBarExpanded = false
        showSnapshotsDrawer = false
        globalInstructionDraft = ''
        if (mentionState?.targetKey === 'global') closeMentionPopover()
        renderGlobalBar()
        renderCompareBar()
      } else {
        globalBarExpanded = true
        void ensureBotsLoaded()
        renderGlobalBar()
        renderCompareBar()
        ;(document.querySelector('textarea[data-global-input]') as HTMLTextAreaElement | null)?.focus()
      }
      return
    }
    case 'expand-global-bar':
      if (Date.now() < suppressGlobalPillClickUntil) return
      globalBarExpanded = true
      void ensureBotsLoaded()
      renderGlobalBar()
      renderCompareBar()
      ;(document.querySelector('textarea[data-global-input]') as HTMLTextAreaElement | null)?.focus()
      return
    case 'dismiss-global-bar':
      globalBarDismissed = true
      globalBarExpanded = false
      showSnapshotsDrawer = false
      if (mentionState?.targetKey === 'global') closeMentionPopover()
      saveGlobalBarPrefs()
      renderGlobalBar()
      renderCompareBar()
      showToast(
        L(
          '已隐藏悬浮按钮（勾选改动项自动出现，或从顶栏「AI 指令」/ 按 G 唤出）',
          'Floating pill hidden (auto-shows on multi-select, or press G / AI Bar)'
        )
      )
      return
    case 'collapse-global-bar':
      globalBarExpanded = false
      showSnapshotsDrawer = false
      globalInstructionDraft = ''
      if (mentionState?.targetKey === 'global') closeMentionPopover()
      renderGlobalBar()
      renderCompareBar()
      return
    case 'open-snapshots-from-pill':
      if (Date.now() < suppressGlobalPillClickUntil) return
      globalBarExpanded = true
      showSnapshotsDrawer = true
      renderGlobalBar()
      renderCompareBar()
      return
    case 'set-hunk-scope': {
      const hid = el.dataset.hunk
      const sc = el.dataset.scope as 'incremental' | 'full' | undefined
      if (hid && (sc === 'incremental' || sc === 'full')) {
        hunkDiffScopeMode.set(hid, sc)
        render()
      }
      return
    }
    case 'open-changelog-modal':
      openChangelogModal()
      return
    case 'close-changelog-modal':
      showChangelogModal = false
      renderChangelogModal()
      return
    case 'bind-changelog-file':
      await submitChangelogBinding({ pickKind: 'file' })
      return
    case 'bind-changelog-dir':
      await submitChangelogBinding({ pickKind: 'dir' })
      return
    case 'bind-changelog-manual': {
      const p = changelogPathDraft.trim()
      if (!p) {
        showToast(L('请先输入或粘贴本地路径。', 'Please enter a local path first.'), 'error')
        return
      }
      await submitChangelogBinding({ path: p })
      return
    }
    case 'clear-changelog-binding':
      await clearChangelogBindingAction()
      return
    case 'open-sync-modal':
      await openSyncModal()
      return
    case 'close-sync-modal':
      showSyncModal = false
      renderSyncModal()
      return
    case 'toggle-sync-settings':
      showSyncSettingsSection = !showSyncSettingsSection
      renderSyncModal()
      return
    case 'save-sync-config': {
      if (syncSavingConfig) return
      syncSavingConfig = true
      renderSyncModal()
      try {
        let targetPlat = syncPlatforms.find((p) => p.id === syncActivePlatformId)
        const trimmedUrl = syncProjectUrlDraft.trim()
        if (trimmedUrl) {
          try {
            const u = new URL(trimmedUrl)
            const urlBase = `${u.protocol}//${u.host}`.replace(/\/$/, '')
            const hostLower = u.hostname.toLowerCase()
            const isOverleaf = hostLower === 'overleaf.com' || hostLower.endsWith('.overleaf.com')
            const matchedByUrl = syncPlatforms.find(
              (p) => p.baseUrl.replace(/\/$/, '').toLowerCase() === urlBase.toLowerCase()
            )
            if (matchedByUrl) {
              targetPlat = matchedByUrl
            } else {
              const safeHost = hostLower.replace(/[^a-z0-9._-]+/g, '-')
              targetPlat = {
                id: isOverleaf ? 'overleaf' : `custom-${safeHost}`,
                kind: isOverleaf ? 'overleaf' : 'custom',
                label: isOverleaf ? 'Overleaf' : u.host,
                baseUrl: urlBase,
                cookieMode: syncCookieModeDraft
              }
            }
          } catch {
            // Keep selected platform when URL is incomplete
          }
        }
        const res = await orca.plugin.request('studio.saveSyncConfig', {
          worktreePath: currentDoc.worktreePath,
          projectUrl: syncProjectUrlDraft,
          ...(targetPlat
            ? {
                platformUpdate: {
                  id: targetPlat.id,
                  kind: targetPlat.kind as PlatformKind,
                  label: targetPlat.label,
                  baseUrl: targetPlat.baseUrl,
                  cookieMode: syncCookieModeDraft,
                  cookieFilePath: syncCookieFileDraft,
                  ...(syncCookieModeDraft === 'inline' && syncInlineCookieDraft.trim()
                    ? { inlineCookie: syncInlineCookieDraft.trim() }
                    : {})
                }
              }
            : {})
        })
        if (!res.ok) {
          showToast(`${L('保存同步配置失败：', 'Failed to save sync config: ')}${res.error || 'Unknown error'}`, 'error')
          return
        }
        syncPlatforms = res.platforms
        syncBinding = res.binding
        if (targetPlat) syncActivePlatformId = targetPlat.id
        syncInlineCookieDraft = ''
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.binding?.cookieConfigured) showSyncSettingsSection = false
        showToast(L('平台凭据与论文项目链接已安全保存。', 'Project URL and credentials saved securely.'))
      } finally {
        syncSavingConfig = false
        renderSyncModal()
      }
      return
    }
    case 'run-sync-preflight': {
      if (syncPreflightBusy) return
      syncPreflightBusy = true
      syncPreflight = null
      syncPushError = null
      syncPushFailedFiles = []
      syncSelectedFiles.clear()
      renderSyncModal()
      try {
        const res = await orca.plugin.request(
          'studio.remoteSyncPreflight',
          { worktreePath: currentDoc.worktreePath },
          { timeoutMs: 120_000 }
        )
        syncPreflight = res
        if (res.binding) syncBinding = res.binding
        if (res.ok && !res.blocked) {
          for (const a of res.actions) {
            if (a.action !== 'delete') syncSelectedFiles.add(a.file)
          }
        }
      } catch (err) {
        syncPreflight = {
          ok: false,
          blocked: true,
          blockReason: err instanceof Error ? err.message : String(err),
          pulledFresh: false,
          upstreamChangedFiles: [],
          newCommentsCount: 0,
          pendingHunksCount: 0,
          pendingImagesCount: 0,
          actions: []
        }
      } finally {
        syncPreflightBusy = false
        renderSyncModal()
      }
      return
    }
    case 'sync-preview-online': {
      const pf = syncPreflight
      showSyncModal = false
      renderSyncModal()
      await previewOnlineUpdates({
        mirrorRef: pf?.mirrorRef || pf?.mirrorCommit,
        baseCommit: pf?.mirrorBaseCommit
      })
      return
    }
    case 'sync-merge-online': {
      showSyncModal = false
      renderSyncModal()
      await mergeOnlineUpdatesAction()
      return
    }
    case 'sync-switch-latest-main': {
      const pf = syncPreflight
      showSyncModal = false
      renderSyncModal()
      if (pf?.mirrorRef || currentDoc.remoteMirror) {
        await previewOnlineUpdates({
          mirrorRef: pf?.mirrorRef || pf?.mirrorCommit,
          baseCommit: pf?.mirrorBaseCommit
        })
        return
      }
      const res = await orca.plugin.request('studio.switchComparison', {
        worktreePath: currentDoc.worktreePath,
        targetBranch: currentDoc.branch,
        targetWorktreePath: currentDoc.worktreePath,
        baseMode: 'default-branch'
      })
      if (res.ok && res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
        render()
        void loadComments()
        showToast(`已切换对比基线为最新 ${currentDoc.defaultBranch || 'main'}，请核对线上改动。`)
      }
      return
    }
    case 'sync-view-comments':
      showSyncModal = false
      renderSyncModal()
      showCommentsDrawer = true
      showNotesDrawer = false
      await loadComments()
      renderNotesDrawer()
      renderTopbar()
      return
    case 'confirm-sync-push': {
      if (syncPushBusy || syncSelectedFiles.size === 0) return
      const files = [...syncSelectedFiles]
      const ok = await showConfirmDialog({
        title: L('确认同步到线上', 'Confirm Online Sync'),
        message: L(
          `确定将选中的 ${files.length} 个文件增量同步到 ${syncBinding?.platformLabel || '线上平台'}（${syncBinding?.projectUrl || ''}）吗？`,
          `Push ${files.length} selected file(s) to ${syncBinding?.platformLabel || 'remote platform'} (${syncBinding?.projectUrl || ''})?`
        ),
        confirmLabel: L('立即推送', 'Push Now')
      })
      if (!ok) return
      syncPushBusy = true
      syncPushError = null
      syncPushFailedFiles = []
      renderSyncModal()
      try {
        const res = await orca.plugin.request(
          'studio.remoteSyncPush',
          {
            worktreePath: currentDoc.worktreePath,
            selectedFiles: files,
            allowDelete: syncAllowDelete,
            mergeToMainAfter: syncMergeAfter
          },
          { timeoutMs: 120_000 }
        )
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.ok) {
          showSyncModal = false
          renderSyncModal()
          render()
          showToast(`线上同步完成：${res.summary}`)
        } else {
          syncPushError = res.summary || res.error || L('推送失败，请查看下方错误明细。', 'Push failed; see details below.')
          syncPushFailedFiles = res.failedFiles ?? []
          showToast(`部分或全部同步失败：${res.error || res.summary}`, 'error')
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        syncPushError = msg
        syncPushFailedFiles = []
        showToast(`线上同步异常：${msg}`, 'error')
      } finally {
        syncPushBusy = false
        renderSyncModal()
      }
      return
    }
    case 'toggle-other-files':
      showOtherFiles = !showOtherFiles
      render()
      return
    case 'create-worktree': {
      if (!currentDoc?.repoRoot || !currentDoc.branch || isCreatingWorktree) return
      isCreatingWorktree = true
      renderCompareBar()
      try {
        const res = await orca.plugin.request('studio.createWorktree', {
          repoRoot: currentDoc.repoRoot,
          branchName: currentDoc.branch
        })
        if (!res.ok || !res.document) {
          showToast(`创建 Worktree 失败：${res.error || '未知错误'}`, 'error')
          return
        }
        applyCommentDrafts(res.document)
        currentDoc = res.document
        syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
        pdfMatchCache.clear()
        render()
        showToast(`已为 ${currentDoc.branch} 创建可编辑 Worktree，现在可以直接编辑或派发 Bot。`)
      } finally {
        isCreatingWorktree = false
        renderCompareBar()
      }
      return
    }
    case 'apply-all': {
      isApplying = true
      render()
      try {
        const res = await orca.plugin.request('studio.applyProposals', {
          worktreePath: currentDoc.worktreePath,
          recompile: false
        })
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        if (res.appliedCount > 0) {
          editingHunkIds.clear()
          inlineEditDrafts.clear()
        }
        showToast(
          `已写入 ${res.appliedCount} 处新版本（需要更新 PDF 请点顶栏「编译 PDF」）。` +
            (res.skipped.length > 0 ? `${res.skipped.length} 处没写入。` : '')
        )
      } finally {
        isApplying = false
        render()
      }
      return
    }
    case 'discard-proposal': {
      if (!el.dataset.job) return
      const res = await orca.plugin.request('studio.discardProposal', {
        worktreePath: currentDoc.worktreePath,
        hunkId,
        jobId: el.dataset.job
      })
      if (res.document) {
        applyCommentDrafts(res.document)
        currentDoc = res.document
      }
      render()
      return
    }
    case 'rebuild-original-pdf': {
      await requestOriginalPdf(true)
      return
    }
    case 'recompile-pdf': {
      isCompiling = true
      renderTopbar()
      renderPdfStatusBar()
      if (pdfKind === 'original' || isOriginalPdfStaleAgainstCloud(currentDoc)) {
        void requestOriginalPdf(true)
      }
      try {
        const res = await orca.plugin.request(
          'studio.recompilePdf',
          { worktreePath: currentDoc.worktreePath },
          { timeoutMs: 120_000 }
        )
        if (res.document) {
          applyCommentDrafts(res.document)
          currentDoc = res.document
        }
        void ensurePdfLoaded(true)
        if (res.ok) showToast(`编译完成。${res.summary}`)
        else showToast(`编译失败：${res.error || res.summary}`, 'error')
      } catch (err) {
        showToast(
          `编译异常：${err instanceof Error ? err.message : String(err)}`,
          'error'
        )
      } finally {
        isCompiling = false
        render()
      }
      return
    }
    case 'refresh': {
      const res = await orca.plugin.request('studio.refreshSession', {
        worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
        preserveDecisions: true,
        targetBranch: currentDoc.branch,
        baseMode: currentDoc.baseMode,
        ...(currentDoc.customBaseRef ? { customBaseRef: currentDoc.customBaseRef } : {}),
        ...(currentDoc.customTargetRef ? { customTargetRef: currentDoc.customTargetRef } : {})
      })
      applyCommentDrafts(res.document)
      currentDoc = res.document
      applyIncomingJobs(res.jobs)
      pdfMatchCache.clear()
      render()
      void loadComments()
      showToast(`已重新读取，共 ${currentDoc.hunks.length} 处改动。`)
      return
    }
    case 'open-tex': {
      if (!el.dataset.file) return
      const res = await orca.plugin.request('studio.openTexFile', {
        worktreePath: currentDoc.worktreePath,
        relPath: el.dataset.file
      })
      if (!res.opened && res.error) showToast(res.error, 'error')
      return
    }
    case 'pdf-prev':
      if (pdfCurrentPage > 1) pdfViewer?.scrollToPage(pdfCurrentPage - 1)
      return
    case 'pdf-next':
      if (pdfCurrentPage < pdfPageCount) pdfViewer?.scrollToPage(pdfCurrentPage + 1)
      return
    case 'pdf-zoom-in':
      pdfViewer?.zoomIn()
      return
    case 'pdf-zoom-out':
      pdfViewer?.zoomOut()
      return
    case 'pdf-zoom-reset':
      pdfViewer?.resetZoom()
      return
    case 'pdf-toggle-follow':
      pdfAutoFollow = !pdfAutoFollow
      renderPdfFloatingBar()
      return
    case 'pdf-toggle-tint':
      pdfWarmTint = !pdfWarmTint
      pdfViewer?.setWarmTint(pdfWarmTint)
      renderPdfFloatingBar()
      return
    case 'pdf-export': {
      const bytes = pdfViewer?.getLoadedBytes()
      if (!bytes || !currentDoc) {
        showToast(L('当前没有可导出的已加载 PDF', 'No loaded PDF to export'), 'error')
        return
      }
      const suffix = pdfKind === 'original' ? 'original' : pdfKind === 'clean' ? 'clean' : 'diff'
      const suggestedName = `${currentDoc.paperSlug}_${currentDoc.branch.replace(/[^A-Za-z0-9._-]+/g, '-')}_${suffix}.pdf`
      try {
        const res = await orca.files.saveAs({
          suggestedName,
          mimeType: 'application/pdf',
          data: bytes.buffer as ArrayBuffer
        })
        if (res.status === 'saved') {
          showToast(t(uiLocale(), 'ed.pdfExportSuccess'))
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
      return
    }
    case 'pdf-open-ext': {
      const p = getActivePdfPath()
      if (p) await orca.plugin.request('studio.openPdfExternal', { pdfPath: p })
      return
    }
  }
}

/* ------------------------------------------------------------------ boot */

function clickFocusesCard(ev: MouseEvent): void {
  const target = ev.target as HTMLElement | null
  if (!target || !currentDoc) return
  if (target.closest('button, a, input, textarea, select, summary, label, .inline-edit-wrap')) return
  const card = target.closest('[data-hunk-card]') as HTMLElement | null
  if (!card) return
  // Selecting text to copy should not move focus or jump the PDF
  if ((window.getSelection()?.toString() ?? '').length > 0) return
  const id = card.dataset.hunkCard
  if (id && id !== focusedHunkId) setFocusedHunk(id, { sync: 'auto' })
}

async function boot(): Promise<void> {
  const root = document.getElementById('root')
  if (!root) return
  mountShell(root)

  root.addEventListener('compositionstart', () => {
    isImeComposing = true
  })
  root.addEventListener('compositionend', () => {
    isImeComposing = false
  })
  root.addEventListener('focusout', () => {
    if (deferredBackgroundRender) {
      scheduleDeferredBackgroundRenderFlush(180)
    }
  })

  root.addEventListener(
    'toggle',
    (ev) => {
      const target = ev.target as HTMLDetailsElement | null
      const hid = target?.dataset?.rationaleHunk
      if (!target || target.tagName !== 'DETAILS' || !hid) return
      if (target.open) openRationaleIds.add(hid)
      else openRationaleIds.delete(hid)
    },
    true
  )

  root.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target) return

    if (shortcutsPopoverEl && !shortcutsPopoverEl.hidden && !target.closest('#shortcuts-popover, #shortcuts-btn')) {
      toggleShortcuts(false)
    }
    if (
      commentPopoverEl &&
      !commentPopoverEl.hidden &&
      !target.closest('#comment-popover, [data-cmt], [data-action="hunk-comments"]')
    ) {
      hideCommentPopover()
    }
    if (
      mentionPopoverEl &&
      !mentionPopoverEl.hidden &&
      !target.closest('#mention-popover, textarea[data-comment-input], [data-action="insert-mention"]')
    ) {
      closeMentionPopover()
    }
    if (
      comparePopoverEl &&
      !comparePopoverEl.hidden &&
      !target.closest('#compare-popover, [data-action="open-base-menu"], [data-action="open-target-menu"]')
    ) {
      closeCompareMenu()
    }
    if (showRoundModal && target === roundModalHostEl) {
      if (!roundBusy) {
        showRoundModal = false
        renderRoundModal()
      }
      return
    }
    if (showChangelogModal && target === changelogModalHostEl) {
      showChangelogModal = false
      renderChangelogModal()
      return
    }
    if (showSyncModal && target === syncModalHostEl) {
      showSyncModal = false
      renderSyncModal()
      return
    }

    // Highlighter marks on the original text open their comments
    const markEl = target.closest('mark[data-cmt]') as HTMLElement | null
    if (markEl?.dataset.cmt) {
      ev.stopPropagation()
      showCommentPopover(markEl.dataset.cmt.split(' '), markEl)
      return
    }

    const streamViewBtn = target.closest('[data-stream-view]') as HTMLElement | null
    if (streamViewBtn?.dataset.streamView) {
      const nextView = streamViewBtn.dataset.streamView as StreamViewMode
      if (nextView !== streamViewMode) {
        streamViewMode = nextView
        if (nextView === 'full') {
          void loadFullManuscriptCompare(fullCompareFile ?? currentDoc?.mainTex)
        } else {
          render()
        }
      }
      return
    }
    const fileBtn = target.closest('[data-file-filter]') as HTMLElement | null
    if (fileBtn?.dataset.fileFilter) {
      fileFilter = fileBtn.dataset.fileFilter
      renderedCardsLimit = CARD_WINDOW_STEP
      if (reviewPaneEl) reviewPaneEl.scrollTop = 0
      render()
      return
    }
    const actorBtn = target.closest('[data-actor-filter]') as HTMLElement | null
    if (actorBtn?.dataset.actorFilter) {
      actorFilter = actorBtn.dataset.actorFilter as ActorFilterKind
      renderedCardsLimit = CARD_WINDOW_STEP
      if (reviewPaneEl) reviewPaneEl.scrollTop = 0
      render()
      return
    }
    const filterBtn = target.closest('[data-filter]') as HTMLElement | null
    if (filterBtn?.dataset.filter) {
      filter = filterBtn.dataset.filter as FilterKind
      renderedCardsLimit = CARD_WINDOW_STEP
      if (reviewPaneEl) reviewPaneEl.scrollTop = 0
      render()
      return
    }
    const modeBtn = target.closest('[data-diff-mode]') as HTMLElement | null
    if (modeBtn?.dataset.diffMode) {
      diffMode = modeBtn.dataset.diffMode as DiffViewMode
      render()
      return
    }
    const typoBtn = target.closest('[data-typo-mode]') as HTMLElement | null
    if (typoBtn?.dataset.typoMode) {
      typoMode = typoBtn.dataset.typoMode as TypographyMode
      render()
      return
    }
    const pdfKindBtn = target.closest('[data-pdf-kind]') as HTMLElement | null
    if (pdfKindBtn?.dataset.pdfKind) {
      const nextKind = pdfKindBtn.dataset.pdfKind as PdfKind
      if (nextKind !== pdfKind) {
        pdfKind = nextKind
        pdfMatchCache.clear()
        renderPdfFloatingBar()
        renderPdfStatusBar()
        void ensurePdfLoaded(true)
        if (nextKind === 'original' && isOriginalPdfStaleAgainstCloud(currentDoc) && !originalBuilding) {
          void requestOriginalPdf(true)
        }
      } else if (nextKind === 'original' && isOriginalPdfStaleAgainstCloud(currentDoc) && !originalBuilding) {
        void requestOriginalPdf(true)
      }
      return
    }

    const actionEl = target.closest('[data-action]') as HTMLElement | null
    if (actionEl) {
      if (actionEl.dataset.action !== 'focus-hunk') ev.stopPropagation()
      void handleAction(actionEl)
      return
    }

    // Broadcast local cursor line when clicking inside Full Dual-Column right-hand draft
    const fullRowEl = target.closest('.full-ms-row') as HTMLElement | null
    if (fullRowEl && currentDoc?.liveCloud?.connected && !currentDoc.isReadOnly) {
      const rLine = Number(fullRowEl.dataset.rightLine || 1)
      const fName = fullRowEl.dataset.file || currentDoc.mainTex
      void orca.plugin
        .request('studio.updateLocalCursor', {
          worktreePath: currentDoc.worktreePath,
          file: fName,
          row: rLine,
          column: 0
        })
        .catch(() => {})
    }

    clickFocusesCard(ev)
  })

  root.addEventListener('dblclick', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target || !currentDoc) return
    if (target.closest('button, a, input, textarea, select, mark')) return
    const editable = target.closest('[data-split-editable]') as HTMLElement | null
    const id = editable?.dataset.splitEditable
    if (id) {
      window.getSelection()?.removeAllRanges()
      startInlineEdit(id)
    }
  })

  root.addEventListener('input', (ev) => {
    const target = ev.target as HTMLInputElement | HTMLTextAreaElement | null
    if (!target || !currentDoc) return
    if (target instanceof HTMLInputElement && target.dataset.imgSwipe) {
      const imgId = target.dataset.imgSwipe
      const pct = Math.max(0, Math.min(100, Number(target.value) || 50))
      imageSwipePercents.set(imgId, pct)
      const stage = root.querySelector(`[data-swipe-stage="${CSS.escape(imgId)}"]`) as HTMLElement | null
      if (stage) stage.style.setProperty('--swipe', `${pct}%`)
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-custom-base-input')) {
      customBaseInputDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-custom-target-input')) {
      customTargetInputDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-changelog-path-input')) {
      changelogPathDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-round-pass-label')) {
      roundPassLabelDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-round-next-branch')) {
      roundNextBranchDraft = target.value
      const previewEl = roundModalHostEl?.querySelector('[data-round-next-preview]')
      if (previewEl && currentDoc) {
        previewEl.textContent = roundNextBranchDraft.trim() || suggestNextRoundBranchClient(currentDoc.branch)
      }
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-round-archive-label')) {
      roundArchiveLabelDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sync-project-url')) {
      syncProjectUrlDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sync-cookie-file')) {
      syncCookieFileDraft = target.value
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sync-inline-cookie')) {
      syncInlineCookieDraft = target.value
      return
    }
    if (target instanceof HTMLTextAreaElement && target.hasAttribute('data-global-input')) {
      globalInstructionDraft = target.value
      target.style.height = 'auto'
      target.style.height = `${Math.min(140, Math.max(30, target.scrollHeight))}px`
      updateMentionChips('global', target.value)
      syncMentionForTextarea(target)
      return
    }
    if (target instanceof HTMLTextAreaElement && target.dataset.imgCommentInput) {
      const imgId = target.dataset.imgCommentInput
      imageCommentDrafts.set(imgId, target.value)
      updateMentionChips(`img:${imgId}`, target.value)
      syncMentionForTextarea(target)
      return
    }
    if (target instanceof HTMLTextAreaElement && target.dataset.inlineEdit) {
      inlineEditDrafts.set(target.dataset.inlineEdit, target.value)
      autoSizeInlineTextarea(target)
      return
    }
    if (!(target instanceof HTMLTextAreaElement) || !target.dataset.commentInput) return
    const hunkId = target.dataset.commentInput
    const hunk = currentDoc.hunks.find((h) => h.hunkId === hunkId)
    if (hunk) {
      hunk.draftComment = target.value
      commentDrafts.set(draftKey(currentDoc.worktreePath, hunkId), target.value)
      persistDraftsSoon()
    }
    updateMentionChips(hunkId, target.value)
    syncMentionForTextarea(target)
  })

  root.addEventListener('keyup', (ev) => {
    const target = ev.target as HTMLTextAreaElement | null
    if (!target || !(target instanceof HTMLTextAreaElement)) return
    if (!getMentionTargetKey(target)) return
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'Home' || ev.key === 'End') {
      syncMentionForTextarea(target)
    }
  })

  root.addEventListener('change', (ev) => {
    const target = ev.target as HTMLInputElement | HTMLSelectElement | null
    if (!target) return
    if (target instanceof HTMLSelectElement && target.hasAttribute('data-sync-platform-select')) {
      hydratePlatformDraft(target.value)
      renderSyncModal()
      return
    }
    if (target instanceof HTMLSelectElement && target.hasAttribute('data-sync-cookie-mode')) {
      syncCookieModeDraft = target.value === 'inline' ? 'inline' : 'file'
      renderSyncModal()
      return
    }
    if (target instanceof HTMLInputElement && target.dataset.syncFile) {
      if (target.checked) syncSelectedFiles.add(target.dataset.syncFile)
      else syncSelectedFiles.delete(target.dataset.syncFile)
      renderSyncModal()
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sync-allow-delete')) {
      syncAllowDelete = target.checked
      renderSyncModal()
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sync-merge-after')) {
      syncMergeAfter = target.checked
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-round-switch-base')) {
      roundSwitchToPassBase = target.checked
      return
    }
    if (target instanceof HTMLInputElement && target.hasAttribute('data-round-create-next')) {
      roundCreateNext = target.checked
      renderRoundModal()
      return
    }
    if (target instanceof HTMLInputElement && target.dataset.selectHunk) {
      if (target.checked) selectedHunkIds.add(target.dataset.selectHunk)
      else selectedHunkIds.delete(target.dataset.selectHunk)
      renderGlobalBar()
      renderCompareBar()
      const card = root.querySelector(`[data-hunk-card="${CSS.escape(target.dataset.selectHunk)}"]`)
      card?.classList.toggle('batch-selected', target.checked)
      return
    }
    if (target instanceof HTMLInputElement && target.dataset.selectImg) {
      if (target.checked) selectedImageIds.add(target.dataset.selectImg)
      else selectedImageIds.delete(target.dataset.selectImg)
      renderGlobalBar()
      renderCompareBar()
      const card = root.querySelector(`[data-image-card="${CSS.escape(target.dataset.selectImg)}"]`)
      card?.classList.toggle('batch-selected', target.checked)
      return
    }
    if (target instanceof HTMLSelectElement && target.dataset.runner) {
      composerRunner.set(target.dataset.runner, target.value)
    } else if (target instanceof HTMLInputElement && target.dataset.structural) {
      if (target.checked) composerStructural.add(target.dataset.structural)
      else composerStructural.delete(target.dataset.structural)
    }
  })

  window.addEventListener('keydown', (ev) => {
    const target = ev.target as HTMLElement | null

    if (activeDialog) {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        closeActiveDialog(false)
      } else if (ev.key === 'Enter') {
        ev.preventDefault()
        closeActiveDialog(true)
      }
      return
    }

    if (target instanceof HTMLInputElement && target.hasAttribute('data-custom-base-input')) {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        const btn = comparePopoverEl?.querySelector('button[data-action="apply-custom-base"]') as HTMLElement | null
        if (btn) void handleAction(btn)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        closeCompareMenu()
      }
      return
    }

    if (target instanceof HTMLInputElement && target.hasAttribute('data-custom-target-input')) {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        const btn = comparePopoverEl?.querySelector('button[data-action="apply-custom-target"]') as HTMLElement | null
        if (btn) void handleAction(btn)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        closeCompareMenu()
      }
      return
    }

    if (ev.key === 'Escape' && openCompareMenu) {
      ev.preventDefault()
      closeCompareMenu()
      return
    }

    if (ev.key === 'Escape' && showChangelogModal) {
      ev.preventDefault()
      showChangelogModal = false
      renderChangelogModal()
      return
    }

    if (target instanceof HTMLInputElement && target.hasAttribute('data-changelog-path-input')) {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        const p = changelogPathDraft.trim()
        if (p) void submitChangelogBinding({ path: p })
      }
      return
    }

    if (ev.key === 'Escape' && showRoundModal) {
      ev.preventDefault()
      if (!roundBusy) {
        showRoundModal = false
        renderRoundModal()
      }
      return
    }

    if (ev.key === 'Escape' && showSyncModal) {
      ev.preventDefault()
      showSyncModal = false
      renderSyncModal()
      return
    }

    if (target instanceof HTMLTextAreaElement && target.hasAttribute('data-global-input')) {
      if (handleMentionKeydown(ev, target, 'global')) return
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault()
        closeMentionPopover()
        const btn = root.querySelector('button[data-action="dispatch-global"]') as HTMLElement | null
        if (btn) void handleAction(btn)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        closeMentionPopover()
        globalBarExpanded = false
        showSnapshotsDrawer = false
        globalInstructionDraft = ''
        renderGlobalBar()
        renderCompareBar()
      }
      return
    }

    if (target instanceof HTMLTextAreaElement && target.dataset.imgCommentInput) {
      const imgId = target.dataset.imgCommentInput
      const targetKey = `img:${imgId}`
      if (handleMentionKeydown(ev, target, targetKey)) return
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault()
        closeMentionPopover()
        const btn = root.querySelector(
          `button[data-action="dispatch-img-refine"][data-img="${CSS.escape(imgId)}"]`
        ) as HTMLElement | null
        if (btn) void handleAction(btn)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        closeMentionPopover()
        openImageComposerIds.delete(imgId)
        render()
      }
      return
    }

    if (target instanceof HTMLTextAreaElement && target.dataset.inlineEdit) {
      const id = target.dataset.inlineEdit
      if ((ev.metaKey || ev.ctrlKey) && (ev.key.toLowerCase() === 's' || ev.key === 'Enter')) {
        ev.preventDefault()
        void saveInlineEdit(id)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        cancelInlineEdit(id)
      }
      return
    }

    if (target instanceof HTMLTextAreaElement && target.dataset.commentInput) {
      const id = target.dataset.commentInput
      if (handleMentionKeydown(ev, target, id)) return
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault()
        closeMentionPopover()
        const btn = root.querySelector(
          `button[data-action="dispatch-refine"][data-hunk="${CSS.escape(id)}"]`
        ) as HTMLElement | null
        if (btn) void handleAction(btn)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        closeMentionPopover()
        openComposerIds.delete(id)
        render()
      }
      return
    }

    if (ev.key === 'Escape' && commentPopoverEl && !commentPopoverEl.hidden) {
      hideCommentPopover()
      return
    }
    if ((ev.key === 'Enter' || ev.key === ' ') && target instanceof HTMLElement && target.matches('mark[data-cmt]')) {
      ev.preventDefault()
      showCommentPopover((target.dataset.cmt || '').split(' '), target)
      return
    }
    if (ev.key === 'Escape' && shortcutsPopoverEl && !shortcutsPopoverEl.hidden) {
      toggleShortcuts(false)
      return
    }

    const isField =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    if (isField || ev.metaKey || ev.ctrlKey || ev.altKey || !currentDoc) return

    if (ev.key === '?') {
      ev.preventDefault()
      toggleShortcuts()
      return
    }
    if (ev.key.toLowerCase() === 'g' && !currentDoc.isReadOnly) {
      ev.preventDefault()
      const fakeBtn = document.createElement('button')
      fakeBtn.dataset.action = 'toggle-global-bar'
      void handleAction(fakeBtn)
      return
    }

    const vis = filterHunks(currentDoc)
    if (vis.length === 0) return
    const curIdx = vis.findIndex((h) => h.hunkId === focusedHunkId)
    const key = ev.key.toLowerCase()

    if (key === 'j' || key === 'k') {
      ev.preventDefault()
      let nextIdx: number
      if (curIdx < 0) nextIdx = 0
      else nextIdx = key === 'j' ? Math.min(vis.length - 1, curIdx + 1) : Math.max(0, curIdx - 1)
      setFocusedHunk(vis[nextIdx].hunkId, { scroll: true, sync: 'auto' })
      return
    }
    if (!focusedHunkId) return
    if (key === 'a') {
      ev.preventDefault()
      const h = currentDoc.hunks.find((x) => x.hunkId === focusedHunkId)
      if (h) void setStatus(h.hunkId, h.status === 'accepted' ? 'pending' : 'accepted')
    } else if (key === 'r') {
      ev.preventDefault()
      const h = currentDoc.hunks.find((x) => x.hunkId === focusedHunkId)
      if (h) void setStatus(h.hunkId, h.status === 'reverted' ? 'pending' : 'reverted')
    } else if (key === 'c') {
      ev.preventDefault()
      const btn = root.querySelector(
        `button[data-action="toggle-composer"][data-hunk="${CSS.escape(focusedHunkId)}"]`
      ) as HTMLElement | null
      if (btn) void handleAction(btn)
    } else if (key === 'e') {
      ev.preventDefault()
      startInlineEdit(focusedHunkId)
    } else if (key === 'p') {
      ev.preventDefault()
      setFocusedHunk(focusedHunkId, { sync: 'force' })
    }
  })

  session = await startReviewSession()
  await hydrateCommentDrafts()
  currentDoc = session.value
  applyCommentDrafts(currentDoc)
  if (currentDoc.hunks.length > 0) {
    focusedHunkId = (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0]).hunkId
  }
  render()

  session.onReplace((nextDoc) => {
    // Skip duplicate file-watcher notifications for snapshots already applied via RPC or studio.sessionUpdated,
    // and yield to the macrotask queue so Orca's ping -> pong watchdog heartbeat always gets immediate priority.
    if (
      currentDoc &&
      nextDoc.worktreePath === currentDoc.worktreePath &&
      nextDoc.generatedAt > 0 &&
      nextDoc.generatedAt <= currentDoc.generatedAt
    ) {
      return
    }
    pendingSessionReplaceDoc = nextDoc
    if (pendingSessionReplaceTimer !== null) window.clearTimeout(pendingSessionReplaceTimer)
    pendingSessionReplaceTimer = window.setTimeout(() => {
      pendingSessionReplaceTimer = null
      const docToApply = pendingSessionReplaceDoc
      pendingSessionReplaceDoc = null
      if (!docToApply) return
      if (
        currentDoc &&
        docToApply.worktreePath === currentDoc.worktreePath &&
        docToApply.generatedAt > 0 &&
        docToApply.generatedAt <= currentDoc.generatedAt
      ) {
        return
      }
      applyCommentDrafts(docToApply)
      currentDoc = docToApply
      requestBackgroundRender()
    }, 0)
  })

  if (currentDoc.worktreePath) {
    syncWorktreeWatcher(currentDoc.worktreePath, Boolean(currentDoc.isReadOnly))
    // Always sync stale snapshots immediately on boot (silent: true avoids re-broadcasting sessionUpdated back to ourselves)
    void orca.plugin
      .request('studio.refreshSession', {
        worktreePath: currentDoc.worktreePath,
        preserveDecisions: true,
        silent: true
      })
      .then((res) => {
        if (!currentDoc || res.document.worktreePath !== currentDoc.worktreePath) return
        const prevFp = currentDoc.worktreeFingerprint
        const prevHunks = currentDoc.hunks.length
        const prevImgs = currentDoc.imageChanges?.length ?? 0
        const prevCleanPdf = currentDoc.cleanPdfPath
        const prevDiffPdf = currentDoc.diffPdfPath
        const prevOrigPdf = currentDoc.originalPdfPath
        applyCommentDrafts(res.document)
        currentDoc = res.document
        applyIncomingJobs(res.jobs)
        if (!focusedHunkId || !currentDoc.hunks.some((h) => h.hunkId === focusedHunkId)) {
          focusedHunkId =
            (currentDoc.hunks.find((h) => h.status === 'pending') ?? currentDoc.hunks[0])?.hunkId ?? null
        }
        imageAssetsCache.clear()
        render()
        const pdfPathChanged =
          prevCleanPdf !== currentDoc.cleanPdfPath ||
          prevDiffPdf !== currentDoc.diffPdfPath ||
          prevOrigPdf !== currentDoc.originalPdfPath
        if (pdfPathChanged || pdfPageCount === 0) {
          const target = currentDoc.hunks.find((h) => h.hunkId === focusedHunkId)
          if (target) void syncHunkToPdf(target, { forceJump: true })
          else void ensurePdfLoaded(true)
        }
        if (
          !currentDoc.isReadOnly &&
          !currentDoc.customTargetRef &&
          currentDoc.baseMode !== 'custom' &&
          currentDoc.remoteBinding?.cookieConfigured &&
          (!currentDoc.isLiveCloudBaseline || currentDoc.isOfflineCloudSnapshot) &&
          !currentDoc.liveCloud?.connected &&
          !manualLiveDisconnect &&
          !isConnectingLive
        ) {
          void orca.plugin
            .request('studio.connectLiveCloud', {
              worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
              enabled: true
            })
            .then((lr) => {
              if (lr.document && currentDoc) {
                applyCommentDrafts(lr.document)
                currentDoc = lr.document
                fullCompareData = null
                render()
              } else if (lr.liveCloud && currentDoc) {
                currentDoc.liveCloud = lr.liveCloud
                renderCompareBar()
              }
            })
            .catch(() => {})
        }
        if (
          prevFp !== currentDoc.worktreeFingerprint ||
          prevHunks !== currentDoc.hunks.length ||
          prevImgs !== (currentDoc.imageChanges?.length ?? 0)
        ) {
          const imgCount = currentDoc.imageChanges?.length ?? 0
          showToast(
            `已同步工作树最新改动（${currentDoc.hunks.length} 处文字改动` +
              (imgCount > 0 ? `，${imgCount} 张图片变化` : '') +
              '）'
          )
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg) {
          showToast(
            L(`未能同步最新审阅状态：${msg.slice(0, 140)}`, `Failed to sync latest session: ${msg.slice(0, 140)}`),
            'error'
          )
        }
        // Fallback: load jobs directly if refresh failed transiently
        void orca.plugin
          .request('studio.getJobs', { worktreePath: currentDoc!.worktreePath })
          .then((jr) => {
            applyIncomingJobs(jr.jobs)
            render()
          })
          .catch(() => {})
      })
    const first = currentDoc.hunks.find((h) => h.hunkId === focusedHunkId)
    if (first) void syncHunkToPdf(first, { forceJump: true })
    else void ensurePdfLoaded(false)
  }

  orca.plugin.on('studio.jobsUpdated', (ev) => {
    if (!currentDoc || ev.worktreePath !== currentDoc.worktreePath) return
    applyIncomingJobs(ev.jobs)
    requestBackgroundRender()
  })

  // Keep the worker & Overleaf live Socket.IO daemon awake while the review studio tab is open
  // (prevents Orca's ~5-minute idle worker reaper from dropping live collaboration into cold offline state)
  if (liveKeepAliveTimer !== null) window.clearInterval(liveKeepAliveTimer)
  liveKeepAliveTimer = window.setInterval(() => {
    if (!currentDoc || !currentDoc.worktreePath) return
    const hasCloud = Boolean(
      currentDoc.remoteBinding?.cookieConfigured || currentDoc.liveCloud?.connected
    )
    if (!hasCloud) return
    if (
      !currentDoc.isReadOnly &&
      !currentDoc.customTargetRef &&
      currentDoc.baseMode !== 'custom' &&
      currentDoc.remoteBinding?.cookieConfigured &&
      !currentDoc.liveCloud?.connected &&
      !manualLiveDisconnect &&
      !isConnectingLive
    ) {
      void orca.plugin
        .request('studio.connectLiveCloud', {
          worktreePath: currentDoc.liveWorktreePath || currentDoc.worktreePath,
          enabled: true
        })
        .then((lr) => {
          if (lr.document && currentDoc) {
            applyCommentDrafts(lr.document)
            currentDoc = lr.document
            fullCompareData = null
            render()
          }
        })
        .catch(() => {})
      return
    }
    void orca.plugin
      .request('studio.getJobs', { worktreePath: currentDoc.worktreePath })
      .catch(() => {})
  }, 55_000)

  window.addEventListener('beforeunload', () => {
    disconnectCardsSentinelObserver()
    if (pendingSessionReplaceTimer !== null) {
      window.clearTimeout(pendingSessionReplaceTimer)
      pendingSessionReplaceTimer = null
    }
    if (deferredBackgroundRenderTimer !== null) {
      window.clearTimeout(deferredBackgroundRenderTimer)
      deferredBackgroundRenderTimer = null
    }
    syncWorktreeWatcher(null)
    if (activeJobPollTimer !== null) {
      window.clearInterval(activeJobPollTimer)
      activeJobPollTimer = null
    }
    if (liveKeepAliveTimer !== null) {
      window.clearInterval(liveKeepAliveTimer)
      liveKeepAliveTimer = null
    }
  })

  const applySessionUpdateDoc = (
    nextDoc: ReviewDocument,
    opts?: { autoSynced?: boolean }
  ) => {
    if (!currentDoc || nextDoc.worktreePath !== currentDoc.worktreePath) return
    if (currentDoc.customTargetRef && !nextDoc.customTargetRef && opts?.autoSynced) {
      currentDoc.remoteMirror = nextDoc.remoteMirror
      currentDoc.checkpoints = nextDoc.checkpoints
      currentDoc.availableBranches = nextDoc.availableBranches
      renderCompareBar()
      renderStudioBanners()
      return
    }
    const prevImgSig = (currentDoc.imageChanges ?? []).map((x) => `${x.imageId}:${x.contentHash}`).join('|')
    const nextImgSig = (nextDoc.imageChanges ?? []).map((x) => `${x.imageId}:${x.contentHash}`).join('|')
    if (prevImgSig !== nextImgSig) imageAssetsCache.clear()
    applyCommentDrafts(nextDoc)
    currentDoc = nextDoc
    if (streamViewMode === 'full') {
      if (!isUserBusyEditingOrScrolling()) {
        void loadFullManuscriptCompare(fullCompareFile ?? currentDoc.mainTex, true)
      } else {
        deferredBackgroundRender = true
        scheduleDeferredBackgroundRenderFlush(600)
      }
    } else {
      requestBackgroundRender()
    }
    if (opts?.autoSynced) {
      const reopened = nextDoc.hunks.filter((h) => h.reopenedAfterEdit).length
      const imgCount = nextDoc.imageChanges?.length ?? 0
      const suffix = reopened > 0 ? `，其中 ${reopened} 处已采纳块被修改已标为待复核` : ''
      const imgPart = imgCount > 0 ? `、${imgCount} 张图片变化` : ''
      showToast(`检测到外部新改动，已自动同步（共 ${nextDoc.hunks.length} 处文字改动${imgPart}${suffix}）`)
    }
  }

  orca.plugin.on('studio.sessionUpdated', (ev) => {
    if (!currentDoc || ev.worktreePath !== currentDoc.worktreePath) return
    if (ev.generatedAt && currentDoc.generatedAt > 0 && currentDoc.generatedAt >= ev.generatedAt) {
      return
    }
    if (ev.reloadRequired || !ev.document) {
      if (ev.autoSynced) pendingReloadAutoSynced = true
      if (reloadSessionInFlight) return
      reloadSessionInFlight = true
      void orca.plugin
        .request('studio.refreshSession', {
          worktreePath: currentDoc.worktreePath,
          preserveDecisions: true,
          cachedOnly: true,
          silent: true
        })
        .then((res) => {
          const autoSynced = pendingReloadAutoSynced || Boolean(ev.autoSynced)
          pendingReloadAutoSynced = false
          applySessionUpdateDoc(res.document, { autoSynced })
        })
        .catch(() => {
          pendingReloadAutoSynced = false
        })
        .finally(() => {
          reloadSessionInFlight = false
        })
      return
    }
    applySessionUpdateDoc(ev.document, { autoSynced: ev.autoSynced })
  })

  orca.plugin.on('studio.liveCloudUpdated', (ev) => {
    if (!currentDoc) return
    const liveWt = currentDoc.liveWorktreePath || currentDoc.worktreePath
    if (ev.worktreePath !== currentDoc.worktreePath && ev.worktreePath !== liveWt) return
    const prevDocsSig = (currentDoc.liveCloud?.docs ?? []).map((d) => `${d.file}:${d.version}`).join('|')
    const nextDocsSig = (ev.liveCloud?.docs ?? []).map((d) => `${d.file}:${d.version}`).join('|')
    currentDoc.liveCloud = ev.liveCloud
    renderCompareBar()
    renderTimelineBar()

    const activeEl = document.activeElement
    const isTypingInField =
      activeEl instanceof HTMLTextAreaElement ||
      (activeEl instanceof HTMLInputElement && activeEl.type !== 'checkbox')

    if (streamViewMode === 'full') {
      if (fullCompareData && prevDocsSig === nextDocsSig) {
        fullCompareData.collaborators = ev.liveCloud.collaborators
        if (!isTypingInField && !isUserBusyEditingOrScrolling()) render()
      } else {
        if (fullLiveRefreshTimer !== null) window.clearTimeout(fullLiveRefreshTimer)
        fullLiveRefreshTimer = window.setTimeout(() => {
          fullLiveRefreshTimer = null
          if (!isUserBusyEditingOrScrolling()) {
            void loadFullManuscriptCompare(fullCompareFile ?? currentDoc?.mainTex, true)
          } else {
            deferredBackgroundRender = true
            scheduleDeferredBackgroundRenderFlush(600)
          }
        }, 120)
      }
    } else {
      // Surgical in-place cursor strip update: NEVER rebuilds `.hunk-card` DOM or interrupts open composers/scrolling!
      if (cardsLiveCursorTimer !== null) window.clearTimeout(cardsLiveCursorTimer)
      cardsLiveCursorTimer = window.setTimeout(() => {
        cardsLiveCursorTimer = null
        updateCardsLiveCursorStripInPlace()
      }, 100)
    }
  })

  orca.plugin.on('studio.pdfUpdated', (ev) => {
    if (!currentDoc || ev.worktreePath !== currentDoc.worktreePath) return
    currentDoc.cleanPdfPath = ev.cleanPdfPath
    currentDoc.diffPdfPath = ev.diffPdfPath
    pdfMatchCache.clear()
    if (paneMode !== 'review-only' && pdfKind !== 'original') void ensurePdfLoaded(true)
  })

  orca.plugin.on('studio.originalPdfUpdated', (ev) => {
    if (!currentDoc || ev.worktreePath !== currentDoc.worktreePath) return
    originalBuilding = false
    if (!ev.ok || !ev.originalPdfPath) {
      renderPdfStatusBar()
      if (pdfKind === 'original' && !currentDoc.originalPdfPath) {
        void pdfViewer?.showMessage(ev.summary || '原稿 PDF 编译失败。')
      }
      showToast(ev.summary || '原稿 PDF 编译失败。', 'error')
      return
    }
    currentDoc.originalPdfPath = ev.originalPdfPath
    const stamped = (ev as { originalPdfBuiltForStamp?: string }).originalPdfBuiltForStamp
    if (stamped) {
      currentDoc.originalPdfBuiltForStamp = stamped
    } else if (currentDoc.cloudBaselineStamp) {
      currentDoc.originalPdfBuiltForStamp = currentDoc.cloudBaselineStamp
    }
    commentMarksForPath = null
    pdfMatchCache.clear()
    renderPdfStatusBar()
    if (pdfKind === 'original' && paneMode !== 'review-only') void ensurePdfLoaded(true)
  })

  void loadComments()
  void ensureBotsLoaded()
}

void boot()
