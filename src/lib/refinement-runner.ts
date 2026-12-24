import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type {
  AvailableBot,
  ConcreteRunnerMode,
  JobKind,
  ProposalCandidate,
  RefinementJob,
  ReviewDocument,
  ReviewHunk,
  ReviewImageChange
} from '../types'
import { hashText } from './diff-engine'
import { getBranchProposalsDir } from './storage-paths'

const execFileAsync = promisify(execFile)
export const DEFAULT_BOT_WAIT_TIMEOUT_MINUTES = 60

export function resolveBotWaitTimeoutMs(minutes?: number): number {
  if (minutes === 0) return Number.POSITIVE_INFINITY
  if (minutes === undefined || !Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_BOT_WAIT_TIMEOUT_MINUTES * 60_000
  }
  return Math.max(1, Math.round(minutes)) * 60_000
}

export type RunnerConfig = {
  botNameOrId: string
  runnerMode: ConcreteRunnerMode
  maxConcurrency: number
  botWaitTimeoutMinutes?: number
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

export type CollaboratorBotTarget = {
  bot: AvailableBot
  chatId: string | null
  subject: string
}

export function buildCollaboratorSubject(opts: {
  paperSlug: string
  branch?: string
  targetId: string
  file?: string
}): string {
  const shortFile = opts.file ? path.basename(opts.file) : ''
  if (shortFile && /^(?:H\d+|IMG\d+)$/i.test(opts.targetId)) {
    return `审阅协作 ${opts.paperSlug} · ${opts.targetId} (${shortFile})`
  }
  const brPart = opts.branch ? ` (${opts.branch})` : ''
  return `审阅协作 ${opts.paperSlug}${brPart} · ${opts.targetId}`
}

export function selectExistingImageChat(
  chats: BotChatEntry[],
  opts: {
    imageId: string
    file: string
    paperSlug: string
    branch: string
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
    `改图 ${opts.imageId} (${shortFile}) · ${opts.paperSlug}`,
    `改图 ${opts.imageId} (${shortFile})`,
    `审阅指令 ${opts.paperSlug} (${opts.branch}) · ${opts.imageId}`
  ])

  const matches = open.filter((c) => {
    const title = String(c.title || '')
    const titleMatches = [...candidates].some((needle) => needle && title.includes(needle))
    if (!titleMatches) return false
    // Guard against cross-paper collisions when title omitted paperSlug
    if (opts.paperSlug && title.includes(' · ') && !title.includes(opts.paperSlug)) {
      return false
    }
    return true
  })

  matches.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return matches[0]?.id ?? null
}

export function selectExistingCollaboratorChat(
  chats: BotChatEntry[],
  opts: {
    paperSlug: string
    targetId: string
    subject: string
  }
): string | null {
  const open = chats.filter((c) => Boolean(c.id) && !c.home && !c.closed)
  const prefix = `审阅协作 ${opts.paperSlug} · ${opts.targetId}`
  const matches = open.filter((c) => {
    const title = String(c.title || '')
    return Boolean(title && (title.includes(opts.subject) || title.includes(prefix)))
  })
  matches.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return matches[0]?.id ?? null
}

export async function resolveCollaboratorBotTargets(opts: {
  mentionedBots: AvailableBot[]
  paperSlug: string
  branch?: string
  targetId: string
  file?: string
  listChats: (bot: AvailableBot) => Promise<BotChatEntry[] | null>
}): Promise<CollaboratorBotTarget[]> {
  if (opts.mentionedBots.length === 0) return []
  const subject = buildCollaboratorSubject({
    paperSlug: opts.paperSlug,
    branch: opts.branch,
    targetId: opts.targetId,
    file: opts.file
  })
  return Promise.all(
    opts.mentionedBots.map(async (bot) => {
      let chatId: string | null = null
      try {
        const chats = await opts.listChats(bot)
        if (chats) {
          chatId = selectExistingCollaboratorChat(chats, {
            paperSlug: opts.paperSlug,
            targetId: opts.targetId,
            subject
          })
        }
      } catch {
        chatId = null
      }
      return { bot, chatId, subject }
    })
  )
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

function formatCollaboratorBotsSection(
  mentionedBots: AvailableBot[],
  opts?: {
    collaboratorTargets?: CollaboratorBotTarget[]
    paperSlug?: string
    branch?: string
    targetId?: string
    file?: string
  }
): string[] {
  const targets: CollaboratorBotTarget[] =
    opts?.collaboratorTargets && opts.collaboratorTargets.length > 0
      ? opts.collaboratorTargets
      : mentionedBots.map((bot) => ({
          bot,
          chatId: null,
          subject: opts?.paperSlug && opts?.targetId
            ? buildCollaboratorSubject({
                paperSlug: opts.paperSlug,
                branch: opts.branch,
                targetId: opts.targetId,
                file: opts.file
              })
            : '<short subject>'
        }))
  if (targets.length === 0) return []
  const lines: string[] = [
    '',
    '## Mentioned Collaborator Bots (consult in a dedicated side chat before finalizing)',
    'The author `@`-mentioned the following Bots above. Consult them via `orca orchestration send` using the exact `--chat` and `--subject` below (keep their Home Chat clean; reuse the same per-item side chat on follow-up tweaks) and wait for their reply before producing the final JSON; if unreachable, note that in `warnings`:'
  ]
  for (const { bot, chatId, subject } of targets) {
    const loc = bot.serverOn
      ? `on paired server \`--on ${bot.serverOn}\`${bot.serverName && bot.serverName !== bot.serverOn ? ` (${bot.serverName})` : ''}`
      : 'on local Orca'
    const agentPart = bot.agent ? `, agent \`${bot.agent}\`` : ''
    const pausedPart = bot.paused ? ', status: paused' : ''
    const safeSubj = subject.replace(/"/g, '\\"')
    const chatFlag = chatId ? `--chat ${chatId}` : '--chat new'
    const sendCmd = bot.serverOn
      ? `orca orchestration send --on ${bot.serverOn} --to bot:${bot.id} --type question ${chatFlag} --subject "${safeSubj}" --body-file <msg-file> --json`
      : `orca orchestration send --to bot:${bot.id} --type question ${chatFlag} --subject "${safeSubj}" --body-file <msg-file> --json`
    lines.push(`- **@${bot.name}** (\`bot:${bot.id}\`, ${loc}${agentPart}${pausedPart})`)
    if (bot.specialty) {
      const brief = bot.specialty.replace(/\s+/g, ' ').trim()
      lines.push(`  - Specialty: ${brief.length > 140 ? `${brief.slice(0, 140)}…` : brief}`)
    }
    lines.push(`  - Command: \`${sendCmd}\``)
    if (chatId) {
      lines.push(
        `  - Side chat: Reusing this Bot's open side chat \`${chatId}\` for this item so prior context carries over (if rejected as closed, retry with \`--chat new\` using the same \`--subject\`).`
      )
    } else {
      lines.push(
        `  - Side chat: Opens a dedicated side chat for this item (do NOT omit \`--chat new\` into Home Chat; keep \`--subject\` intact so follow-up tweaks automatically reuse it).`
      )
    }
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
  mentionedBots: AvailableBot[] = [],
  collaboratorTargets?: CollaboratorBotTarget[]
): string {
  const feedbackSummary =
    hunk.feedbackItems.length > 0
      ? hunk.feedbackItems
          .map(
            (f) =>
              `- [${f.id}] (${f.author}, ${f.source}): ${f.rationale}` +
              (f.decisionDetail ? `\n  Detail: ${f.decisionDetail}` : '')
          )
          .join('\n')
      : '- (Direct working-tree edit block)'

  const collaboratorSection = formatCollaboratorBotsSection(mentionedBots, {
    collaboratorTargets,
    paperSlug: doc.paperSlug,
    branch: doc.branch,
    targetId: hunk.hunkId,
    file: hunk.file
  })

  if (structuralMode) {
    return [
      isFollowUp
        ? `# Continue Cross-Section Revision (${doc.paperSlug} · ${doc.branch} · ${hunk.hunkId})`
        : `# Cross-Section Revision Request (${doc.paperSlug} · ${doc.branch} · ${hunk.hunkId})`,
      '',
      `- Worktree directory (isolated branch \`${doc.branch}\`): \`${doc.worktreePath}\``,
      `- Anchor file: \`${hunk.file}\` (around lines ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1})`,
      '',
      isFollowUp ? '## Follow-up Instruction' : '## Author Instruction (Cross-Section Mode)',
      comment,
      ...collaboratorSection,
      '',
      ...(isFollowUp ? [] : ['## Background Context', feedbackSummary, '']),
      '## Safety & Output Contract',
      `1. Edit files ONLY inside \`${doc.worktreePath}\`. Do not touch the default branch (\`${doc.defaultBranch || 'main'}\`), run \`git push\`, or alter unrelated sections. Preserve valid LaTeX syntax, labels, equations, and existing citations; never fabricate numbers or citations.`,
      '2. **Do NOT run `git commit`, create tags, or bump pass/round numbers** (e.g., do not advance R1.4 to R1.5 or start a new round). Leave edits uncommitted in the worktree so the author controls pass checkpoints and round closeouts from LaTeX Revise Studio.',
      '3. When finished, write a receipt JSON file to:',
      `   \`${proposalPath}\``,
      '   Format:',
      '   ```json',
      `   {"hunkId": "${hunk.hunkId}", "proposedText": "", "rationale": "Brief summary of what was changed and why", "warnings": [], "structuralApplied": true}`,
      '   ```'
    ]
      .filter(Boolean)
      .join('\n')
  }

  const outputInstruction = remoteMode
    ? '3. This request is from a paired remote client. **Do NOT read or write local files**; reply directly with ONE valid JSON object (may be wrapped in a ```json code fence):'
    : `3. Write valid UTF-8 JSON directly to \`${proposalPath}\` (and you may also include the JSON object in your reply):`

  if (isFollowUp) {
    const unappliedProposal =
      hunk.latestProposal &&
      !hunk.latestProposal.appliedAt &&
      !hunk.latestProposal.discarded &&
      hunk.latestProposal.proposedText
        ? hunk.latestProposal.proposedText
        : null

    return [
      `# Continue Refining Block (${doc.paperSlug} · ${doc.branch} · ${hunk.hunkId})`,
      '',
      '> **Strict read-only proposal mode**: Continue in this conversation without writing `.tex` files directly. Return the updated replacement block in JSON so the author can review and apply it cleanly.',
      '',
      `- Target file: \`${hunk.file}\` (around lines ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1})`,
      '',
      '## Follow-up Instruction',
      comment,
      ...collaboratorSection,
      '',
      '## Current Worktree Block',
      '```tex',
      hunk.newText,
      '```',
      ...(unappliedProposal
        ? [
            '',
            '## Your Previous Unapplied Proposal',
            '(Build on this if the author is iterating on your previous proposal; otherwise build on the current worktree block above.)',
            '```tex',
            unappliedProposal,
            '```'
          ]
        : []),
      '',
      '## Output Contract',
      '1. Keep all LaTeX commands, equations, labels, and citations valid; never fabricate numbers, experimental results, or nonexistent `\\cite{}` keys.',
      '2. `proposedText` must be the exact drop-in LaTeX replacement for the Current Worktree Block above (no markdown ```tex fences, no duplicated surrounding context).',
      outputInstruction,
      '```json',
      `{`,
      `  "hunkId": "${hunk.hunkId}",`,
      `  "proposedText": "<complete replacement LaTeX block>",`,
      `  "rationale": "<1-3 sentence explanation in the same language as the author's instruction>",`,
      `  "warnings": ["<any missing data or items needing author verification, or []>"]`,
      `}`,
      '```'
    ]
      .filter(Boolean)
      .join('\n')
  }

  return [
    `# Parallel Block Refinement Task (${doc.paperSlug} · ${doc.branch} · ${hunk.hunkId})`,
    '',
    '> **Strict read-only proposal mode**: Multiple blocks may be refined in parallel. To avoid file conflicts, **do NOT modify `.tex` files on disk** — return the revised block in JSON and the studio will show a side-by-side diff for one-click apply.',
    '',
    remoteMode ? '' : `- Worktree path (read-only reference): \`${doc.worktreePath}\``,
    `- Target file: \`${hunk.file}\` (around lines ${hunk.newStart}–${hunk.newStart + Math.max(1, hunk.newLines) - 1})`,
    '',
    '## Author Instruction',
    comment,
    ...collaboratorSection,
    '',
    '## Context',
    feedbackSummary,
    '',
    '## Preceding Context (reference only — do NOT include in proposedText)',
    '```tex',
    hunk.contextBefore || '% (start of file)',
    '```',
    '',
    '## Baseline Text (Before)',
    '```tex',
    hunk.oldText || '% (new block)',
    '```',
    '',
    '## Current Worktree Text (Revise this block per the instruction above)',
    '```tex',
    hunk.newText,
    '```',
    '',
    '## Following Context (reference only — do NOT include in proposedText)',
    '```tex',
    hunk.contextAfter || '% (end of file)',
    '```',
    '',
    '## Output Contract',
    '1. Keep all LaTeX commands, equations, labels, and citations valid; never fabricate numbers, experimental results, or nonexistent `\\cite{}` keys.',
    '2. `proposedText` must be the exact drop-in LaTeX replacement for the Current Worktree Text above (no markdown ```tex fences, no duplicated surrounding context).',
    outputInstruction,
    '```json',
    `{`,
    `  "hunkId": "${hunk.hunkId}",`,
    `  "proposedText": "<complete replacement LaTeX block>",`,
    `  "rationale": "<1-3 sentence explanation in the same language as the author's instruction>",`,
    `  "warnings": ["<any missing data or items needing author verification, or []>"]`,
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
  collaboratorTargets?: CollaboratorBotTarget[]
  isFollowUp?: boolean
}): string {
  const {
    doc,
    instruction,
    selectedHunks,
    selectedImages,
    proposalPath,
    kind,
    mentionedBots = [],
    collaboratorTargets,
    isFollowUp = false
  } = opts
  const singleImg = kind === 'image' && selectedImages.length === 1 ? selectedImages[0] : null
  const targetId = singleImg
    ? singleImg.imageId
    : kind === 'batch'
      ? `BATCH(${selectedHunks.length + selectedImages.length})`
      : 'GLOBAL'
  const collaboratorSection = formatCollaboratorBotsSection(mentionedBots, {
    collaboratorTargets,
    paperSlug: doc.paperSlug,
    branch: doc.branch,
    targetId,
    file: singleImg?.file
  })

  const title =
    kind === 'image'
      ? isFollowUp && singleImg
        ? `# Continue Figure Revision (${doc.paperSlug} · ${doc.branch} · ${singleImg.imageId})`
        : `# Figure Revision Task (${doc.paperSlug} · ${doc.branch}${singleImg ? ` · ${singleImg.imageId}` : ''})`
      : kind === 'batch'
        ? `# Batch Multi-Item Revision Task (${doc.paperSlug} · ${doc.branch})`
        : `# Manuscript-Wide Revision Instruction (${doc.paperSlug} · ${doc.branch})`

  const lines: string[] = [
    title,
    '',
    ...(kind === 'image' && isFollowUp
      ? [
          '> **Follow-up in existing figure side chat**: Continue from our previous context on this figure; apply the newly requested adjustments inside the bound worktree below.',
          ''
        ]
      : []),
    `> **Bound worktree (a rollback snapshot was saved automatically before dispatch)**: Edit files ONLY inside the target worktree below. Never modify the default branch (\`${doc.defaultBranch || 'main'}\`) or other worktrees.`,
    '',
    `- **Paper**: \`${doc.paperSlug}\``,
    `- **Bound worktree (only writable directory)**: \`${doc.worktreePath}\``,
    `- **Target branch**: \`${doc.branch}\` (baseline \`${doc.baseCommit.slice(0, 7)}\`, main TeX \`${doc.mainTex}\`)`,
    '',
    '## Author Instruction',
    instruction,
    ...collaboratorSection
  ]

  if (selectedHunks.length > 0) {
    lines.push('', `## Selected Text Blocks (${selectedHunks.length})`)
    for (const h of selectedHunks) {
      const endLine = h.newStart + Math.max(1, h.newLines) - 1
      lines.push(
        `### ${h.hunkId} · \`${h.file}\` (L${h.newStart}–L${endLine})`,
        ...(h.draftComment ? [`- Note: ${h.draftComment}`] : []),
        '```tex',
        h.newText.slice(0, 1800),
        '```'
      )
    }
  }

  if (selectedImages.length > 0) {
    lines.push('', `## Selected Figures (${selectedImages.length})`)
    for (const img of selectedImages) {
      const refs =
        img.texRefs.length > 0
          ? img.texRefs.map((r) => `\`${r.file}:L${r.line}\``).join(', ')
          : 'No direct \\includegraphics reference detected'
      lines.push(
        `- **${img.imageId}** \`${img.file}\` (${img.changeKind}, ${img.format.toUpperCase()}, refs: ${refs})` +
          (img.draftComment ? `\n  - Note: ${img.draftComment}` : '')
      )
    }
  }

  lines.push(
    '',
    '## Execution & Receipt Contract',
    `1. Apply the requested edits directly inside \`${doc.worktreePath}\`. Preserve valid LaTeX syntax and existing citations; never fabricate data; do NOT run \`git push\` or merge into \`${doc.defaultBranch || 'main'}\`.`,
    '2. **Do NOT run `git commit`, create tags, or bump pass/round numbers** (e.g., do not commit as a new pass like R1.5 or start a new round). Leave the updated files uncommitted in this worktree so the author decides when to finalize the current pass or close out the round in LaTeX Revise Studio.',
    '3. When done, write a receipt JSON to the path below so the studio refreshes automatically:',
    `   \`${proposalPath}\``,
    '   ```json',
    `   {"hunkId": "${kind === 'image' && selectedImages[0] ? selectedImages[0].imageId : kind.toUpperCase()}", "proposedText": "", "rationale": "Brief summary of modified files/sections/figures", "warnings": [], "structuralApplied": true}`,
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

  seedJobs(saved: RefinementJob[], botWaitTimeoutMinutes?: number): void {
    const waitTimeoutMs = resolveBotWaitTimeoutMs(botWaitTimeoutMinutes)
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
        (job.status === 'failed' &&
          !job.proposal &&
          /重启|超时|timed out|timeout|缺少 proposedText/i.test(job.error || ''))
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
        const remaining = Number.isFinite(waitTimeoutMs) ? waitTimeoutMs - elapsed : Number.POSITIVE_INFINITY
        if ((!Number.isFinite(remaining) || remaining > 5_000) && (pPath || job.replyRunId)) {
          this.log(
            `[refine:${job.jobId}] resuming watch for in-flight Orca Bot job (${
              Number.isFinite(remaining) ? `${Math.round(remaining / 1000)}s left` : 'unlimited'
            })`
          )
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
        (job.status === 'failed' &&
          !job.proposal &&
          /重启|超时|timed out|timeout|缺少 proposedText/i.test(job.error || ''))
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
    const baseTextHash = !structuralMode
      ? hashText(hunk.status === 'reverted' ? hunk.oldText : hunk.newText)
      : undefined
    const job: RefinementJob = {
      jobId,
      worktreePath: doc.worktreePath,
      hunkId: hunk.hunkId,
      file: hunk.file,
      comment,
      runner: config.runnerMode,
      structuralMode,
      ...(baseTextHash ? { baseTextHash } : {}),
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

    const proposalsDir = getBranchProposalsDir(doc.repoRoot || doc.worktreePath, doc.branch)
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
            resolveBotWaitTimeoutMs(config.botWaitTimeoutMinutes),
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
            resolveBotWaitTimeoutMs(config.botWaitTimeoutMinutes),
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
    waitTimeoutMs: number,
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
    const singleImg = job.kind === 'image' && selectedImages.length === 1 ? selectedImages[0] : null
    const subject = singleImg
      ? `改图 ${singleImg.imageId} (${path.basename(singleImg.file)}) · ${doc.paperSlug}`
      : `审阅指令 ${doc.paperSlug} (${doc.branch}) · ${job.hunkId}`
    job.botChatSubject = subject
    this.onUpdate(job)

    const targetKey = singleImg ? `${doc.worktreePath}::${singleImg.imageId}` : null
    let reuseChatId: string | null = null
    if (singleImg && targetKey) {
      const cachedChat = this.hunkChats.get(targetKey)
      const preferredChatId =
        singleImg.botChatId && (!singleImg.botChatBotId || singleImg.botChatBotId === target.id)
          ? singleImg.botChatId
          : cachedChat?.botId === target.id
            ? cachedChat.chatId
            : undefined
      const openChats = await this.listBotOpenChats(orcaBin, target)
      reuseChatId =
        openChats !== null
          ? selectExistingImageChat(openChats, {
              imageId: singleImg.imageId,
              file: singleImg.file,
              paperSlug: doc.paperSlug,
              branch: doc.branch,
              subject,
              preferredChatId
            })
          : (preferredChatId ?? null)
    }

    const collaboratorTargets = await resolveCollaboratorBotTargets({
      mentionedBots,
      paperSlug: doc.paperSlug,
      branch: doc.branch,
      targetId: job.hunkId,
      file: singleImg?.file,
      listChats: (b) =>
        this.listBotOpenChats(orcaBin, {
          id: b.id,
          name: b.name,
          serverOn: b.serverOn,
          serverName: b.serverName
        })
    })

    const runRes = await this.createReplyRun(
      orcaBin,
      `LaTeX Revise Studio ${job.hunkId}`,
      [doc.worktreePath, doc.repoRoot]
    )
    const runId = runRes.runId
    if (!runId) {
      throw new Error(
        `无法创建 Orca 编排通道（${runRes.error || 'orchestration run-create 失败'}）。请确认 Orca 正在运行且该论文工作区已在 Orca 中打开。`
      )
    }
    job.replyRunId = runId
    this.onUpdate(job)

    const dispatchGlobalToChat = async (chatTarget: string, isFollowUp: boolean): Promise<string> => {
      const promptText = buildGlobalOrBatchPrompt({
        doc,
        instruction: job.comment,
        selectedHunks,
        selectedImages,
        proposalPath,
        kind: job.kind || 'global',
        mentionedBots,
        collaboratorTargets,
        isFollowUp
      })
      fs.writeFileSync(promptPath, promptText, 'utf8')

      const sendArgs = [
        'orchestration',
        'send',
        '--run',
        runId,
        '--from',
        `run:${runId}`,
        '--to',
        `bot:${target.id}`,
        '--chat',
        chatTarget,
        '--type',
        'handoff',
        '--subject',
        subject,
        '--body-file',
        promptPath,
        '--json'
      ]
      const { stdout } = await execFileAsync(orcaBin, sendArgs, {
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024
      })
      return stdout
    }

    let sendStdout = ''
    try {
      sendStdout = await dispatchGlobalToChat(reuseChatId ?? 'new', Boolean(reuseChatId))
    } catch (err) {
      if (reuseChatId) {
        this.log(
          `[refine:${job.jobId}] failed to reuse figure chat ${reuseChatId}, falling back to new chat: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        reuseChatId = null
        sendStdout = await dispatchGlobalToChat('new', false)
      } else {
        throw err
      }
    }

    let resolvedChatId: string | null = reuseChatId
    if (!resolvedChatId) {
      resolvedChatId = extractChatIdFromSendResult(sendStdout)
      if (!resolvedChatId && singleImg) {
        const chatsAfter = await this.listBotOpenChats(orcaBin, target)
        if (chatsAfter) {
          resolvedChatId = selectExistingImageChat(chatsAfter, {
            imageId: singleImg.imageId,
            file: singleImg.file,
            paperSlug: doc.paperSlug,
            branch: doc.branch,
            subject
          })
        }
      }
    }
    if (resolvedChatId) {
      job.botChatId = resolvedChatId
      job.botChatBotId = target.id
      if (targetKey) {
        this.hunkChats.set(targetKey, { chatId: resolvedChatId, botId: target.id })
      }
      this.onUpdate(job)
    }

    const rawJson = await this.waitForProposalOrReply(
      orcaBin,
      runId,
      proposalPath,
      waitTimeoutMs,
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

  private async createReplyRun(
    orcaBin: string,
    objective: string,
    candidatePaths: (string | null | undefined)[] = []
  ): Promise<{ runId: string | null; error?: string }> {
    return createAnchoredOrchestrationRun(
      (cmd, args, opts) => execFileAsync(cmd, args, opts),
      orcaBin,
      objective,
      candidatePaths
    )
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
    waitTimeoutMs: number,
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

    const collaboratorTargets = await resolveCollaboratorBotTargets({
      mentionedBots,
      paperSlug: doc.paperSlug,
      branch: doc.branch,
      targetId: hunk.hunkId,
      file: hunk.file,
      listChats: (b) =>
        this.listBotOpenChats(orcaBin, {
          id: b.id,
          name: b.name,
          serverOn: b.serverOn,
          serverName: b.serverName
        })
    })

    const runRes = await this.createReplyRun(
      orcaBin,
      `LaTeX Revise Studio ${job.hunkId}`,
      [doc.worktreePath, doc.repoRoot]
    )
    const runId = runRes.runId
    if (!runId) {
      throw new Error(
        `无法创建本地 Orca 编排回执邮箱（${runRes.error || 'orchestration run-create 失败'}），请确认 Orca 正在运行且该论文工作区已在 Orca 中打开。`
      )
    }
    job.replyRunId = runId
    this.onUpdate(job)

    const dispatchToChat = async (chatTarget: string, isFollowUp: boolean): Promise<string> => {
      const promptText = buildRefinementPrompt(
        doc,
        hunk,
        job.comment,
        proposalPath,
        job.structuralMode,
        isRemote,
        isFollowUp,
        mentionedBots,
        collaboratorTargets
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
            `Failed to start${isRemote ? ` remote (${target.serverOn})` : ''} Orca Bot session (${msg.slice(0, 180)}). ` +
              (isRemote
                ? 'Verify the paired remote Orca server is reachable and cross-host Bot messaging is enabled.'
                : 'You can switch to Claude Code or Codex CLI in settings.')
          )
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(
          `Failed to start${isRemote ? ` remote (${target.serverOn})` : ''} Orca Bot session (${msg.slice(0, 180)}). ` +
            (isRemote
              ? 'Verify the paired remote Orca server is reachable and cross-host Bot messaging is enabled.'
              : 'You can switch to Claude Code or Codex CLI in settings.')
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
      waitTimeoutMs,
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
    while (!Number.isFinite(timeoutMs) || Date.now() - start < timeoutMs) {
      if (signal.aborted) throw new Error('任务已取消')
      if (proposalPath && fs.existsSync(proposalPath)) {
        const text = fs.readFileSync(proposalPath, 'utf8').trim()
        if (text.endsWith('}') && extractJsonObject(text)) {
          return text
        }
      }
      // Poll Orca reply mailbox every ~2.4s (essential for remote paired-server Bots, fallback for local)
      if (runId && tick % 2 === 0) {
        const reply = await this.pollReplyMailbox(orcaBin, runId)
        if (reply) return reply
      }
      tick += 1
      await new Promise((r) => setTimeout(r, 1200))
    }
    const mins = Math.max(1, Math.round(timeoutMs / 60_000))
    throw new Error(
      `等待 Bot 产出精修提案超时（${mins} 分钟），可在插件设置中调大等待上限或设为 0（不设限制）`
    )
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
    const sandboxMode = job.structuralMode ? 'workspace-write' : 'read-only'
    const { stdout } = await execFileAsync(
      codexBin,
      ['exec', '--sandbox', sandboxMode, '--skip-git-repo-check', promptText],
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
    const rawProposed =
      typeof obj.proposedText === 'string'
        ? obj.proposedText
        : typeof obj.proposed_text === 'string'
          ? obj.proposed_text
          : typeof obj.replacementText === 'string'
            ? obj.replacementText
            : undefined
    if (rawProposed === undefined && !job.structuralMode) {
      throw new Error('返回的提案缺少 proposedText 字段')
    }
    const proposedText = rawProposed ?? ''
    return {
      jobId: job.jobId,
      hunkId: job.hunkId,
      comment: job.comment,
      runner: job.runner,
      structuralMode: job.structuralMode,
      proposedText,
      ...(job.baseTextHash ? { baseTextHash: job.baseTextHash } : {}),
      rationale: typeof obj.rationale === 'string' ? obj.rationale : '已完成精修。',
      warnings: Array.isArray(obj.warnings)
        ? obj.warnings.filter((w): w is string => typeof w === 'string')
        : [],
      createdAt: Date.now()
    }
  }
}

export type OrcaRunCmd = (
  cmd: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number }
) => Promise<{ stdout: string; stderr?: string }>

function extractCliErrorText(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err ?? '')
  const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown }
  return [e.stdout, e.stderr, e.message]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
}

/**
 * Create an official Orca orchestration Run usable as `--run <id> --from run:<id>`
 * from a background plugin worker (where ORCA_TERMINAL_HANDLE is not set).
 *
 * 1. Fast path: try `orca orchestration run-create` directly (succeeds immediately
 *    when Orca already has a live calling terminal).
 * 2. Fallback when Orca reports `no_active_sender_terminal` / `stable_pane_required`:
 *    create a short-lived plugin-owned terminal in the manuscript's workspace (without
 *    stealing focus), anchor the new Run via `--from <handle>`, and immediately close
 *    the temporary terminal in `finally` so zero stray tabs are left behind.
 */
export async function createAnchoredOrchestrationRun(
  runCmd: OrcaRunCmd,
  orcaBin: string,
  objective: string,
  candidatePaths: (string | null | undefined)[] = []
): Promise<{ runId: string | null; error?: string }> {
  const tryCreate = async (fromHandle?: string): Promise<{ runId: string | null; errText?: string }> => {
    const args = ['orchestration', 'run-create', '--objective', objective]
    if (fromHandle) args.push('--from', fromHandle)
    args.push('--json')
    try {
      const { stdout } = await runCmd(orcaBin, args, { timeout: 15_000, maxBuffer: 1024 * 1024 })
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { runId?: string }; error?: { message?: string } }
      if (parsed.ok && parsed.result?.runId) {
        return { runId: parsed.result.runId }
      }
      return { runId: null, errText: parsed.error?.message || stdout }
    } catch (err) {
      return { runId: null, errText: extractCliErrorText(err) }
    }
  }

  const first = await tryCreate()
  if (first.runId) return { runId: first.runId }

  let lastError = first.errText || 'orchestration run-create failed'
  const needsTerminalAnchor = /no_active_sender_terminal|stable_pane_required|calling terminal/i.test(lastError)
  if (!needsTerminalAnchor) {
    return { runId: null, error: lastError.trim().split(/\r?\n/).pop() || lastError }
  }

  const selectors: string[] = []
  const seen = new Set<string>()
  for (const p of candidatePaths) {
    const trimmed = (p ?? '').trim()
    if (!trimmed) continue
    const sel = `path:${trimmed}`
    if (!seen.has(sel)) {
      seen.add(sel)
      selectors.push(sel)
    }
  }

  // Also discover any registered local Orca workspace as fallback when the paper folder
  // was bound directly from disk without being opened as an Orca workspace.
  try {
    const { stdout } = await runCmd(orcaBin, ['worktree', 'list', '--json'], {
      timeout: 8_000,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: { worktrees?: { id?: string; hostId?: string; isArchived?: boolean }[] }
    }
    const localWts = (parsed.result?.worktrees ?? []).filter(
      (w) => w.id && (!w.hostId || w.hostId === 'local') && !w.isArchived
    )
    for (const wt of localWts.slice(0, 2)) {
      const sel = `id:${wt.id}`
      if (!seen.has(sel)) {
        seen.add(sel)
        selectors.push(sel)
      }
    }
  } catch {
    // Non-fatal; rely on candidatePaths
  }

  for (const selector of selectors) {
    let handle = ''
    try {
      const { stdout } = await runCmd(
        orcaBin,
        ['terminal', 'create', '--worktree', selector, '--title', 'LaTeX Revise Studio', '--json'],
        { timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
      const created = JSON.parse(stdout) as {
        ok?: boolean
        result?: { terminal?: { handle?: string; id?: string } }
      }
      handle = created.result?.terminal?.handle || created.result?.terminal?.id || ''
    } catch (err) {
      lastError = extractCliErrorText(err) || lastError
      continue
    }
    if (!handle) continue

    try {
      const anchored = await tryCreate(handle)
      if (anchored.runId) {
        return { runId: anchored.runId }
      }
      if (anchored.errText) lastError = anchored.errText
    } finally {
      try {
        await runCmd(orcaBin, ['terminal', 'close', '--terminal', handle, '--json'], {
          timeout: 10_000,
          maxBuffer: 512 * 1024
        })
      } catch {
        // Best-effort cleanup of ephemeral anchor terminal
      }
    }
  }

  return { runId: null, error: lastError.trim().split(/\r?\n/).pop() || lastError }
}
