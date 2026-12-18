import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type {
  AvailableBot,
  JobKind,
  ProposalCandidate,
  RefinementJob,
  ReviewDocument,
  ReviewHunk,
  ReviewImageChange,
  RunnerMode
} from '../types'

const execFileAsync = promisify(execFile)
const BOT_WAIT_TIMEOUT_MS = 20 * 60_000

export type RunnerConfig = {
  botNameOrId: string
  runnerMode: RunnerMode
  maxConcurrency: number
}

export type JobUpdateCallback = (job: RefinementJob) => void

function resolveCliBin(name: string, fallbacks: string[]): string {
  for (const p of fallbacks) {
    if (fs.existsSync(p)) return p
  }
  return name
}

export type ResolvedOrcaBot = {
  id: string
  name: string
  serverOn?: string
  serverName?: string
}

export type BotChatEntry = {
  id: string
  title?: string
  lastActivityAt?: number
  lastAsked?: string | null
  home?: boolean
  closed?: boolean
}

export function selectExistingHunkChat(
  chats: BotChatEntry[],
  opts: {
    hunkId: string
    file: string
    paperSlug: string
    subject: string
    preferredChatId?: string
  }
): string | null {
  const open = chats.filter((c) => Boolean(c.id) && !c.home && !c.closed)
  if (opts.preferredChatId && open.some((c) => c.id === opts.preferredChatId)) {
    return opts.preferredChatId
  }

  const shortFile = path.basename(opts.file)
  const candidates = new Set([
    opts.subject,
    `精修 ${opts.hunkId} (${shortFile})`,
    `精修 ${opts.hunkId} · ${opts.paperSlug} (${shortFile})`
  ])

  const matches = open.filter((c) => {
    const title = String(c.title || '')
    const titleMatches = [...candidates].some((needle) => needle && title.includes(needle))
    if (!titleMatches) return false
    const asked = String(c.lastAsked || '')
    const slugMatch = /（([^·（）\n]+?)\s*·\s*R\d+/.exec(asked)
    if (slugMatch && opts.paperSlug && slugMatch[1].trim() !== opts.paperSlug) {
      return false
    }
    return true
  })

  matches.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return matches[0]?.id ?? null
}

export function extractChatIdFromSendResult(stdout: string): string | null {
  const obj = extractJsonObject(stdout)
  if (!obj) return null
  const result =
    obj.result && typeof obj.result === 'object' ? (obj.result as Record<string, unknown>) : obj
  const nestedChat =
    result.chat && typeof result.chat === 'object' ? (result.chat as Record<string, unknown>) : null
  const nestedDelivery =
    result.delivery && typeof result.delivery === 'object'
      ? (result.delivery as Record<string, unknown>)
      : null
  const nestedMessage =
    result.message && typeof result.message === 'object'
      ? (result.message as Record<string, unknown>)
      : null

  for (const val of [
    result.chatId,
    result.chat_id,
    nestedChat?.id,
    nestedDelivery?.chatId,
    nestedDelivery?.chat_id,
    nestedMessage?.chatId,
    nestedMessage?.chat_id
  ]) {
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

export function resolveOrcaBin(): string {
  return resolveCliBin('orca', [
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca',
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  ])
}

export function selectOrcaBotFromList(
  bots: { id: string; name: string; server?: { on?: string; name?: string } | null }[],
  botNameOrId: string
): ResolvedOrcaBot | null {
  const needle = botNameOrId.trim()
  const match =
    bots.find((b) => b.id === needle || b.name === needle) ??
    bots.find((b) => b.name.includes(needle)) ??
    bots[0]
  if (!match) return null
  const serverOn = match.server?.on?.trim() || undefined
  const serverName = match.server?.name?.trim() || undefined
  return {
    id: match.id,
    name: match.name,
    serverOn,
    serverName
  }
}

export async function listAvailableOrcaBots(
  orcaBin: string,
  timeoutMs = 15_000
): Promise<AvailableBot[]> {
  const { stdout } = await execFileAsync(orcaBin, ['bot', 'list', '--json'], {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024
  })
  const parsed = JSON.parse(stdout) as {
    ok?: boolean
    result?: {
      bots?: {
        id: string
        name: string
        agent?: string
        specialty?: string
        paused?: boolean
        server?: { on?: string; name?: string } | null
      }[]
    }
  }
  const out: AvailableBot[] = []
  for (const b of parsed.result?.bots ?? []) {
    if (!b?.id || !b?.name) continue
    out.push({
      id: b.id,
      name: b.name,
      ...(b.agent ? { agent: b.agent } : {}),
      ...(b.specialty ? { specialty: b.specialty } : {}),
      ...(typeof b.paused === 'boolean' ? { paused: b.paused } : {}),
      ...(b.server?.on?.trim() ? { serverOn: b.server.on.trim() } : {}),
      ...(b.server?.name?.trim() ? { serverName: b.server.name.trim() } : {})
    })
  }
  return out
}

export function extractMentionedBots(
  comment: string,
  bots: AvailableBot[],
  excludeBotId?: string
): AvailableBot[] {
  if (!comment || !comment.includes('@') || bots.length === 0) return []
  const candidates = bots
    .filter((b) => b.id !== excludeBotId && b.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length)

  const found: { bot: AvailableBot; index: number }[] = []
  const lower = comment.toLowerCase()
  const occupied: [number, number][] = []

  for (const bot of candidates) {
    const needle = `@${bot.name}`.toLowerCase()
    let from = 0
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from)
      if (idx === -1) break
      const end = idx + needle.length
      // Ensure `@` isn't in the middle of an email address or LaTeX identifier
      const prevChar = idx > 0 ? comment[idx - 1] : ''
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

function formatCollaboratorBotsSection(mentionedBots: AvailableBot[]): string[] {
  if (mentionedBots.length === 0) return []
  const lines: string[] = [
    '',
    '## 作者指定的协作 Bot（请先联系确认后再定稿）',
    '作者在上方意见中明确 `@` 了以下 Bot。请先通过 `orca orchestration send` 联系它们核实信息、图表/代码口径或征求专业意见，**等待对方回复后再产出最终候选段落 JSON**；若对方回合报错或无法响应，请在返回 JSON 的 `warnings` 中如实说明，并在不编造事实的前提下给出保守修订或提醒作者：'
  ]
  for (const bot of mentionedBots) {
    const loc = bot.serverOn
      ? `位于配对服务器 \`--on ${bot.serverOn}\`${bot.serverName && bot.serverName !== bot.serverOn ? `（${bot.serverName}）` : ''}`
      : '位于本机 Orca'
    const agentPart = bot.agent ? `，引擎 \`${bot.agent}\`` : ''
    const pausedPart = bot.paused ? '，当前状态：已暂停' : ''
    const sendCmd = bot.serverOn
      ? `orca orchestration send --on ${bot.serverOn} --to bot:${bot.id} --type question --subject "<简短主题>" --body-file <消息文件> --json`
      : `orca orchestration send --to bot:${bot.id} --type question --subject "<简短主题>" --body-file <消息文件> --json`
    lines.push(`- **@${bot.name}**（\`bot:${bot.id}\`，${loc}${agentPart}${pausedPart}）`)
    if (bot.specialty) {
      const brief = bot.specialty.replace(/\s+/g, ' ').trim()
      lines.push(`  - 专长：${brief.length > 140 ? `${brief.slice(0, 140)}…` : brief}`)
    }
    lines.push(
      `  - 联系命令：\`${sendCmd}\`（不加 \`--chat\` 默认投递到对方主聊天，便于承接作者近期与它的对话；如需独立新话题可加 \`--chat new\`）`
    )
  }
  return lines
}

export async function resolveOrcaBotTarget(
  orcaBin: string,
  botNameOrId: string,
  timeoutMs = 15_000
): Promise<ResolvedOrcaBot> {
  const bots = await listAvailableOrcaBots(orcaBin, timeoutMs)
  const match = selectOrcaBotFromList(
    bots.map((b) => ({
      id: b.id,
      name: b.name,
      server: b.serverOn ? { on: b.serverOn, name: b.serverName } : null
    })),
    botNameOrId
  )
  if (!match) {
    throw new Error(
      `未在 Orca 找到 Bot「${botNameOrId.trim()}」，请检查插件设置、远程服务器连接，或切换为 claude/codex 引擎`
    )
  }
  return match
}

export function buildRefinementPrompt(
  doc: ReviewDocument,
  hunk: ReviewHunk,
  comment: string,
  proposalPath: string,
  structuralMode: boolean,
  remoteMode = false,
  isFollowUp = false,
  mentionedBots: AvailableBot[] = []
): string {
  const feedbackSummary =
    hunk.feedbackItems.length > 0
      ? hunk.feedbackItems
          .map(
            (f) =>
              `- [${f.id}] (${f.author}, ${f.source}): ${f.rationale}` +
              (f.decisionDetail ? `\n  分歧详情：${f.decisionDetail}` : '')
          )
          .join('\n')
      : '- （未匹配到特定台账条目，属于本轮工作树直接修改块）'

  const styleGuidePath = path.join(doc.revisionsDir, 'style-guide.md')
  const hasStyleGuide = fs.existsSync(styleGuidePath)
  const inlineStyleGuide =
    remoteMode && hasStyleGuide
      ? fs.readFileSync(styleGuidePath, 'utf8').trim().slice(0, 3500)
      : ''
  const collaboratorSection = formatCollaboratorBotsSection(mentionedBots)

  if (structuralMode) {
    return [
      isFollowUp
        ? `# 继续跨节结构精修（${doc.paperSlug} · ${doc.iterationTag} · ${hunk.hunkId}）`
        : `# 跨节结构大改精修请求（${doc.paperSlug} · ${doc.iterationTag} · ${hunk.hunkId}）`,
      '',
      `- 工作树目录（隔离分支 \`${doc.branch}\`）：\`${doc.worktreePath}\``,
      `- 伴随目录：\`${doc.revisionsDir}\``,
      `- 触发锚点文件：\`${hunk.file}\`（约第 ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1} 行）`,
      hasStyleGuide ? `- 领域风格指南：\`${styleGuidePath}\`` : '',
      '',
      isFollowUp ? '## 作者本轮追加精修指令（承接本对话上下文）' : '## 作者二次精修指令（跨节大改模式）',
      comment,
      ...collaboratorSection,
      '',
      ...(isFollowUp ? [] : ['## 该改动块背景（对应原意见）', feedbackSummary, '']),
      '## 执行要求',
      '1. 仅在隔离工作树中完成本次跨节调整，遵守 `revise-anchor` 与正版 `humanizer`（严格学术事实模式，不编造新数据或新 `\\cite{}`，不碰未提及已定稿段落）。',
      '2. 完成后请在下面路径写入一份回执 JSON（以便 Orca 审阅台立即亮灯通知作者刷新）：',
      `   \`${proposalPath}\``,
      '   格式：',
      '   ```json',
      `   {"hunkId": "${hunk.hunkId}", "proposedText": "", "rationale": "简述跨节修改了哪些位置与理由", "warnings": [], "structuralApplied": true}`,
      '   ```'
    ]
      .filter(Boolean)
      .join('\n')
  }

  const outputInstruction = remoteMode
    ? '3. 本请求来自配对的远程客户端，你**无需且不要读写本地磁盘文件**，请**直接在本条回复中只输出一个合法 JSON 对象**（可用 ```json 围栏包裹）：'
    : `3. 将合法 UTF-8 JSON 直接写入文件：\`${proposalPath}\`（先写临时文件再原子重命名或一次性写入），也可以同时在回复中附带该 JSON：`

  if (isFollowUp) {
    const unappliedProposal =
      hunk.latestProposal &&
      !hunk.latestProposal.appliedAt &&
      !hunk.latestProposal.discarded &&
      hunk.latestProposal.proposedText
        ? hunk.latestProposal.proposedText
        : null

    return [
      `# 继续精修同一改动块（${doc.paperSlug} · ${doc.iterationTag} · ${hunk.hunkId}）`,
      '',
      '> **严格只读提案模式（同对话多轮打磨）**：请承接本对话已有上下文继续打磨这一段，**绝对不要直接修改磁盘上的 `.tex` 文件**，只需返回更新后的完整候选段落 JSON。',
      '',
      `- 目标文件：\`${hunk.file}\`（约第 ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1} 行）`,
      '',
      '## 作者本轮追加精修要求',
      comment,
      ...collaboratorSection,
      '',
      '## 当前工作树 `.tex` 中的该块最新内容',
      '```tex',
      hunk.newText,
      '```',
      ...(unappliedProposal
        ? [
            '',
            '## 你上一轮提交、尚未写入 `.tex` 的候选版本',
            '（若作者是针对你上一轮候选版本继续提微调意见，请直接在该候选版本基础上打磨；若作者已手改或采纳进 `.tex`，请以「当前工作树 `.tex` 中的该块最新内容」为基准。）',
            '```tex',
            unappliedProposal,
            '```'
          ]
        : []),
      '',
      '## 输出规范（必须严格遵守）',
      '1. 遵守 `humanizer` 严格学术事实模式：行文自然克制无 AI 腔；严禁编造新数字、实验结果或不存在的 `\\cite{}`；保持全部 LaTeX 命令、公式、标签完好。',
      '2. `proposedText` 必须是可直接完整替换上面「当前工作树 `.tex` 中的该块最新内容」的纯 LaTeX 文本（不要包 ```tex 围栏，不要把前后文上下文重复塞进去）。',
      outputInstruction,
      '```json',
      `{`,
      `  "hunkId": "${hunk.hunkId}",`,
      `  "proposedText": "<完整替换后的纯 LaTeX 段落>",`,
      `  "rationale": "<1-3句中文说明：如何响应了本轮追加意见、相比上一轮调整了哪里>",`,
      `  "warnings": ["<如有缺数据/需确认风险写在此数组，无则为空数组 []>"]`,
      `}`,
      '```'
    ]
      .filter(Boolean)
      .join('\n')
  }

  return [
    `# 单块并行候选精修任务（${doc.paperSlug} · ${doc.iterationTag} · ${hunk.hunkId}）`,
    '',
    '> **严格只读提案模式**：本任务与其他段落的精修**并行运行**。为了零冲突，**绝对不要直接修改磁盘上的 `.tex` 文件**！只需按下方格式返回精修后的候选段落 JSON，审阅台会自动展示对比并由作者一键写入。',
    '',
    remoteMode ? '' : `- 工作树参考路径（只读）：\`${doc.worktreePath}\``,
    `- 目标文件：\`${hunk.file}\`（约第 ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1} 行）`,
    !remoteMode && hasStyleGuide ? `- 风格参考（可读）：\`${styleGuidePath}\`` : '',
    '',
    '## 作者的新增精修要求',
    comment,
    ...collaboratorSection,
    '',
    '## 该块原修改背景',
    feedbackSummary,
    ...(inlineStyleGuide ? ['', '## 论文风格参考（摘录）', inlineStyleGuide] : []),
    '',
    '## 上下文（前文，仅供参考，不要包含在 proposedText 里）',
    '```tex',
    hunk.contextBefore || '% (段首)',
    '```',
    '',
    '## main 基线原文（改前）',
    '```tex',
    hunk.oldText || '% (新增段落)',
    '```',
    '',
    '## 当前工作树版本（你需要在此基础上按作者要求精修）',
    '```tex',
    hunk.newText,
    '```',
    '',
    '## 上下文（后文，仅供参考，不要包含在 proposedText 里）',
    '```tex',
    hunk.contextAfter || '% (段尾)',
    '```',
    '',
    '## 输出规范（必须严格遵守）',
    '1. 遵守 `humanizer` 严格学术事实模式：行文自然克制无 AI 腔；严禁编造新数字、实验结果或不存在的 `\\cite{}`；保持全部 LaTeX 命令、公式、标签完好。',
    '2. `proposedText` 必须是可直接完整替换上面「当前工作树版本」的纯 LaTeX 文本（不要包 ```tex 围栏，不要把前后文上下文重复塞进去）。',
    outputInstruction,
    '```json',
    `{`,
    `  "hunkId": "${hunk.hunkId}",`,
    `  "proposedText": "<完整替换后的纯 LaTeX 段落>",`,
    `  "rationale": "<1-3句中文说明：如何响应了作者的新指令、改了哪里>",`,
    `  "warnings": ["<如有缺数据/需确认风险写在此数组，无则为空数组 []>"]`,
    `}`,
    '```'
  ]
    .filter(Boolean)
    .join('\n')
}

export function buildGlobalOrBatchPrompt(opts: {
  doc: ReviewDocument
  instruction: string
  selectedHunks: ReviewHunk[]
  selectedImages: ReviewImageChange[]
  proposalPath: string
  kind: JobKind
  mentionedBots?: AvailableBot[]
}): string {
  const { doc, instruction, selectedHunks, selectedImages, proposalPath, kind, mentionedBots = [] } = opts
  const styleGuidePath = path.join(doc.revisionsDir, 'style-guide.md')
  const hasStyleGuide = Boolean(doc.revisionsDir && fs.existsSync(styleGuidePath))
  const collaboratorSection = formatCollaboratorBotsSection(mentionedBots)

  const title =
    kind === 'image'
      ? `# 审阅台图片修改任务（${doc.paperSlug} · ${doc.branch}）`
      : kind === 'batch'
        ? `# 审阅台多处批注打包修改任务（${doc.paperSlug} · ${doc.branch}）`
        : `# 审阅台全局修改指令（${doc.paperSlug} · ${doc.branch}）`

  const lines: string[] = [
    title,
    '',
    '> **目标工作树已强绑定（派发前审阅台已自动保存可一键回退的安全快照）**：请严格仅在下方指定的工作树目录中修改文件，绝不要修改主仓 `main` 或其他工作树！',
    '',
    `- **论文标识**：\`${doc.paperSlug}\``,
    `- **目标工作树目录（唯一允许写盘位置）**：\`${doc.worktreePath}\``,
    `- **目标分支**：\`${doc.branch}\`（对比基线 \`${doc.baseCommit.slice(0, 7)}\`，主文件 \`${doc.mainTex}\`）`,
    doc.revisionsDir && fs.existsSync(doc.revisionsDir) ? `- **伴随目录**：\`${doc.revisionsDir}\`` : '',
    hasStyleGuide ? `- **领域风格指南**：\`${styleGuidePath}\`` : '',
    '',
    '## 作者指令',
    instruction,
    ...collaboratorSection
  ]

  if (selectedHunks.length > 0) {
    lines.push('', `## 关联的文字改动块（共 ${selectedHunks.length} 处）`)
    for (const h of selectedHunks) {
      const endLine = h.newStart + Math.max(1, h.newLines) - 1
      lines.push(
        `### ${h.hunkId} · \`${h.file}\` (L${h.newStart}–L${endLine})`,
        ...(h.draftComment ? [`- 该块备注：${h.draftComment}`] : []),
        '```tex',
        h.newText.slice(0, 1800),
        '```'
      )
    }
  }

  if (selectedImages.length > 0) {
    lines.push('', `## 关联的图片资产（共 ${selectedImages.length} 张）`)
    for (const img of selectedImages) {
      const refs =
        img.texRefs.length > 0
          ? img.texRefs.map((r) => `\`${r.file}:L${r.line}\``).join('、')
          : '未在 .tex 中检出直接引用'
      lines.push(
        `- **${img.imageId}** \`${img.file}\`（${img.changeKind}，格式 ${img.format.toUpperCase()}，引用位置：${refs}）` +
          (img.draftComment ? `\n  - 备注：${img.draftComment}` : '')
      )
    }
  }

  lines.push(
    '',
    '## 执行与回执要求',
    `1. 请在 \`${doc.worktreePath}\` 中直接完成所需文本或图表修改（遵守 \`humanizer\` 严格学术事实模式，不编造数据或不存在的 \`\\cite{}\`，不要执行 \`git push\` 或合并进 \`main\`）。`,
    '2. 完成后请在下面路径写入一份回执 JSON（审阅台会自动刷新所有改动并展示你的增量摘要）：',
    `   \`${proposalPath}\``,
    '   ```json',
    `   {"hunkId": "${kind === 'image' && selectedImages[0] ? selectedImages[0].imageId : kind.toUpperCase()}", "proposedText": "", "rationale": "简述修改了哪些文件、段落或图片及理由", "warnings": [], "structuralApplied": true}`,
    '   ```'
  )

  return lines.filter((x) => x !== undefined && x !== null).join('\n')
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
  } catch {
    // Fall through to fenced / brace extraction
  }
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(trimmed)
  if (fenced) {
    try {
      const parsed = JSON.parse(fenced[1].trim())
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      // continue
    }
  }
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(trimmed.slice(first, last + 1))
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  return null
}

type QueuedTask = {
  job: RefinementJob
  doc: ReviewDocument
  hunk?: ReviewHunk
  selectedHunks?: ReviewHunk[]
  selectedImages?: ReviewImageChange[]
  config: RunnerConfig
}

export class ParallelRefinementScheduler {
  private readonly jobs = new Map<string, RefinementJob>()
  private readonly hunkChats = new Map<string, { chatId: string; botId: string }>()
  private readonly queue: QueuedTask[] = []
  private readonly activeControllers = new Map<string, AbortController>()
  private activeCount = 0
  private readonly onUpdate: JobUpdateCallback
  private readonly log: (msg: string) => void
  private readonly resolveProposalPath?: (job: RefinementJob) => string | null

  constructor(
    onUpdate: JobUpdateCallback,
    log: (msg: string) => void,
    resolveProposalPath?: (job: RefinementJob) => string | null
  ) {
    this.onUpdate = onUpdate
    this.log = log
    this.resolveProposalPath = resolveProposalPath
  }

  hasActiveJobs(): boolean {
    return this.activeControllers.size > 0 || this.queue.length > 0
  }

  listJobs(worktreePath?: string): RefinementJob[] {
    const all = [...this.jobs.values()]
    const filtered = worktreePath ? all.filter((j) => j.worktreePath === worktreePath) : all
    return filtered.sort((a, b) => b.createdAt - a.createdAt)
  }

  getJob(jobId: string): RefinementJob | undefined {
    return this.jobs.get(jobId)
  }

  seedJobs(saved: RefinementJob[]): void {
    const ordered = [...saved].sort((a, b) => a.createdAt - b.createdAt)
    for (const raw of ordered) {
      if (raw.botChatId && raw.botChatBotId) {
        this.hunkChats.set(`${raw.worktreePath}::${raw.hunkId}`, {
          chatId: raw.botChatId,
          botId: raw.botChatBotId
        })
      }
    }
    for (const raw of saved) {
      const job: RefinementJob = { ...raw }
      this.jobs.set(job.jobId, job)
      const recoverable =
        job.status === 'running' ||
        job.status === 'queued' ||
        (job.status === 'failed' && !job.proposal && /重启|超时/.test(job.error || ''))
      if (!recoverable) continue

      const pPath = job.proposalPath || this.resolveProposalPath?.(job) || null
      if (pPath) job.proposalPath = pPath
      const recovered = this.tryReadProposalFromDisk(job, pPath)
      if (recovered) {
        job.proposal = recovered
        job.status = 'ready'
        job.error = undefined
        job.finishedAt = Date.now()
        this.log(`[refine:${job.jobId}] recovered completed proposal from disk on startup`)
        this.onUpdate(job)
        continue
      }

      if (job.status === 'running' && job.runner === 'orca-bot') {
        const elapsed = Date.now() - (job.startedAt ?? job.createdAt)
        const remaining = BOT_WAIT_TIMEOUT_MS - elapsed
        if (remaining > 5_000 && (pPath || job.replyRunId)) {
          this.log(`[refine:${job.jobId}] resuming watch for in-flight Orca Bot job (${Math.round(remaining / 1000)}s left)`)
          void this.resumeWatchingOrcaBotJob(job, pPath, remaining)
          continue
        }
      }

      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'failed'
        job.finishedAt = Date.now()
        job.error = '插件后台重启，旧任务已中断，请点击重试'
        this.onUpdate(job)
      }
    }
  }

  reconcileDiskProposals(worktreePath?: string): boolean {
    let recoveredAny = false
    for (const job of this.jobs.values()) {
      if (worktreePath && job.worktreePath !== worktreePath) continue
      const recoverable =
        job.status === 'running' ||
        job.status === 'queued' ||
        (job.status === 'failed' && !job.proposal && /重启|超时/.test(job.error || ''))
      if (!recoverable) continue
      const pPath = job.proposalPath || this.resolveProposalPath?.(job) || null
      const proposal = this.tryReadProposalFromDisk(job, pPath)
      if (!proposal) continue

      const ctrl = this.activeControllers.get(job.jobId)
      if (ctrl) {
        ctrl.abort()
        this.activeControllers.delete(job.jobId)
      }
      if (pPath) job.proposalPath = pPath
      job.proposal = proposal
      job.status = 'ready'
      job.error = undefined
      job.finishedAt = Date.now()
      this.log(`[refine:${job.jobId}] reconciled completed proposal from disk`)
      this.onUpdate(job)
      recoveredAny = true
    }
    return recoveredAny
  }

  private tryReadProposalFromDisk(job: RefinementJob, proposalPath: string | null): ProposalCandidate | null {
    if (!proposalPath || !fs.existsSync(proposalPath)) return null
    try {
      const text = fs.readFileSync(proposalPath, 'utf8').trim()
      if (!text.endsWith('}') || !extractJsonObject(text)) return null
      return this.parseProposalPayload(job, text)
    } catch {
      return null
    }
  }

  private async resumeWatchingOrcaBotJob(
    job: RefinementJob,
    proposalPath: string | null,
    timeoutMs: number
  ): Promise<void> {
    if (this.activeControllers.has(job.jobId)) return
    const ctrl = new AbortController()
    this.activeControllers.set(job.jobId, ctrl)
    try {
      const orcaBin = resolveOrcaBin()
      const rawJson = await this.waitForProposalOrReply(
        orcaBin,
        job.replyRunId ?? null,
        proposalPath,
        timeoutMs,
        ctrl.signal
      )
      if (ctrl.signal.aborted || job.status !== 'running') return
      const proposal = this.parseProposalPayload(job, rawJson)
      if (proposalPath && !fs.existsSync(proposalPath)) {
        try {
          fs.writeFileSync(proposalPath, JSON.stringify(proposal, null, 2), 'utf8')
        } catch {
          // Non-fatal archive write
        }
      }
      job.proposal = proposal
      job.status = 'ready'
      job.error = undefined
      job.finishedAt = Date.now()
      this.onUpdate(job)
    } catch (err) {
      if (ctrl.signal.aborted || job.status !== 'running') return
      job.status = 'failed'
      job.finishedAt = Date.now()
      job.error = err instanceof Error ? err.message : String(err)
      this.log(`[refine:${job.jobId}] resumed watch failed: ${job.error}`)
      this.onUpdate(job)
    } finally {
      this.activeControllers.delete(job.jobId)
    }
  }

  enqueue(
    doc: ReviewDocument,
    hunk: ReviewHunk,
    comment: string,
    config: RunnerConfig,
    structuralMode = false
  ): RefinementJob {
    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
    const job: RefinementJob = {
      jobId,
      worktreePath: doc.worktreePath,
      hunkId: hunk.hunkId,
      file: hunk.file,
      comment,
      runner: config.runnerMode,
      structuralMode,
      status: 'queued',
      createdAt: Date.now()
    }
    this.jobs.set(jobId, job)
    this.queue.push({ job, doc, hunk, config })
    this.onUpdate(job)
    this.pump(config.maxConcurrency)
    return job
  }

  enqueueGlobalOrBatch(opts: {
    doc: ReviewDocument
    instruction: string
    kind: JobKind
    selectedHunks: ReviewHunk[]
    selectedImages: ReviewImageChange[]
    config: RunnerConfig
    snapshotId?: string
    snapshotRef?: string
  }): RefinementJob {
    const { doc, instruction, kind, selectedHunks, selectedImages, config, snapshotId, snapshotRef } = opts
    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
    const tag =
      kind === 'image' && selectedImages.length === 1
        ? selectedImages[0].imageId
        : kind === 'batch'
          ? `BATCH(${selectedHunks.length + selectedImages.length})`
          : 'GLOBAL'
    const fileHint =
      selectedImages.length === 1 && selectedHunks.length === 0
        ? selectedImages[0].file
        : selectedHunks[0]?.file ?? doc.mainTex
    const job: RefinementJob = {
      jobId,
      worktreePath: doc.worktreePath,
      hunkId: tag,
      file: fileHint,
      comment: instruction,
      runner: config.runnerMode,
      structuralMode: true,
      kind,
      ...(snapshotId ? { snapshotId } : {}),
      ...(snapshotRef ? { snapshotRef } : {}),
      ...(selectedHunks.length > 0 ? { targetHunkIds: selectedHunks.map((h) => h.hunkId) } : {}),
      ...(selectedImages.length > 0 ? { targetImageFiles: selectedImages.map((im) => im.file) } : {}),
      status: 'queued',
      createdAt: Date.now()
    }
    this.jobs.set(jobId, job)
    this.queue.push({ job, doc, selectedHunks, selectedImages, config })
    this.onUpdate(job)
    this.pump(config.maxConcurrency)
    return job
  }

  cancel(jobId: string): boolean {
    const qIdx = this.queue.findIndex((t) => t.job.jobId === jobId)
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1)
    }
    const ctrl = this.activeControllers.get(jobId)
    if (ctrl) {
      ctrl.abort()
      this.activeControllers.delete(jobId)
    }
    const job = this.jobs.get(jobId)
    if (!job) return false
    job.status = 'cancelled'
    job.finishedAt = Date.now()
    this.onUpdate(job)
    return true
  }

  markApplied(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (!job) return
    job.status = 'applied'
    if (job.proposal) job.proposal.appliedAt = Date.now()
    this.onUpdate(job)
  }

  markDiscarded(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (!job) return
    if (job.proposal) job.proposal.discarded = true
    job.status = 'cancelled'
    this.onUpdate(job)
  }

  dispose(): void {
    this.queue.length = 0
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort()
    }
    this.activeControllers.clear()
  }

  private pump(maxConcurrency: number): void {
    const limit = Math.max(1, Math.min(6, maxConcurrency || 3))
    while (this.activeCount < limit && this.queue.length > 0) {
      const nextIdx = this.queue.findIndex((task) => {
        // Keep follow-up turns on the exact same hunk strictly sequential so they share one chat cleanly,
        // while different hunks still execute in full parallel.
        const sameHunkRunning = [...this.jobs.values()].some(
          (j) =>
            j.worktreePath === task.job.worktreePath &&
            j.hunkId === task.job.hunkId &&
            j.status === 'running'
        )
        if (sameHunkRunning) return false

        // Structural mode runs exclusively per worktree to prevent overlapping multi-file edits
        if (!task.job.structuralMode) return true
        return ![...this.jobs.values()].some(
          (j) =>
            j.worktreePath === task.job.worktreePath &&
            j.status === 'running' &&
            j.structuralMode
        )
      })
      if (nextIdx === -1) break
      const [task] = this.queue.splice(nextIdx, 1)
      this.activeCount += 1
      void this.executeTask(task).finally(() => {
        this.activeCount -= 1
        this.pump(limit)
      })
    }
  }

  private async executeTask(task: QueuedTask): Promise<void> {
    const { job, doc, config } = task
    const isGlobalTask = Boolean(!task.hunk || (job.kind && job.kind !== 'hunk'))
    const ctrl = new AbortController()
    this.activeControllers.set(job.jobId, ctrl)

    const proposalsDir =
      doc.revisionsDir && fs.existsSync(doc.revisionsDir)
        ? path.join(doc.revisionsDir, doc.round, 'proposals')
        : path.join(os.tmpdir(), 'latex-revise-studio', 'proposals', doc.paperSlug || 'paper')
    fs.mkdirSync(proposalsDir, { recursive: true })
    const safeTag = job.hunkId.replace(/[^A-Za-z0-9._-]+/g, '_')
    const promptPath = path.join(proposalsDir, `prompt_${safeTag}_${job.jobId}.md`)
    const proposalPath = path.join(proposalsDir, `proposal_${safeTag}_${job.jobId}.json`)

    job.status = 'running'
    job.startedAt = Date.now()
    job.proposalPath = proposalPath
    this.onUpdate(job)

    try {
      let proposal: ProposalCandidate
      if (isGlobalTask) {
        if (job.runner === 'orca-bot') {
          proposal = await this.runGlobalViaOrcaBot(
            job,
            doc,
            task.selectedHunks ?? [],
            task.selectedImages ?? [],
            config.botNameOrId,
            promptPath,
            proposalPath,
            ctrl.signal
          )
        } else {
          const promptText = buildGlobalOrBatchPrompt({
            doc,
            instruction: job.comment,
            selectedHunks: task.selectedHunks ?? [],
            selectedImages: task.selectedImages ?? [],
            proposalPath,
            kind: job.kind || 'global'
          })
          fs.writeFileSync(promptPath, promptText, 'utf8')
          if (job.runner === 'claude') {
            proposal = await this.runViaClaude(job, doc.worktreePath, promptText, proposalPath, ctrl.signal)
          } else {
            proposal = await this.runViaCodex(job, doc.worktreePath, promptText, proposalPath, ctrl.signal)
          }
        }
      } else {
        const baseHunk = task.hunk!
        const hunkKey = `${doc.worktreePath}::${baseHunk.hunkId}`
        const latestReadySameHunk = [...this.jobs.values()]
          .filter(
            (j) =>
              j.jobId !== job.jobId &&
              j.worktreePath === doc.worktreePath &&
              j.hunkId === baseHunk.hunkId &&
              j.status === 'ready' &&
              j.proposal &&
              !j.proposal.appliedAt &&
              !j.proposal.discarded
          )
          .sort((a, b) => b.createdAt - a.createdAt)[0]
        const cachedChat = this.hunkChats.get(hunkKey)
        const hunk: ReviewHunk = {
          ...baseHunk,
          botChatId: baseHunk.botChatId ?? cachedChat?.chatId,
          botChatBotId: baseHunk.botChatBotId ?? cachedChat?.botId,
          latestProposal:
            latestReadySameHunk &&
            (!baseHunk.latestProposal ||
              latestReadySameHunk.proposal!.createdAt > baseHunk.latestProposal.createdAt)
              ? latestReadySameHunk.proposal
              : baseHunk.latestProposal
        }

        if (job.runner === 'orca-bot') {
          proposal = await this.runViaOrcaBot(
            job,
            doc,
            hunk,
            config.botNameOrId,
            promptPath,
            proposalPath,
            ctrl.signal
          )
        } else if (job.runner === 'claude') {
          const promptText = buildRefinementPrompt(doc, hunk, job.comment, proposalPath, job.structuralMode, false)
          fs.writeFileSync(promptPath, promptText, 'utf8')
          proposal = await this.runViaClaude(job, doc.worktreePath, promptText, proposalPath, ctrl.signal)
        } else {
          const promptText = buildRefinementPrompt(doc, hunk, job.comment, proposalPath, job.structuralMode, false)
          fs.writeFileSync(promptPath, promptText, 'utf8')
          proposal = await this.runViaCodex(job, doc.worktreePath, promptText, proposalPath, ctrl.signal)
        }
      }

      if (ctrl.signal.aborted) return
      job.proposal = proposal
      job.status = 'ready'
      job.finishedAt = Date.now()
      this.onUpdate(job)
    } catch (err) {
      if (ctrl.signal.aborted) return
      job.status = 'failed'
      job.finishedAt = Date.now()
      job.error = err instanceof Error ? err.message : String(err)
      this.log(`[refine:${job.jobId}] failed: ${job.error}`)
      this.onUpdate(job)
    } finally {
      this.activeControllers.delete(job.jobId)
    }
  }

  private async runGlobalViaOrcaBot(
    job: RefinementJob,
    doc: ReviewDocument,
    selectedHunks: ReviewHunk[],
    selectedImages: ReviewImageChange[],
    botNameOrId: string,
    promptPath: string,
    proposalPath: string,
    signal: AbortSignal
  ): Promise<ProposalCandidate> {
    const orcaBin = resolveOrcaBin()
    const allBots = await listAvailableOrcaBots(orcaBin)
    const target = selectOrcaBotFromList(
      allBots.map((b) => ({
        id: b.id,
        name: b.name,
        server: b.serverOn ? { on: b.serverOn, name: b.serverName } : null
      })),
      botNameOrId
    )
    if (!target) {
      throw new Error(`未在 Orca 找到 Bot「${botNameOrId.trim()}」，请检查插件设置或切换引擎`)
    }
    if (target.serverOn) {
      throw new Error(
        `远程 Bot「${target.name}」运行在配对服务器（${target.serverOn}），无法直接改写本机工作树；请在目标服务器环境打开该论文工作树。`
      )
    }

    const mentionedBots = extractMentionedBots(job.comment, allBots, target.id)
    const subject = `审阅指令 ${doc.paperSlug} (${doc.branch}) · ${job.hunkId}`
    job.botChatSubject = subject
    this.onUpdate(job)

    const runId = await this.createReplyRun(orcaBin, `LaTeX Revise Studio ${job.hunkId}`)
    if (runId) {
      job.replyRunId = runId
      this.onUpdate(job)
    }

    const promptText = buildGlobalOrBatchPrompt({
      doc,
      instruction: job.comment,
      selectedHunks,
      selectedImages,
      proposalPath,
      kind: job.kind || 'global',
      mentionedBots
    })
    fs.writeFileSync(promptPath, promptText, 'utf8')

    const sendArgs = ['orchestration', 'send']
    if (runId) sendArgs.push('--run', runId, '--from', `run:${runId}`)
    sendArgs.push(
      '--to',
      `bot:${target.id}`,
      '--chat',
      'new',
      '--type',
      'handoff',
      '--subject',
      subject,
      '--body-file',
      promptPath,
      '--json'
    )
    const { stdout } = await execFileAsync(orcaBin, sendArgs, {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024
    })
    const chatId = extractChatIdFromSendResult(stdout)
    if (chatId) {
      job.botChatId = chatId
      job.botChatBotId = target.id
      this.onUpdate(job)
    }

    const rawJson = await this.waitForProposalOrReply(
      orcaBin,
      runId,
      proposalPath,
      BOT_WAIT_TIMEOUT_MS,
      signal
    )
    const proposal = this.parseProposalPayload(job, rawJson)
    if (!fs.existsSync(proposalPath)) {
      try {
        fs.writeFileSync(proposalPath, JSON.stringify(proposal, null, 2), 'utf8')
      } catch {
        // non-fatal
      }
    }
    return proposal
  }

  private async createReplyRun(orcaBin: string, objective: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        orcaBin,
        ['orchestration', 'run-create', '--objective', objective, '--json'],
        { timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { runId?: string } }
      return parsed.ok && parsed.result?.runId ? parsed.result.runId : null
    } catch {
      return null
    }
  }

  private async listBotOpenChats(
    orcaBin: string,
    target: ResolvedOrcaBot
  ): Promise<BotChatEntry[] | null> {
    try {
      const args = ['bot', 'chats', '--bot', target.id, '--json']
      if (target.serverOn) args.push('--environment', target.serverOn)
      const { stdout } = await execFileAsync(orcaBin, args, {
        timeout: 12_000,
        maxBuffer: 2 * 1024 * 1024
      })
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: { chats?: BotChatEntry[] }
      }
      if (!parsed.ok || !Array.isArray(parsed.result?.chats)) return null
      return parsed.result.chats
    } catch {
      return null
    }
  }

  private async runViaOrcaBot(
    job: RefinementJob,
    doc: ReviewDocument,
    hunk: ReviewHunk,
    botNameOrId: string,
    promptPath: string,
    proposalPath: string,
    signal: AbortSignal
  ): Promise<ProposalCandidate> {
    const orcaBin = resolveOrcaBin()
    const allBots = await listAvailableOrcaBots(orcaBin)
    const target = selectOrcaBotFromList(
      allBots.map((b) => ({
        id: b.id,
        name: b.name,
        server: b.serverOn ? { on: b.serverOn, name: b.serverName } : null
      })),
      botNameOrId
    )
    if (!target) {
      throw new Error(
        `未在 Orca 找到 Bot「${botNameOrId.trim()}」，请检查插件设置、远程服务器连接，或切换为 claude/codex 引擎`
      )
    }
    const isRemote = Boolean(target.serverOn)
    const mentionedBots = extractMentionedBots(job.comment, allBots, target.id)

    if (isRemote && job.structuralMode) {
      throw new Error(
        `远程 Bot「${target.name}」运行在配对服务器（${target.serverOn}），无法直接修改本机工作树文件。请取消勾选「跨段落大改」改为候选提案模式，或在 Orca 中切换到该远程服务器后再大改。`
      )
    }

    const shortFile = path.basename(job.file)
    const subject = `精修 ${job.hunkId} (${shortFile})`
    job.botChatSubject = isRemote ? `${subject} @ ${target.serverOn}` : subject
    this.onUpdate(job)

    const hunkKey = `${doc.worktreePath}::${hunk.hunkId}`
    const cachedChat = this.hunkChats.get(hunkKey)
    const preferredChatId =
      hunk.botChatId && (!hunk.botChatBotId || hunk.botChatBotId === target.id)
        ? hunk.botChatId
        : cachedChat?.botId === target.id
          ? cachedChat.chatId
          : undefined

    const openChats = await this.listBotOpenChats(orcaBin, target)
    let reuseChatId: string | null =
      openChats !== null
        ? selectExistingHunkChat(openChats, {
            hunkId: hunk.hunkId,
            file: hunk.file,
            paperSlug: doc.paperSlug,
            subject,
            preferredChatId
          })
        : (preferredChatId ?? null)

    const runId = await this.createReplyRun(orcaBin, `LaTeX Revise Studio ${job.hunkId}`)
    if (isRemote && !runId) {
      throw new Error('无法创建本地 Orca 编排回执邮箱（orchestration run-create 失败），无法接收远程 Bot 回复。')
    }
    if (runId) {
      job.replyRunId = runId
      this.onUpdate(job)
    }

    const dispatchToChat = async (chatTarget: string, isFollowUp: boolean): Promise<string> => {
      const promptText = buildRefinementPrompt(
        doc,
        hunk,
        job.comment,
        proposalPath,
        job.structuralMode,
        isRemote,
        isFollowUp,
        mentionedBots
      )
      fs.writeFileSync(promptPath, promptText, 'utf8')

      const sendArgs = ['orchestration', 'send']
      if (runId) {
        sendArgs.push('--run', runId, '--from', `run:${runId}`)
      }
      if (target.serverOn) {
        sendArgs.push('--on', target.serverOn)
      }
      sendArgs.push(
        '--to',
        `bot:${target.id}`,
        '--chat',
        chatTarget,
        '--type',
        isRemote ? 'question' : 'handoff',
        '--subject',
        subject,
        '--body-file',
        promptPath,
        '--json'
      )
      const { stdout } = await execFileAsync(orcaBin, sendArgs, {
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024
      })
      return stdout
    }

    let sendStdout = ''
    let usedChatArg = reuseChatId ?? 'new'
    try {
      sendStdout = await dispatchToChat(usedChatArg, Boolean(reuseChatId))
    } catch (err) {
      if (reuseChatId) {
        // Saved/discovered chat may have just been closed or deleted; fall back cleanly to a fresh chat with full context.
        this.log(
          `[refine:${job.jobId}] failed to reuse chat ${reuseChatId}, falling back to new chat: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        reuseChatId = null
        usedChatArg = 'new'
        try {
          sendStdout = await dispatchToChat('new', false)
        } catch (retryErr) {
          const msg = retryErr instanceof Error ? retryErr.message : String(retryErr)
          throw new Error(
            `唤醒${isRemote ? `远程（${target.serverOn}）` : ''} Orca Bot 新会话失败（${msg.slice(0, 180)}）。` +
              (isRemote
                ? '请确认 Tailscale 连接正常，且远程服务器已开启跨机 Bot 通信。'
                : '可在插件设置切换为 Claude Code 或 Codex 并行引擎。')
          )
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(
          `唤醒${isRemote ? `远程（${target.serverOn}）` : ''} Orca Bot 新会话失败（${msg.slice(0, 180)}）。` +
            (isRemote
              ? '请确认 Tailscale 连接正常，且远程服务器已开启跨机 Bot 通信。'
              : '可在插件设置切换为 Claude Code 或 Codex 并行引擎。')
        )
      }
    }

    let resolvedChatId: string | null = reuseChatId
    if (!resolvedChatId) {
      resolvedChatId = extractChatIdFromSendResult(sendStdout)
      if (!resolvedChatId) {
        const chatsAfter = await this.listBotOpenChats(orcaBin, target)
        if (chatsAfter) {
          resolvedChatId = selectExistingHunkChat(chatsAfter, {
            hunkId: hunk.hunkId,
            file: hunk.file,
            paperSlug: doc.paperSlug,
            subject
          })
        }
      }
    }
    if (resolvedChatId) {
      job.botChatId = resolvedChatId
      job.botChatBotId = target.id
      this.hunkChats.set(hunkKey, { chatId: resolvedChatId, botId: target.id })
      this.onUpdate(job)
    }

    const rawJson = await this.waitForProposalOrReply(
      orcaBin,
      runId,
      isRemote ? null : proposalPath,
      BOT_WAIT_TIMEOUT_MS,
      signal
    )
    const proposal = this.parseProposalPayload(job, rawJson)
    if (isRemote || !fs.existsSync(proposalPath)) {
      try {
        fs.writeFileSync(proposalPath, JSON.stringify(proposal, null, 2), 'utf8')
      } catch {
        // Non-fatal archive write
      }
    }
    return proposal
  }

  private async pollReplyMailbox(orcaBin: string, runId: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        orcaBin,
        ['orchestration', 'inbox', '--run', runId, '--limit', '12', '--full', '--json'],
        { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          messages?: { from_handle?: string; from?: string; body?: string }[]
        }
      }
      const msgs = parsed.result?.messages ?? []
      for (const m of msgs) {
        const sender = String(m.from_handle || m.from || '')
        if (!sender || sender === `run:${runId}`) continue
        const body = String(m.body || '').trim()
        if (!body) continue
        const obj = extractJsonObject(body)
        if (obj && (typeof obj.proposedText === 'string' || obj.structuralApplied === true)) {
          return JSON.stringify(obj)
        }
      }
    } catch {
      // Transient CLI error while polling
    }
    return null
  }

  private async waitForProposalOrReply(
    orcaBin: string,
    runId: string | null,
    proposalPath: string | null,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<string> {
    const start = Date.now()
    let tick = 0
    while (Date.now() - start < timeoutMs) {
      if (signal.aborted) throw new Error('任务已取消')
      if (proposalPath && fs.existsSync(proposalPath)) {
        const text = fs.readFileSync(proposalPath, 'utf8').trim()
        if (text.endsWith('}') && extractJsonObject(text)) {
          return text
        }
      }
      // Poll Orca reply mailbox every ~2.4s (essential for remote Tailscale Bots, fallback for local)
      if (runId && tick % 2 === 0) {
        const reply = await this.pollReplyMailbox(orcaBin, runId)
        if (reply) return reply
      }
      tick += 1
      await new Promise((r) => setTimeout(r, 1200))
    }
    throw new Error('等待 Bot 产出精修提案超时（20 分钟），请检查 Orca 中该 Bot 会话状态')
  }

  private async runViaClaude(
    job: RefinementJob,
    cwd: string,
    promptText: string,
    proposalPath: string,
    signal: AbortSignal
  ): Promise<ProposalCandidate> {
    const claudeBin = resolveCliBin('claude', [
      path.join(os.homedir(), '.local/bin/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude'
    ])
    const cliPrompt =
      promptText +
      '\n\nIMPORTANT: In addition to (or instead of) writing the file, output ONLY the raw JSON object directly to stdout with keys hunkId, proposedText, rationale, warnings.'
    const { stdout } = await execFileAsync(
      claudeBin,
      ['-p', cliPrompt, '--output-format', 'text'],
      { cwd, timeout: 240_000, maxBuffer: 8 * 1024 * 1024, signal }
    )
    if (fs.existsSync(proposalPath)) {
      return this.parseProposalPayload(job, fs.readFileSync(proposalPath, 'utf8'))
    }
    const proposal = this.parseProposalPayload(job, stdout)
    fs.writeFileSync(proposalPath, JSON.stringify(proposal, null, 2), 'utf8')
    return proposal
  }

  private async runViaCodex(
    job: RefinementJob,
    cwd: string,
    promptText: string,
    proposalPath: string,
    signal: AbortSignal
  ): Promise<ProposalCandidate> {
    const codexBin = resolveCliBin('codex', [
      path.join(os.homedir(), '.npm-global/bin/codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex'
    ])
    const { stdout } = await execFileAsync(
      codexBin,
      ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', promptText],
      { cwd, timeout: 240_000, maxBuffer: 8 * 1024 * 1024, signal }
    )
    if (fs.existsSync(proposalPath)) {
      return this.parseProposalPayload(job, fs.readFileSync(proposalPath, 'utf8'))
    }
    const proposal = this.parseProposalPayload(job, stdout)
    fs.writeFileSync(proposalPath, JSON.stringify(proposal, null, 2), 'utf8')
    return proposal
  }

  private parseProposalPayload(job: RefinementJob, raw: string): ProposalCandidate {
    const obj = extractJsonObject(raw)
    if (!obj) {
      throw new Error('未能从 Bot 返回内容中解析出有效 JSON 提案')
    }
    const proposedText = typeof obj.proposedText === 'string' ? obj.proposedText : ''
    if (!proposedText && !job.structuralMode) {
      throw new Error('返回的提案缺少 proposedText 字段')
    }
    return {
      jobId: job.jobId,
      hunkId: job.hunkId,
      comment: job.comment,
      runner: job.runner,
      structuralMode: job.structuralMode,
      proposedText,
      rationale: typeof obj.rationale === 'string' ? obj.rationale : '已完成精修。',
      warnings: Array.isArray(obj.warnings)
        ? obj.warnings.filter((w): w is string => typeof w === 'string')
        : [],
      createdAt: Date.now()
    }
  }
}
