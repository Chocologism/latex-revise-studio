import {
  atom,
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { PaperBranchInfo, PaperRepoSummary, RefinementJob, RunnerMode, WorktreeSummary } from './types'

const repos = atom<PaperRepoSummary[]>([])
const worktrees = atom<WorktreeSummary[]>([])
const jobs = atom<RefinementJob[]>([])
const selectedKey = atom<string | null>('selectedTargetKey', null, { persist: 'plugin' })
const loading = atom(true)
const busyAction = atom<string | null>(null)
const notice = atom<string | null>(null)
const runnerInfo = atom<{
  botNameOrId: string
  botServerOn?: string
  runnerMode: RunnerMode
  maxConcurrency: number
}>({
  botNameOrId: '',
  runnerMode: 'orca-bot',
  maxConcurrency: 3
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
  remoteEnv?: string | null
}

function buildTargetItems(repoList: PaperRepoSummary[], wtList: WorktreeSummary[]): TargetItem[] {
  if (repoList.length > 0) {
    const wtByPath = new Map(wtList.map((w) => [w.worktreePath, w]))
    const items: TargetItem[] = []
    for (const r of repoList) {
      for (const b of r.branches) {
        // Hide clean default branch when the repo has other revision branches, unless it has uncommitted changes
        if (b.isDefault && !b.isDirty && r.branches.length > 1) continue
        const wt = b.worktreePath ? wtByPath.get(b.worktreePath) : undefined
        items.push({
          key: `${r.repoRoot}::${b.name}`,
          paperSlug: r.paperSlug,
          repoRoot: r.repoRoot,
          defaultBranch: r.defaultBranch,
          branch: b.name,
          worktreePath: b.worktreePath,
          isReadOnly: !b.worktreePath,
          isMainWorktree: b.isMainWorktree,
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
          remoteEnv: r.remoteEnv
        })
      }
    }
    if (items.length > 0) return items
  }

  // Backward-compatible fallback when only legacy `worktrees` are returned
  return wtList.map((wt) => ({
    key: wt.worktreePath,
    paperSlug: wt.paperSlug,
    repoRoot: wt.repoRoot ?? wt.worktreePath,
    defaultBranch: wt.defaultBranch ?? 'main',
    branch: wt.branch,
    worktreePath: wt.worktreePath,
    isReadOnly: Boolean(wt.isReadOnly),
    isMainWorktree: Boolean(wt.isMainWorktree),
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

async function refreshDiscovery(): Promise<void> {
  set(loading, true)
  try {
    const res = await plugin.request('studio.discover', { refresh: true })
    set(repos, res.repos ?? [])
    set(worktrees, res.worktrees)
    set(jobs, res.jobs)
    set(runnerInfo, res.settings)
    const targets = buildTargetItems(res.repos ?? [], res.worktrees)
    const cur = read(selectedKey)
    if (targets.length > 0 && (!cur || !targets.some((t) => t.key === cur))) {
      set(selectedKey, targets[0].key)
    }
    set(notice, null)
  } catch (err) {
    set(notice, `读取失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(loading, false)
  }
}

async function openWideReview(item: TargetItem, regenerate = false): Promise<void> {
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
    const imgNote = imgCount > 0 ? `，${imgCount} 张图片变化` : ''
    set(
      notice,
      res.opened
        ? `已打开 ${res.document.paperSlug} (${res.document.branch})，共 ${res.document.hunks.length} 处文字改动${imgNote}`
        : `审阅文件已生成：${res.reviewFilePath}`
    )
    await refreshDiscovery()
  } catch (err) {
    set(notice, `打开失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(busyAction, null)
  }
}

async function createWorktreeAndOpen(item: TargetItem): Promise<void> {
  set(busyAction, 'worktree')
  set(notice, null)
  try {
    const res = await plugin.request('studio.createWorktree', {
      repoRoot: item.repoRoot,
      branchName: item.branch
    })
    if (!res.ok || !res.worktreePath) {
      set(notice, `创建 Worktree 失败：${res.error || '未知错误'}`)
      return
    }
    await plugin.request('studio.openReview', { worktreePath: res.worktreePath })
    set(notice, `已为 ${item.branch} 创建可编辑 Worktree 并打开审阅台`)
    await refreshDiscovery()
  } catch (err) {
    set(notice, `创建 Worktree 失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(busyAction, null)
  }
}

async function applyAllReady(wtPath: string): Promise<void> {
  set(busyAction, 'apply')
  set(notice, null)
  try {
    const res = await plugin.request('studio.applyProposals', {
      worktreePath: wtPath,
      recompile: false
    })
    set(
      notice,
      res.ok
        ? `已写入 ${res.appliedCount} 处新版本（需要更新 PDF 时请手动点编译）` +
            (res.skipped.length > 0 ? `，${res.skipped.length} 处没写入` : '')
        : `没有写入：${res.error || '源码和预期不一致'}`
    )
    await refreshDiscovery()
  } catch (err) {
    set(notice, `没有写入：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(busyAction, null)
  }
}

async function recompilePdf(wtPath: string): Promise<void> {
  set(busyAction, 'compile')
  set(notice, null)
  try {
    const res = await plugin.request('studio.recompilePdf', { worktreePath: wtPath })
    set(notice, res.ok ? `编译完成。${res.summary}` : `编译失败：${res.error || res.summary}`)
    await refreshDiscovery()
  } catch (err) {
    set(notice, `编译失败：${err instanceof Error ? err.message : String(err)}`)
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
      set(notice, ev.ok ? `PDF 已更新。${ev.summary}` : `PDF 编译有警告：${ev.summary}`)
      void refreshDiscovery()
    })
  )
  void refreshDiscovery()
}

function jobTone(status: RefinementJob['status']): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (status === 'ready' || status === 'applied') return 'success'
  if (status === 'running') return 'accent'
  if (status === 'queued') return 'warning'
  if (status === 'failed') return 'danger'
  return 'neutral'
}

function jobLabel(status: RefinementJob['status']): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return 'Bot 修改中'
    case 'ready':
      return '新版本待确认'
    case 'applied':
      return '已写入'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
  }
}

function describeBranchItem(item: TargetItem): string {
  const parts: string[] = [item.branch]
  if (item.isReadOnly) parts.push('普通分支·只读')
  else if (item.isMainWorktree) parts.push('主仓工作区')
  if (item.totalHunks > 0) {
    parts.push(`已处理 ${item.acceptedHunks + item.revertedHunks}/${item.totalHunks}`)
  }
  if (item.imageCount > 0) {
    parts.push(`${item.imageCount} 图`)
  }
  return parts.join(' · ')
}

export default function Panel() {
  const repoList = read(repos)
  const wtList = read(worktrees)
  const targets = buildTargetItems(repoList, wtList)
  const allJobs = read(jobs)
  const isLoading = read(loading)
  const busy = read(busyAction)
  const msg = read(notice)
  const cfg = read(runnerInfo)
  const selKey = read(selectedKey)
  const selected = targets.find((t) => t.key === selKey) ?? targets[0] ?? null
  const activeJobs = selected?.worktreePath
    ? allJobs.filter((j) => j.worktreePath === selected.worktreePath).slice(0, 8)
    : allJobs.slice(0, 6)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>LaTeX 审阅台</Heading>
        <IconButton
          icon="refresh"
          label="重新扫描"
          tooltip="重新扫描全部论文仓库、分支与 Bot 任务"
          variant="ghost"
          size="sm"
          disabled={isLoading || busy !== null}
          onPress={refreshDiscovery}
        />
      </Row>

      {msg ? (
        <Text size="xs" muted>
          {msg}
        </Text>
      ) : null}

      {isLoading && targets.length === 0 ? (
        <Row gap="xs" align="center">
          <Spinner label="正在扫描" />
          <Text size="sm" muted>
            正在扫描论文仓库与分支
          </Text>
        </Row>
      ) : targets.length === 0 ? (
        <EmptyState
          title="还没有发现论文仓库"
          description="打开任意 LaTeX Git 仓库或在插件设置中配置论文镜像目录，其全部分支与工作树会出现在这里。"
          icon="file-text"
        >
          <Button variant="outline" size="sm" onPress={refreshDiscovery}>
            重新扫描
          </Button>
        </EmptyState>
      ) : (
        <Stack gap="sm">
          <List label="论文与分支">
            {targets.map((item) => (
              <ListItem
                key={item.key}
                title={`${item.paperSlug} · ${item.iterationTag}`}
                description={describeBranchItem(item)}
                icon="branch"
                current={selected?.key === item.key}
                onPress={() => set(selectedKey, item.key)}
              >
                <Row gap="xs">
                  {item.isReadOnly ? <Badge tone="neutral">只读</Badge> : null}
                  {item.isDirty ? <Badge tone="warning">未提交 {item.dirtyCount}</Badge> : null}
                  {item.needsDecisionCount > 0 ? (
                    <Badge tone="warning">待拍板 {item.needsDecisionCount}</Badge>
                  ) : null}
                  {item.readyProposals > 0 ? (
                    <Badge tone="success">新版本 {item.readyProposals}</Badge>
                  ) : null}
                  {item.runningJobs > 0 ? (
                    <Badge tone="accent">修改中 {item.runningJobs}</Badge>
                  ) : null}
                </Row>
              </ListItem>
            ))}
          </List>

          {selected ? (
            <Card
              title={`${selected.paperSlug} · ${selected.branch}`}
              description={
                selected.isReadOnly
                  ? `对比 ${selected.defaultBranch}（普通分支只读对比，可一键建 Worktree）`
                  : `默认对比 ${selected.defaultBranch} 分叉点 → 当前工作树`
              }
            >
              <Stack gap="sm">
                {selected.totalHunks > 0 ? (
                  <Stack gap="xs">
                    <Row justify="between">
                      <Text size="xs" muted>
                        已处理
                      </Text>
                      <Text size="xs" weight="medium">
                        {selected.acceptedHunks + selected.revertedHunks} / {selected.totalHunks}
                      </Text>
                    </Row>
                    <Progress
                      label="审阅进度"
                      labelHidden
                      value={Math.round(
                        ((selected.acceptedHunks + selected.revertedHunks) /
                          Math.max(1, selected.totalHunks)) *
                          100
                      )}
                    />
                  </Stack>
                ) : (
                  <Text size="xs" muted>
                    打开后会全量读取文本、未跟踪新文件与图片变化，并支持在顶栏切换任意分支和基线。
                  </Text>
                )}

                <Button
                  variant="solid"
                  tone="accent"
                  icon="file-text"
                  disabled={busy !== null}
                  onPress={() => openWideReview(selected, false)}
                >
                  {busy === 'open'
                    ? '正在打开'
                    : selected.isReadOnly
                      ? '打开审阅台（只读对比）'
                      : '打开审阅台'}
                </Button>

                {selected.isReadOnly ? (
                  <Button
                    variant="outline"
                    size="sm"
                    icon="branch"
                    disabled={busy !== null}
                    onPress={() => createWorktreeAndOpen(selected)}
                  >
                    {busy === 'worktree' ? '正在创建 Worktree' : '创建 Worktree 以编辑和派发 Bot'}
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
                      ? '正在写入'
                      : `写入 ${selected.readyProposals} 处新版本`}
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
                      重新读取
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      icon="play"
                      disabled={busy !== null}
                      onPress={() => recompilePdf(selected.worktreePath!)}
                    >
                      {busy === 'compile' ? '编译中' : '编译 PDF'}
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
              </Stack>
            </Card>
          ) : null}
        </Stack>
      )}

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>Bot 修改队列</Heading>
          <Badge tone="neutral">{activeJobs.length}</Badge>
        </Row>

        {activeJobs.length === 0 ? (
          <Text size="xs" muted>
            {`在审阅台里提意见或发全局指令后，进度会显示在这里。由 ${
              cfg.runnerMode === 'orca-bot'
                ? `${cfg.botNameOrId || '默认 Orca Bot'}${cfg.botServerOn ? `（远程 ${cfg.botServerOn}）` : ''}`
                : cfg.runnerMode
            } 修改，最多同时 ${cfg.maxConcurrency} 处。`}
          </Text>
        ) : (
          <List label="后台并行任务">
            {activeJobs.map((j) => (
              <ListItem
                key={j.jobId}
                title={`${j.hunkId}：${j.comment.slice(0, 32)}`}
                description={j.deltaSummary || j.proposal?.rationale?.slice(0, 56) || j.error || j.file}
                icon="bot"
              >
                <Row gap="xs" align="center">
                  <Badge tone={jobTone(j.status)}>{jobLabel(j.status)}</Badge>
                  <Text size="xs" muted>
                    <RelativeTime at={j.finishedAt ?? j.startedAt ?? j.createdAt} />
                  </Text>
                  {j.status === 'running' || j.status === 'queued' ? (
                    <IconButton
                      icon="close"
                      label={`取消 ${j.hunkId}`}
                      size="xs"
                      variant="ghost"
                      onPress={() => cancelJob(j.jobId)}
                    />
                  ) : null}
                </Row>
              </ListItem>
            ))}
          </List>
        )}
      </Stack>
    </Stack>
  )
}
