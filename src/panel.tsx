import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  env,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { formatBytes, resolveLocale, t, type Locale } from './i18n'
import type {
  AvailableBot,
  BoundLocalFolder,
  CacheStats,
  ConcreteRunnerMode,
  EnvDoctorReport,
  LanguageSetting,
  NonGitFolderHint,
  PaperRepoSummary,
  RefinementJob,
  RunnerMode,
  WorktreeSummary
} from './types'

const repos = atom<PaperRepoSummary[]>([])
const worktrees = atom<WorktreeSummary[]>([])
const jobs = atom<RefinementJob[]>([])
const boundFolders = atom<BoundLocalFolder[]>([])
const nonGitFolders = atom<NonGitFolderHint[]>([])
const availableBots = atom<AvailableBot[]>([])
const selectedKey = atom<string | null>('selectedTargetKey', null, { persist: 'plugin' })
const loading = atom(true)
const busyAction = atom<string | null>(null)
const notice = atom<string | null>(null)
const bindInput = atom('')
const bindKind = atom<'paper' | 'scan-root'>('paper')
const showBindBox = atom(false)
const envReport = atom<EnvDoctorReport | null>(null)
const envChecking = atom(false)
const cacheStats = atom<CacheStats | null>(null)
const runnerInfo = atom<{
  language: LanguageSetting
  botNameOrId: string
  botServerOn?: string
  runnerMode: RunnerMode
  resolvedAiEngine: ConcreteRunnerMode | 'none'
  maxConcurrency: number
  botWaitTimeoutMinutes: number
}>({
  language: 'auto',
  botNameOrId: '',
  runnerMode: 'auto',
  resolvedAiEngine: 'none',
  maxConcurrency: 3,
  botWaitTimeoutMinutes: 60
})

type TargetItem = {
  key: string
  paperSlug: string
  repoRoot: string
  defaultBranch: string
  branch: string
  worktreePath: string | null
  isReadOnly: boolean
  isMainWorktree: boolean
  isOrcaScratch: boolean
  hasReviewSession: boolean
  isDirty: boolean
  dirtyCount: number
  iterationTag: string
  totalHunks: number
  acceptedHunks: number
  revertedHunks: number
  imageCount: number
  needsDecisionCount: number
  runningJobs: number
  readyProposals: number
  diffPdfPath: string | null
  remotePlatform?: string | null
  remoteEnv?: string | null
  alternateItems?: TargetItem[]
}

function isOrcaScratchPath(p: string | null | undefined): boolean {
  return Boolean(p && /[\\/]orca[\\/]workspaces[\\/]/i.test(p))
}

function scoreCandidateForPaper(item: TargetItem): number {
  let score = 0
  if (!item.isReadOnly) score += 1_000
  if (!item.isOrcaScratch) score += 500
  if (item.runningJobs > 0 || item.readyProposals > 0) score += 400
  if (item.isDirty) score += 250
  if (item.hasReviewSession) score += 120
  if (item.branch !== item.defaultBranch && (item.isDirty || item.hasReviewSession)) score += 60
  if (item.isMainWorktree) score += 30
  return score
}

function currentLocale(): Locale {
  return resolveLocale(read(runnerInfo).language, env.locale)
}

function buildTargetItems(
  repoList: PaperRepoSummary[],
  wtList: WorktreeSummary[],
  preferredKey?: string | null
): TargetItem[] {
  if (repoList.length > 0) {
    const wtByPath = new Map(wtList.map((w) => [w.worktreePath, w]))
    const primaryItems: TargetItem[] = []

    for (const r of repoList) {
      const remotePlatform =
        r.remotePlatform || (r.remoteProjectUrl ? 'Overleaf' : null)
      const candidates: TargetItem[] = []

      for (const b of r.branches) {
        const scratch = isOrcaScratchPath(b.worktreePath)
        // Hide clean Orca agent scratch worktrees unless explicitly selected or running jobs
        if (
          scratch &&
          !b.isDirty &&
          (b.runningJobs ?? 0) === 0 &&
          (b.readyProposals ?? 0) === 0 &&
          preferredKey !== `${r.repoRoot}::${b.name}`
        ) {
          continue
        }
        const wt = b.worktreePath ? wtByPath.get(b.worktreePath) : undefined
        candidates.push({
          key: `${r.repoRoot}::${b.name}`,
          paperSlug: r.paperSlug,
          repoRoot: r.repoRoot,
          defaultBranch: r.defaultBranch,
          branch: b.name,
          worktreePath: b.worktreePath,
          isReadOnly: !b.worktreePath,
          isMainWorktree: b.isMainWorktree,
          isOrcaScratch: scratch,
          hasReviewSession: Boolean(b.reviewFilePath || wt?.reviewFilePath),
          isDirty: b.isDirty,
          dirtyCount: b.dirtyCount ?? 0,
          iterationTag: wt?.iterationTag ?? b.name,
          totalHunks: b.totalHunks ?? wt?.totalHunks ?? 0,
          acceptedHunks: b.acceptedHunks ?? wt?.acceptedHunks ?? 0,
          revertedHunks: b.revertedHunks ?? wt?.revertedHunks ?? 0,
          imageCount: b.imageCount ?? wt?.imageCount ?? 0,
          needsDecisionCount: wt?.needsDecisionCount ?? 0,
          runningJobs: b.runningJobs ?? wt?.runningJobs ?? 0,
          readyProposals: b.readyProposals ?? wt?.readyProposals ?? 0,
          diffPdfPath: wt?.diffPdfPath ?? null,
          remotePlatform,
          remoteEnv: r.remoteEnv
        })
      }

      if (candidates.length === 0) continue
      candidates.sort((a, b) => scoreCandidateForPaper(b) - scoreCandidateForPaper(a))

      const chosen =
        (preferredKey ? candidates.find((c) => c.key === preferredKey) : undefined) ??
        candidates[0]
      const alternates = candidates.filter(
        (c) => c.key !== chosen.key && (!c.isReadOnly || c.isDirty)
      )
      primaryItems.push({
        ...chosen,
        ...(alternates.length > 0 ? { alternateItems: alternates } : {})
      })
    }

    if (primaryItems.length > 0) {
      primaryItems.sort((a, b) => scoreCandidateForPaper(b) - scoreCandidateForPaper(a))
      return primaryItems
    }
  }

  return wtList.map((wt) => ({
    key: wt.worktreePath,
    paperSlug: wt.paperSlug,
    repoRoot: wt.repoRoot ?? wt.worktreePath,
    defaultBranch: wt.defaultBranch ?? 'main',
    branch: wt.branch,
    worktreePath: wt.worktreePath,
    isReadOnly: Boolean(wt.isReadOnly),
    isMainWorktree: Boolean(wt.isMainWorktree),
    isOrcaScratch: isOrcaScratchPath(wt.worktreePath),
    hasReviewSession: Boolean(wt.reviewFilePath),
    isDirty: false,
    dirtyCount: 0,
    iterationTag: wt.iterationTag,
    totalHunks: wt.totalHunks,
    acceptedHunks: wt.acceptedHunks,
    revertedHunks: wt.revertedHunks,
    imageCount: wt.imageCount ?? 0,
    needsDecisionCount: wt.needsDecisionCount,
    runningJobs: wt.runningJobs,
    readyProposals: wt.readyProposals,
    diffPdfPath: wt.diffPdfPath
  }))
}

async function refreshDiagnostics(): Promise<void> {
  set(envChecking, true)
  try {
    const [doctor, cache] = await Promise.all([
      plugin.request('studio.envDoctor', { refresh: true }).catch(() => null),
      plugin.request('studio.cacheInfo', {}).catch(() => null)
    ])
    if (doctor) set(envReport, doctor)
    if (cache) set(cacheStats, cache)
  } finally {
    set(envChecking, false)
  }
}

async function refreshDiscovery(): Promise<void> {
  set(loading, true)
  try {
    const res = await plugin.request('studio.discover', { refresh: true })
    set(repos, res.repos ?? [])
    set(worktrees, res.worktrees)
    set(jobs, res.jobs)
    set(boundFolders, res.boundFolders ?? [])
    set(nonGitFolders, res.nonGitFolders ?? [])
    set(availableBots, res.bots ?? [])
    set(runnerInfo, {
      language: res.settings.language ?? 'auto',
      botNameOrId: res.settings.botNameOrId ?? '',
      botServerOn: res.settings.botServerOn,
      runnerMode: res.settings.runnerMode ?? 'auto',
      resolvedAiEngine: res.settings.resolvedAiEngine ?? (res.settings.runnerMode === 'none' ? 'none' : 'orca-bot'),
      maxConcurrency: res.settings.maxConcurrency ?? 3,
      botWaitTimeoutMinutes: res.settings.botWaitTimeoutMinutes ?? 60
    })
    const cur = read(selectedKey)
    const targets = buildTargetItems(res.repos ?? [], res.worktrees, cur)
    if (targets.length > 0 && (!cur || !targets.some((item) => item.key === cur))) {
      set(selectedKey, targets[0].key)
    }
    set(notice, null)
  } catch (err) {
    set(notice, `${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(loading, false)
  }
}

async function bindLocalFolder(useDialog: boolean): Promise<void> {
  const pathVal = read(bindInput).trim()
  if (!useDialog && !pathVal) return
  set(busyAction, 'bind')
  set(notice, null)
  try {
    const res = await plugin.request('studio.bindFolder', {
      ...(useDialog ? { pickDialog: true } : { path: pathVal, kind: read(bindKind) })
    })
    if (res.cancelled) return
    if (!res.ok) {
      set(notice, res.error || 'Failed to bind folder')
      return
    }
    set(bindInput, '')
    set(showBindBox, false)
    await refreshDiscovery()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function unbindLocalFolder(folderPath: string): Promise<void> {
  set(busyAction, 'unbind')
  try {
    await plugin.request('studio.unbindFolder', { path: folderPath })
    await refreshDiscovery()
  } finally {
    set(busyAction, null)
  }
}

async function initGitFolder(folder: NonGitFolderHint): Promise<void> {
  const loc = currentLocale()
  set(busyAction, 'gitinit')
  set(notice, null)
  try {
    const res = await plugin.request('studio.initGitRepo', { dirPath: folder.path, initialBranch: 'main' })
    if (!res.ok) {
      set(notice, res.error || 'Git init failed')
      return
    }
    set(notice, t(loc, 'panel.nonGitInited', { name: folder.name }))
    await refreshDiscovery()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function updatePreference(patch: {
  language?: LanguageSetting
  runnerMode?: RunnerMode
  botNameOrId?: string
  botWaitTimeoutMinutes?: number
}): Promise<void> {
  try {
    const res = await plugin.request('studio.setPreferences', patch)
    if (res.ok) {
      set(runnerInfo, {
        ...read(runnerInfo),
        language: res.settings.language,
        runnerMode: res.settings.runnerMode,
        botNameOrId: res.settings.botNameOrId,
        resolvedAiEngine: res.settings.resolvedAiEngine,
        maxConcurrency: res.settings.maxConcurrency,
        botWaitTimeoutMinutes: res.settings.botWaitTimeoutMinutes
      })
      void refreshDiagnostics()
    }
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  }
}

async function handleCacheAction(openFolder: boolean): Promise<void> {
  const loc = currentLocale()
  set(busyAction, 'cache')
  try {
    const res = await plugin.request('studio.clearCache', { openFolder })
    if (res.stats) set(cacheStats, res.stats)
    if (!openFolder && res.ok) {
      set(notice, t(loc, 'panel.cacheCleared', { size: formatBytes(res.freedBytes ?? 0) }))
      await refreshDiscovery()
    } else if (!res.ok && res.error) {
      set(notice, res.error)
    }
  } finally {
    set(busyAction, null)
  }
}

async function openWideReview(item: TargetItem, regenerate = false): Promise<void> {
  const loc = currentLocale()
  set(busyAction, 'open')
  set(notice, null)
  try {
    const targetPath = item.worktreePath ?? item.repoRoot
    const res = await plugin.request('studio.openReview', {
      worktreePath: targetPath,
      regenerate,
      ...(item.isReadOnly ? { targetBranch: item.branch } : {})
    })
    const imgCount = res.document.imageChanges?.length ?? 0
    set(
      notice,
      loc === 'zh-CN'
        ? res.opened
          ? `已打开 ${res.document.paperSlug} (${res.document.branch})，共 ${res.document.hunks.length} 处文字改动${imgCount > 0 ? `，${imgCount} 张图片` : ''}`
          : `审阅会话已生成：${res.reviewFilePath}`
        : res.opened
          ? `Opened ${res.document.paperSlug} (${res.document.branch}): ${res.document.hunks.length} text block(s)${imgCount > 0 ? `, ${imgCount} figure(s)` : ''}`
          : `Session ready: ${res.reviewFilePath}`
    )
    await refreshDiscovery()
    void refreshDiagnostics()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function createWorktreeAndOpen(item: TargetItem): Promise<void> {
  const loc = currentLocale()
  set(busyAction, 'worktree')
  set(notice, null)
  try {
    const res = await plugin.request('studio.createWorktree', {
      repoRoot: item.repoRoot,
      branchName: item.branch
    })
    if (!res.ok || !res.worktreePath) {
      set(notice, res.error || 'Failed to create worktree')
      return
    }
    await plugin.request('studio.openReview', { worktreePath: res.worktreePath })
    set(
      notice,
      loc === 'zh-CN'
        ? `已为 ${item.branch} 创建可编辑 Worktree 并打开审阅台`
        : `Created editable worktree for ${item.branch} and opened studio`
    )
    await refreshDiscovery()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function applyAllReady(wtPath: string): Promise<void> {
  const loc = currentLocale()
  set(busyAction, 'apply')
  set(notice, null)
  try {
    const res = await plugin.request('studio.applyProposals', {
      worktreePath: wtPath,
      recompile: false
    })
    set(
      notice,
      loc === 'zh-CN'
        ? res.ok
          ? `已写入 ${res.appliedCount} 处新版本（需要更新 PDF 时请手动点编译）` +
            (res.skipped.length > 0 ? `，${res.skipped.length} 处跳过` : '')
          : `未写入：${res.error || '源码与预期不一致'}`
        : res.ok
          ? `Applied ${res.appliedCount} proposal(s)${res.skipped.length > 0 ? ` (${res.skipped.length} skipped)` : ''}`
          : `Apply failed: ${res.error || 'Source mismatch'}`
    )
    await refreshDiscovery()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function recompilePdf(wtPath: string): Promise<void> {
  set(busyAction, 'compile')
  set(notice, null)
  try {
    const res = await plugin.request('studio.recompilePdf', { worktreePath: wtPath })
    set(notice, res.ok ? res.summary : res.error || res.summary)
    await refreshDiscovery()
    void refreshDiagnostics()
  } catch (err) {
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function openExternalPdf(pdfPath: string): Promise<void> {
  await plugin.request('studio.openPdfExternal', { pdfPath })
}

async function cancelJob(jobId: string): Promise<void> {
  await plugin.request('studio.cancelJob', { jobId })
  await refreshDiscovery()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('studio.jobsUpdated', () => {
      void refreshDiscovery()
    }),
    plugin.on('studio.sessionUpdated', () => {
      void refreshDiscovery()
    }),
    plugin.on('studio.pdfUpdated', (ev) => {
      set(notice, ev.summary)
      void refreshDiscovery()
      void refreshDiagnostics()
    })
  )
  void refreshDiscovery()
  void refreshDiagnostics()
}

function jobTone(status: RefinementJob['status']): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (status === 'ready' || status === 'applied') return 'success'
  if (status === 'running') return 'accent'
  if (status === 'queued') return 'warning'
  if (status === 'failed') return 'danger'
  return 'neutral'
}

function jobLabel(locale: Locale, status: RefinementJob['status']): string {
  switch (status) {
    case 'queued':
      return t(locale, 'panel.jobQueued')
    case 'running':
      return t(locale, 'panel.jobRunning')
    case 'ready':
      return t(locale, 'panel.jobReady')
    case 'applied':
      return t(locale, 'panel.jobApplied')
    case 'failed':
      return t(locale, 'panel.jobFailed')
    case 'cancelled':
      return t(locale, 'panel.jobCancelled')
  }
}

function resolvedEngineLabel(locale: Locale, engine: ConcreteRunnerMode | 'none'): string {
  switch (engine) {
    case 'orca-bot':
      return t(locale, 'panel.aiEngineOrca')
    case 'claude':
      return t(locale, 'panel.aiEngineClaude')
    case 'codex':
      return t(locale, 'panel.aiEngineCodex')
    case 'none':
      return t(locale, 'panel.aiEngineNone')
  }
}

function describeBranchItem(locale: Locale, item: TargetItem): string {
  const parts: string[] = [item.branch]
  if (item.isReadOnly) parts.push(t(locale, 'panel.readOnlyTag'))
  else if (item.isMainWorktree) parts.push(t(locale, 'panel.mainWorktreeTag'))
  if (item.totalHunks > 0) {
    parts.push(
      t(locale, 'panel.handledProgress', {
        done: item.acceptedHunks + item.revertedHunks,
        total: item.totalHunks
      })
    )
  }
  if (item.imageCount > 0) {
    parts.push(t(locale, 'panel.imagesCount', { count: item.imageCount }))
  }
  return parts.join(' · ')
}

function renderBindControls(locale: Locale, busy: string | null) {
  const inputVal = read(bindInput)
  const kindVal = read(bindKind)
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap>
        <Button
          variant="solid"
          tone="accent"
          size="sm"
          icon="folder"
          disabled={busy !== null}
          onPress={() => bindLocalFolder(true)}
        >
          {t(locale, 'panel.bindFolderPick')}
        </Button>
      </Row>
      <Input
        label={t(locale, 'panel.bindFolder')}
        labelHidden
        value={inputVal}
        placeholder={t(locale, 'panel.bindFolderPlaceholder')}
        disabled={busy !== null}
        onChange={(v) => set(bindInput, v)}
        onSubmit={() => bindLocalFolder(false)}
      />
      <Row gap="xs" align="center" justify="between">
        <Select
          label="Folder kind"
          labelHidden
          value={kindVal}
          options={[
            { value: 'paper', label: t(locale, 'panel.bindKindPaper') },
            { value: 'scan-root', label: t(locale, 'panel.bindKindScan') }
          ]}
          onChange={(v) => set(bindKind, v === 'scan-root' ? 'scan-root' : 'paper')}
        />
        <Button
          variant="outline"
          size="sm"
          icon="add"
          disabled={busy !== null || !inputVal.trim()}
          onPress={() => bindLocalFolder(false)}
        >
          {t(locale, 'panel.bindAdd')}
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const cfg = read(runnerInfo)
  const locale = resolveLocale(cfg.language, env.locale)
  const repoList = read(repos)
  const wtList = read(worktrees)
  const selKey = read(selectedKey)
  const targets = buildTargetItems(repoList, wtList, selKey)
  const allJobs = read(jobs)
  const boundList = read(boundFolders)
  const nonGitList = read(nonGitFolders)
  const bots = read(availableBots)
  const isLoading = read(loading)
  const busy = read(busyAction)
  const msg = read(notice)
  const doctor = read(envReport)
  const checkingEnv = read(envChecking)
  const cache = read(cacheStats)
  const bindOpen = read(showBindBox)
  const selected = targets.find((item) => item.key === selKey) ?? targets[0] ?? null
  const activeJobs = selected?.worktreePath
    ? allJobs.filter((j) => j.worktreePath === selected.worktreePath).slice(0, 8)
    : allJobs.slice(0, 6)

  const missingCoreCount = doctor ? doctor.items.filter((i) => !i.ok).length : 0

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t(locale, 'app.title')}</Heading>
        <Row gap="xs">
          <IconButton
            icon="folder"
            label={t(locale, 'panel.bindFolder')}
            tooltip={t(locale, 'panel.bindFolder')}
            variant="ghost"
            size="sm"
            disabled={busy !== null}
            onPress={() => set(showBindBox, !bindOpen)}
          />
          <IconButton
            icon="refresh"
            label={t(locale, 'app.refresh')}
            tooltip={t(locale, 'app.refreshTooltip')}
            variant="ghost"
            size="sm"
            disabled={isLoading || busy !== null}
            onPress={() => {
              void refreshDiscovery()
              void refreshDiagnostics()
            }}
          />
        </Row>
      </Row>

      {msg ? (
        <Callout tone="neutral" icon="info">
          <Text size="xs">{msg}</Text>
        </Callout>
      ) : null}

      {bindOpen && targets.length > 0 ? (
        <Card title={t(locale, 'panel.bindFolder')}>
          {renderBindControls(locale, busy)}
        </Card>
      ) : null}

      {nonGitList.length > 0 ? (
        <Stack gap="xs">
          {nonGitList.map((ng) => (
            <Callout key={ng.path} tone="warning" title={t(locale, 'panel.nonGitTitle')} icon="branch">
              <Stack gap="xs">
                <Text size="xs">
                  {t(locale, 'panel.nonGitDesc', {
                    name: ng.name,
                    count: ng.texCount,
                    mainTex: ng.mainTex
                  })}
                </Text>
                <Row gap="xs">
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    icon="branch"
                    disabled={busy !== null}
                    onPress={() => initGitFolder(ng)}
                  >
                    {t(locale, 'panel.nonGitInitBtn')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() => unbindLocalFolder(ng.path)}
                  >
                    {t(locale, 'app.remove')}
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ))}
        </Stack>
      ) : null}

      {isLoading && targets.length === 0 ? (
        <Row gap="xs" align="center">
          <Spinner label={t(locale, 'app.loading')} />
          <Text size="sm" muted>
            {t(locale, 'app.scanning')}
          </Text>
        </Row>
      ) : targets.length === 0 ? (
        <Card title={t(locale, 'panel.welcomeTitle')} description={t(locale, 'panel.welcomeDesc')}>
          <Stack gap="md">
            <Stack gap="xs">
              <Text size="sm" weight="semibold">
                {t(locale, 'panel.step1Title')}
              </Text>
              <Text size="xs" muted>
                {t(locale, 'panel.step1Desc')}
              </Text>
              {renderBindControls(locale, busy)}
            </Stack>

            <Separator />

            <Stack gap="xs">
              <Text size="sm" weight="semibold">
                {t(locale, 'panel.step2Title')}
              </Text>
              <Text size="xs" muted>
                {t(locale, 'panel.step2Desc')}
              </Text>
              <Badge tone={cfg.resolvedAiEngine === 'none' ? 'neutral' : 'success'}>
                {resolvedEngineLabel(locale, cfg.resolvedAiEngine)}
              </Badge>
            </Stack>

            <Separator />

            <Stack gap="xs">
              <Text size="sm" weight="semibold">
                {t(locale, 'panel.step3Title')}
              </Text>
              <Text size="xs" muted>
                {t(locale, 'panel.step3Desc')}
              </Text>
            </Stack>
          </Stack>
        </Card>
      ) : (
        <Stack gap="sm">
          <List label={t(locale, 'panel.listLabel')}>
            {targets.map((item) => (
              <ListItem
                key={item.key}
                title={item.paperSlug}
                description={describeBranchItem(locale, item)}
                icon="file-text"
                current={selected?.key === item.key}
                onPress={() => set(selectedKey, item.key)}
              >
                <Row gap="xs">
                  {item.remotePlatform ? (
                    <Badge tone="success">{`☁️ ${item.remotePlatform}`}</Badge>
                  ) : null}
                  {item.remoteEnv ? (
                    <Badge tone="neutral">{t(locale, 'panel.remoteTag', { env: item.remoteEnv })}</Badge>
                  ) : null}
                  {item.isReadOnly ? <Badge tone="neutral">{t(locale, 'panel.readOnlyTag')}</Badge> : null}
                  {item.needsDecisionCount > 0 ? (
                    <Badge tone="warning">
                      {t(locale, 'panel.pendingDecision', { count: item.needsDecisionCount })}
                    </Badge>
                  ) : null}
                  {item.readyProposals > 0 ? (
                    <Badge tone="success">
                      {t(locale, 'panel.readyTag', { count: item.readyProposals })}
                    </Badge>
                  ) : null}
                  {item.runningJobs > 0 ? (
                    <Badge tone="accent">
                      {t(locale, 'panel.runningTag', { count: item.runningJobs })}
                    </Badge>
                  ) : null}
                </Row>
              </ListItem>
            ))}
          </List>

          {selected ? (
            <Card
              title={selected.paperSlug}
              description={
                selected.isReadOnly
                  ? `${selected.branch} (${t(locale, 'panel.readOnlyTag')})`
                  : selected.branch
              }
            >
              <Stack gap="sm">
                {selected.totalHunks > 0 ? (
                  <Stack gap="xs">
                    <Row justify="between">
                      <Text size="xs" muted>
                        {t(locale, 'panel.progressLabel')}
                      </Text>
                      <Text size="xs" weight="medium">
                        {selected.acceptedHunks + selected.revertedHunks} / {selected.totalHunks}
                      </Text>
                    </Row>
                    <Progress
                      label={t(locale, 'panel.progressLabel')}
                      labelHidden
                      value={Math.round(
                        ((selected.acceptedHunks + selected.revertedHunks) /
                          Math.max(1, selected.totalHunks)) *
                          100
                      )}
                    />
                  </Stack>
                ) : null}

                <Button
                  variant="solid"
                  tone="accent"
                  icon="file-text"
                  disabled={busy !== null}
                  onPress={() => openWideReview(selected, false)}
                >
                  {busy === 'open'
                    ? t(locale, 'app.loading')
                    : selected.isReadOnly
                      ? t(locale, 'panel.openReadOnly')
                      : t(locale, 'panel.openStudio')}
                </Button>

                {selected.isReadOnly ? (
                  <Button
                    variant="outline"
                    size="sm"
                    icon="branch"
                    disabled={busy !== null}
                    onPress={() => createWorktreeAndOpen(selected)}
                  >
                    {busy === 'worktree' ? t(locale, 'app.loading') : t(locale, 'panel.createWorktree')}
                  </Button>
                ) : null}

                {selected.worktreePath && selected.readyProposals > 0 ? (
                  <Button
                    variant="solid"
                    tone="success"
                    icon="check"
                    disabled={busy !== null}
                    onPress={() => applyAllReady(selected.worktreePath!)}
                  >
                    {busy === 'apply'
                      ? t(locale, 'app.loading')
                      : t(locale, 'panel.applyReady', { count: selected.readyProposals })}
                  </Button>
                ) : null}

                {selected.worktreePath ? (
                  <Row gap="xs" wrap>
                    <Button
                      variant="outline"
                      size="sm"
                      icon="refresh"
                      disabled={busy !== null}
                      onPress={() => openWideReview(selected, true)}
                    >
                      {t(locale, 'panel.refreshDiff')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      icon="play"
                      disabled={busy !== null}
                      onPress={() => recompilePdf(selected.worktreePath!)}
                    >
                      {busy === 'compile' ? t(locale, 'ed.compiling') : t(locale, 'panel.compilePdf')}
                    </Button>
                    {selected.diffPdfPath ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="open-external"
                        onPress={() => openExternalPdf(selected.diffPdfPath!)}
                      >
                        Diff PDF
                      </Button>
                    ) : null}
                  </Row>
                ) : null}

                {selected.alternateItems && selected.alternateItems.length > 0 ? (
                  <Collapsible
                    title={
                      locale === 'zh-CN'
                        ? `其他本地分支工作区 (${selected.alternateItems.length})`
                        : `Other local worktrees (${selected.alternateItems.length})`
                    }
                  >
                    <Stack gap="xs">
                      {selected.alternateItems.map((alt) => (
                        <Button
                          key={alt.key}
                          variant="ghost"
                          size="sm"
                          icon="branch"
                          disabled={busy !== null}
                          onPress={() => set(selectedKey, alt.key)}
                        >
                          {`${alt.branch}${alt.isMainWorktree ? (locale === 'zh-CN' ? ' (主目录)' : ' (main dir)') : ''}`}
                        </Button>
                      ))}
                    </Stack>
                  </Collapsible>
                ) : null}
              </Stack>
            </Card>
          ) : null}
        </Stack>
      )}

      {activeJobs.length > 0 ? (
        <Stack gap="xs">
          <Separator />
          <Row justify="between" align="center">
            <Heading level={3}>{t(locale, 'panel.jobsSection')}</Heading>
            <Badge tone="neutral">{activeJobs.length}</Badge>
          </Row>
          <List label={t(locale, 'panel.jobsSection')}>
            {activeJobs.map((j) => (
              <ListItem
                key={j.jobId}
                title={`${j.hunkId}: ${j.comment.slice(0, 34)}`}
                description={j.deltaSummary || j.proposal?.rationale?.slice(0, 56) || j.error || j.file}
                icon="bot"
              >
                <Row gap="xs" align="center">
                  <Badge tone={jobTone(j.status)}>{jobLabel(locale, j.status)}</Badge>
                  <Text size="xs" muted>
                    <RelativeTime at={j.finishedAt ?? j.startedAt ?? j.createdAt} />
                  </Text>
                  {j.status === 'running' || j.status === 'queued' ? (
                    <IconButton
                      icon="close"
                      label={t(locale, 'app.cancel')}
                      size="xs"
                      variant="ghost"
                      onPress={() => cancelJob(j.jobId)}
                    />
                  ) : null}
                </Row>
              </ListItem>
            ))}
          </List>
        </Stack>
      ) : null}

      <Separator />

      <Stack gap="xs">
        <Collapsible
          title={t(locale, 'panel.aiEngineTitle')}
          description={resolvedEngineLabel(locale, cfg.resolvedAiEngine)}
          defaultOpen={false}
        >
          <Stack gap="xs">
            <Select
              label={t(locale, 'panel.aiEngineTitle')}
              value={cfg.runnerMode}
              options={[
                {
                  value: 'auto',
                  label: t(locale, 'panel.aiEngineAuto', {
                    resolved: resolvedEngineLabel(locale, cfg.resolvedAiEngine)
                  })
                },
                { value: 'orca-bot', label: t(locale, 'panel.aiEngineOrca') },
                { value: 'claude', label: t(locale, 'panel.aiEngineClaude') },
                { value: 'codex', label: t(locale, 'panel.aiEngineCodex') },
                { value: 'none', label: t(locale, 'panel.aiEngineNone') }
              ]}
              onChange={(v) =>
                updatePreference({
                  runnerMode: v as RunnerMode
                })
              }
            />
            {bots.length > 0 && (cfg.runnerMode === 'auto' || cfg.runnerMode === 'orca-bot') ? (
              <Select
                label={t(locale, 'panel.botPickerLabel')}
                value={cfg.botNameOrId || '__auto__'}
                options={[
                  { value: '__auto__', label: t(locale, 'panel.botAutoSelect') },
                  ...bots.map((b) => ({
                    value: b.id,
                    label: b.serverOn ? `${b.name} (${b.serverOn})` : b.name
                  }))
                ]}
                onChange={(v) => updatePreference({ botNameOrId: v === '__auto__' ? '' : v })}
              />
            ) : null}
            {cfg.runnerMode !== 'none' ? (
              <Select
                label={t(locale, 'panel.botTimeoutLabel')}
                value={String(cfg.botWaitTimeoutMinutes)}
                options={[
                  ...([0, 20, 60, 180].includes(cfg.botWaitTimeoutMinutes)
                    ? []
                    : [
                        {
                          value: String(cfg.botWaitTimeoutMinutes),
                          label: t(locale, 'panel.botTimeoutMinutes', { mins: cfg.botWaitTimeoutMinutes })
                        }
                      ]),
                  { value: '0', label: t(locale, 'panel.botTimeoutUnlimited') },
                  { value: '20', label: t(locale, 'panel.botTimeoutMinutes', { mins: 20 }) },
                  { value: '60', label: t(locale, 'panel.botTimeoutMinutes', { mins: 60 }) },
                  { value: '180', label: t(locale, 'panel.botTimeoutMinutes', { mins: 180 }) }
                ]}
                onChange={(v) => updatePreference({ botWaitTimeoutMinutes: Number(v) })}
              />
            ) : null}
          </Stack>
        </Collapsible>

        {boundList.length > 0 ? (
          <Collapsible
            title={t(locale, 'panel.boundFolders')}
            description={`${boundList.length}`}
            defaultOpen={false}
          >
            <Stack gap="xs">
              {boundList.map((bf) => (
                <Row key={bf.path} justify="between" align="center" gap="xs">
                  <Stack gap="none">
                    <Text size="xs" truncate>
                      {bf.path}
                    </Text>
                    <Text size="xs" muted>
                      {bf.kind === 'scan-root'
                        ? t(locale, 'panel.bindKindScan')
                        : t(locale, 'panel.bindKindPaper')}
                    </Text>
                  </Stack>
                  <IconButton
                    icon="delete"
                    label={t(locale, 'app.remove')}
                    size="xs"
                    variant="ghost"
                    disabled={busy !== null}
                    onPress={() => unbindLocalFolder(bf.path)}
                  />
                </Row>
              ))}
            </Stack>
          </Collapsible>
        ) : null}

        <Collapsible
          title={t(locale, 'panel.envDoctorTitle')}
          description={
            doctor
              ? missingCoreCount === 0
                ? t(locale, 'panel.envHealthy')
                : t(locale, 'panel.envAttention', { count: missingCoreCount })
              : t(locale, 'app.loading')
          }
          defaultOpen={false}
        >
          <Stack gap="xs">
            {doctor ? (
              doctor.items.map((item) => (
                <Row key={item.id} justify="between" align="center" gap="xs">
                  <Stack gap="none">
                    <Text size="xs" weight="medium">
                      {item.label}
                    </Text>
                    <Text size="xs" muted>
                      {item.ok ? item.detail || 'OK' : item.installHint || 'Not installed'}
                    </Text>
                  </Stack>
                  <Badge tone={item.ok ? 'success' : item.optional ? 'neutral' : 'danger'}>
                    {item.ok ? 'OK' : item.optional ? t(locale, 'app.optional') : 'Missing'}
                  </Badge>
                </Row>
              ))
            ) : null}
            <Row justify="between" align="center">
              <Button
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={checkingEnv}
                onPress={refreshDiagnostics}
              >
                {t(locale, 'panel.envRecheck')}
              </Button>
            </Row>
          </Stack>
        </Collapsible>

        <Collapsible
          title={t(locale, 'panel.cacheTitle')}
          description={cache ? formatBytes(cache.totalBytes) : '0 B'}
          defaultOpen={false}
        >
          <Stack gap="xs">
            {cache ? (
              <Text size="xs" muted>
                {t(locale, 'panel.cacheSummary', {
                  size: formatBytes(cache.totalBytes),
                  repos: cache.repoCount
                })}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                variant="outline"
                size="sm"
                icon="folder"
                disabled={busy !== null}
                onPress={() => handleCacheAction(true)}
              >
                {t(locale, 'panel.cacheOpen')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon="delete"
                disabled={busy !== null}
                onPress={() => handleCacheAction(false)}
              >
                {t(locale, 'panel.cacheClear')}
              </Button>
            </Row>
            <Separator />
            <Select
              label={t(locale, 'panel.langLabel')}
              value={cfg.language}
              options={[
                { value: 'auto', label: 'Auto (Orca)' },
                { value: 'en', label: 'English' },
                { value: 'zh-CN', label: '简体中文' }
              ]}
              onChange={(v) => updatePreference({ language: v as LanguageSetting })}
            />
          </Stack>
        </Collapsible>
      </Stack>
    </Stack>
  )
}
