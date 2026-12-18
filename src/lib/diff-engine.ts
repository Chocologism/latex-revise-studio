import type { FeedbackMeta, HunkSourceKind, ReviewHunk, WordDiffSegment } from '../types'

export type RawDiffHunk = {
  file: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  oldText: string
  newText: string
  contextBefore: string
  contextAfter: string
  isNewFile?: boolean
  isDeletedFile?: boolean
  isUntracked?: boolean
}

/** Fast deterministic JS hash (FNV-1a x2) safe for both Node worker and browser frame. */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

/** Synthesize a full-file insertion hunk for an untracked text file so it never escapes review. */
export function buildUntrackedFileHunk(file: string, content: string): RawDiffHunk {
  const normalized = content.replace(/\r\n/g, '\n')
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  const lineCount = trimmedTrailing ? trimmedTrailing.split('\n').length : 0
  return {
    file,
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: Math.max(1, lineCount),
    oldText: '',
    newText: trimmedTrailing,
    contextBefore: '',
    contextAfter: '',
    isNewFile: true,
    isUntracked: true
  }
}

/**
 * Parse `git diff --unified=3` output into structured per-hunk edits.
 * Keeps added, modified, and deleted text files with zero omissions.
 */
export function parseUnifiedDiff(rawDiff: string): RawDiffHunk[] {
  const hunks: RawDiffHunk[] = []
  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n')
  let curFile = ''
  let oldFile = ''
  let isNewFile = false
  let isDeletedFile = false
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('diff --git ')) {
      curFile = ''
      oldFile = ''
      isNewFile = false
      isDeletedFile = false
      i += 1
      continue
    }
    if (line.startsWith('--- a/')) {
      oldFile = line.slice(6).trim()
      i += 1
      continue
    }
    if (line.startsWith('--- /dev/null')) {
      isNewFile = true
      i += 1
      continue
    }
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim()
      i += 1
      continue
    }
    if (line.startsWith('+++ /dev/null')) {
      isDeletedFile = true
      curFile = oldFile
      i += 1
      continue
    }
    const headerMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!headerMatch || !curFile) {
      i += 1
      continue
    }

    let oldCursor = Number(headerMatch[1])
    let newCursor = Number(headerMatch[3])
    i += 1

    const body: { kind: ' ' | '-' | '+'; text: string; oldLine: number; newLine: number }[] = []
    while (i < lines.length) {
      const l = lines[i]
      if (l.startsWith('diff --git ') || l.startsWith('@@ ')) break
      if (l.startsWith('\\ No newline at end of file')) {
        i += 1
        continue
      }
      if (l.startsWith(' ')) {
        body.push({ kind: ' ', text: l.slice(1), oldLine: oldCursor, newLine: newCursor })
        oldCursor += 1
        newCursor += 1
      } else if (l.startsWith('-')) {
        body.push({ kind: '-', text: l.slice(1), oldLine: oldCursor, newLine: newCursor })
        oldCursor += 1
      } else if (l.startsWith('+')) {
        body.push({ kind: '+', text: l.slice(1), oldLine: oldCursor, newLine: newCursor })
        newCursor += 1
      } else if (l === '' && i === lines.length - 1) {
        break
      }
      i += 1
    }

    // Split a single @@ chunk into tighter contiguous change clusters separated by >=2 context lines
    let idx = 0
    while (idx < body.length) {
      while (idx < body.length && body[idx].kind === ' ') idx += 1
      if (idx >= body.length) break

      const startIdx = idx
      let endIdx = idx
      while (endIdx < body.length) {
        if (body[endIdx].kind !== ' ') {
          endIdx += 1
          continue
        }
        // Look ahead: if only 1 unchanged line sits between two changes, keep them in one hunk
        if (endIdx + 1 < body.length && body[endIdx + 1].kind !== ' ') {
          endIdx += 1
          continue
        }
        break
      }

      const slice = body.slice(startIdx, endIdx)
      const beforeCtx = body
        .slice(Math.max(0, startIdx - 2), startIdx)
        .filter((x) => x.kind === ' ')
        .map((x) => x.text)
        .join('\n')
      const afterCtx = body
        .slice(endIdx, Math.min(body.length, endIdx + 2))
        .filter((x) => x.kind === ' ')
        .map((x) => x.text)
        .join('\n')

      const oldRows = slice.filter((x) => x.kind !== '+')
      const newRows = slice.filter((x) => x.kind !== '-')
      const oldStart = oldRows.length > 0 ? oldRows[0].oldLine : slice[0].oldLine
      const newStart = newRows.length > 0 ? newRows[0].newLine : slice[0].newLine

      hunks.push({
        file: curFile,
        oldStart,
        oldLines: oldRows.length,
        newStart,
        newLines: newRows.length,
        oldText: oldRows.map((x) => x.text).join('\n'),
        newText: newRows.map((x) => x.text).join('\n'),
        contextBefore: beforeCtx,
        contextAfter: afterCtx,
        ...(isNewFile ? { isNewFile: true } : {}),
        ...(isDeletedFile ? { isDeletedFile: true } : {})
      })

      idx = endIdx
    }
  }

  return hunks
}

/**
 * LaTeX-friendly tokenizer: keeps commands (\command), inline math ($...$), words, punctuation, and whitespace distinct.
 */
export function tokenizeLatex(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  const re = /(\$[^$\n]+\$|\\[a-zA-Z@]+\*?|\s+|[A-Za-z0-9_'-]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_'\u4e00-\u9fff\\$]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    tokens.push(m[0])
  }
  return tokens
}

function mergeSegments(segs: WordDiffSegment[]): WordDiffSegment[] {
  const out: WordDiffSegment[] = []
  for (const s of segs) {
    if (!s.text) continue
    const prev = out[out.length - 1]
    if (prev && prev.kind === s.kind) {
      prev.text += s.text
    } else {
      out.push({ kind: s.kind, text: s.text })
    }
  }
  return out
}

function lcsDiffTokens(a: string[], b: string[]): WordDiffSegment[] {
  // Trim common prefix & suffix first for massive speedup on long academic paragraphs
  let start = 0
  const minLen = Math.min(a.length, b.length)
  while (start < minLen && a[start] === b[start]) start += 1

  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }

  const prefix = start > 0 ? [{ kind: 'equal' as const, text: a.slice(0, start).join('') }] : []
  const suffix =
    endA + 1 < a.length ? [{ kind: 'equal' as const, text: a.slice(endA + 1).join('') }] : []

  const midA = a.slice(start, endA + 1)
  const midB = b.slice(start, endB + 1)

  if (midA.length === 0 && midB.length === 0) return mergeSegments([...prefix, ...suffix])
  if (midA.length === 0) {
    return mergeSegments([...prefix, { kind: 'add', text: midB.join('') }, ...suffix])
  }
  if (midB.length === 0) {
    return mergeSegments([...prefix, { kind: 'del', text: midA.join('') }, ...suffix])
  }

  // Guard O(M*N) memory/CPU on huge blocks: split into line/sentence chunks first if > 650 tokens
  const m = midA.length
  const n = midB.length
  if (m * n > 320_000) {
    return mergeSegments([
      ...prefix,
      { kind: 'del', text: midA.join('') },
      { kind: 'add', text: midB.join('') },
      ...suffix
    ])
  }

  const dp = new Uint32Array((m + 1) * (n + 1))
  const stride = n + 1
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
      } else {
        const down = dp[(i + 1) * stride + j]
        const right = dp[i * stride + (j + 1)]
        dp[i * stride + j] = down >= right ? down : right
      }
    }
  }

  const mid: WordDiffSegment[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      mid.push({ kind: 'equal', text: midA[i] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      mid.push({ kind: 'del', text: midA[i] })
      i += 1
    } else {
      mid.push({ kind: 'add', text: midB[j] })
      j += 1
    }
  }
  while (i < m) {
    mid.push({ kind: 'del', text: midA[i] })
    i += 1
  }
  while (j < n) {
    mid.push({ kind: 'add', text: midB[j] })
    j += 1
  }

  return mergeSegments([...prefix, ...mid, ...suffix])
}

export function computeWordDiff(oldText: string, newText: string): WordDiffSegment[] {
  if (oldText === newText) {
    return oldText ? [{ kind: 'equal', text: oldText }] : []
  }
  if (!oldText) return [{ kind: 'add', text: newText }]
  if (!newText) return [{ kind: 'del', text: oldText }]

  // If multi-line and long, align lines first then run word-level diff on changed line pairs
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  if (oldLines.length > 1 || newLines.length > 1) {
    const aTok = tokenizeLatex(oldText)
    const bTok = tokenizeLatex(newText)
    if (aTok.length * bTok.length <= 320_000) {
      return lcsDiffTokens(aTok, bTok)
    }
    // Line-by-line fallback for massive rewrites
    const lineDiff = lcsDiffTokens(
      oldLines.map((l, idx) => (idx < oldLines.length - 1 ? `${l}\n` : l)),
      newLines.map((l, idx) => (idx < newLines.length - 1 ? `${l}\n` : l))
    )
    const refined: WordDiffSegment[] = []
    for (let k = 0; k < lineDiff.length; k += 1) {
      const cur = lineDiff[k]
      const nxt = lineDiff[k + 1]
      if (cur.kind === 'del' && nxt && nxt.kind === 'add') {
        refined.push(...lcsDiffTokens(tokenizeLatex(cur.text), tokenizeLatex(nxt.text)))
        k += 1
      } else {
        refined.push(cur)
      }
    }
    return mergeSegments(refined)
  }

  return lcsDiffTokens(tokenizeLatex(oldText), tokenizeLatex(newText))
}

export type ParsedChangelog = {
  round: string
  iterationTag: string
  baseCommit: string | null
  draftCommit: string | null
  defaultTexFile: string | null
  decisions: Map<
    string,
    {
      id: string
      tag: string
      detail: string
      defaultHandling: string
      overrideHint: string
    }
  >
  tableItems: {
    id: string
    author: string
    source: string
    status: string
    spanRaw: string
    fileHint: string | null
    lineRanges: { start: number; end: number }[]
    rationale: string
  }[]
  verifyWithAdvisor: string[]
}

export function parseLineRanges(spanRaw: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = []
  const re = /L(\d+)(?:\s*[–—-]\s*L?(\d+))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(spanRaw)) !== null) {
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : start
    if (!Number.isNaN(start) && !Number.isNaN(end)) {
      ranges.push({ start: Math.min(start, end), end: Math.max(start, end) })
    }
  }
  return ranges
}

export function parseChangelogMarkdown(md: string): ParsedChangelog {
  const result: ParsedChangelog = {
    round: 'R1',
    iterationTag: 'R1.1',
    baseCommit: null,
    draftCommit: null,
    defaultTexFile: null,
    decisions: new Map(),
    tableItems: [],
    verifyWithAdvisor: []
  }
  if (!md) return result

  const iterMatch = /# Revision Change Log\s*[—-]\s*(R\d+(?:\.\d+)?)/i.exec(md)
  if (iterMatch) {
    result.iterationTag = iterMatch[1]
    result.round = iterMatch[1].split('.')[0]
  }
  const baseMatch = /\*\*Base Commit(?:\s*\([^)]*\))?\*\*:\s*`([0-9a-f]{7,40})`/i.exec(md)
  if (baseMatch) result.baseCommit = baseMatch[1]
  const draftMatch = /\*\*(?:Draft|Current)\s*(?:Commit|Snapshot)(?:\s*\([^)]*\))?\*\*:\s*`([0-9a-f]{7,40})`/i.exec(md)
  if (draftMatch) result.draftCommit = draftMatch[1]

  // Split by ## headings
  const sections = md.split(/\n(?=##\s)/)
  for (const sec of sections) {
    const firstLine = sec.split('\n')[0] || ''

    // Section 1: Consolidated Decision Digest
    if (/##\s*1\./.test(firstLine) || /Decision Digest/i.test(firstLine)) {
      const blocks = sec.split(/\n(?=\d+\.\s+\*\*`R\d+-C)/)
      for (const blk of blocks.slice(1)) {
        const idMatches = [...blk.matchAll(/`(R\d+-[CA]\d+[a-z]?)`/g)].map((x) => x[1])
        const tagMatch = /\[([^\]]+)\]/.exec(blk.split('\n')[0] || '')
        const detailMatch = /-\s*\*\*(?:冲突\/张力详情|详情)\*\*[:：]\s*(.+)/.exec(blk)
        const defMatch = /-\s*\*\*本轮默认处理\*\*[:：]\s*(.+)/.exec(blk)
        const ovMatch = /-\s*\*\*如需改判\*\*[:：]\s*(.+)/.exec(blk)
        const primaryIds = idMatches.length > 0 ? idMatches.slice(0, 2) : []
        for (const id of primaryIds) {
          const baseId = id.replace(/[a-z]$/, '')
          const entry = {
            id,
            tag: tagMatch ? tagMatch[1].trim() : '待拍板',
            detail: detailMatch ? detailMatch[1].trim() : '',
            defaultHandling: defMatch ? defMatch[1].trim() : '',
            overrideHint: ovMatch ? ovMatch[1].trim() : ''
          }
          result.decisions.set(id, entry)
          if (baseId !== id && !result.decisions.has(baseId)) {
            result.decisions.set(baseId, entry)
          }
        }
      }
    }

    // Section 3: Traceability Table
    if (/##\s*3\./.test(firstLine) || /Traceability Table/i.test(firstLine)) {
      const colFileMatch = /Modified Span\s*\(`([^`]+)`\)/i.exec(sec)
      if (colFileMatch) result.defaultTexFile = colFileMatch[1]

      for (const line of sec.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('|')) continue
        const cells = trimmed
          .slice(1, trimmed.endsWith('|') ? -1 : undefined)
          .split('|')
          .map((c) => c.trim())
        if (cells.length < 6) continue
        const idMatch = /`(R\d+-[CA]\d+[a-z]?)`/.exec(cells[0])
        if (!idMatch) continue
        const fileInSpan = /`([^`]+\.tex)(?::[^`]*)?`/.exec(cells[4])
        result.tableItems.push({
          id: idMatch[1],
          author: cells[1],
          source: cells[2].replace(/`/g, ''),
          status: cells[3].replace(/`/g, ''),
          spanRaw: cells[4],
          fileHint: fileInSpan ? fileInSpan[1] : result.defaultTexFile,
          lineRanges: parseLineRanges(cells[4]),
          rationale: cells[5]
        })
      }
    }

    // Section 5: Follow-up checklist
    if (/##\s*5\./.test(firstLine) || /Verify with (?:Advisor|Collaborator)|Follow-?up/i.test(firstLine)) {
      for (const line of sec.split('\n').slice(1)) {
        const trimmed = line.trim()
        if (trimmed.startsWith('- ')) {
          result.verifyWithAdvisor.push(trimmed.slice(2).trim())
        }
      }
    }
  }

  return result
}

function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  margin = 6
): boolean {
  return aStart <= bEnd + margin && bStart <= aEnd + margin
}

export function attachMetadataToHunks(
  rawHunks: RawDiffHunk[],
  parsed: ParsedChangelog,
  previousHunks?: Map<string, ReviewHunk>
): { hunks: ReviewHunk[]; unmatchedDecisions: FeedbackMeta[] } {
  const matchedDecisionIds = new Set<string>()

  const hunks: ReviewHunk[] = rawHunks.map((raw, idx) => {
    const hunkId = `H${String(idx + 1).padStart(2, '0')}`
    const hStart = raw.newStart
    const hEnd = raw.newStart + Math.max(1, raw.newLines) - 1

    const exactItems = parsed.tableItems.filter((item) => {
      if (item.fileHint && item.fileHint !== raw.file && !raw.file.endsWith(item.fileHint)) {
        return false
      }
      return item.lineRanges.some((r) => rangesOverlap(hStart, hEnd, r.start, r.end, 1))
    })
    const matchedItems =
      exactItems.length > 0
        ? exactItems
        : parsed.tableItems.filter((item) => {
            if (item.fileHint && item.fileHint !== raw.file && !raw.file.endsWith(item.fileHint)) {
              return false
            }
            return item.lineRanges.some((r) => rangesOverlap(hStart, hEnd, r.start, r.end, 6))
          })

    const feedbackItems: FeedbackMeta[] = []
    for (const item of matchedItems) {
      // Collect both exact decision (e.g. R1-C06) and sub-decisions (e.g. R1-C13a, R1-C13b)
      const matchingDecs: {
        id: string
        tag: string
        detail: string
        defaultHandling: string
        overrideHint: string
      }[] = []
      const seenDec = new Set<string>()
      for (const [k, d] of parsed.decisions.entries()) {
        if (k === item.id || d.id === item.id || d.id.replace(/[a-z]$/, '') === item.id) {
          if (!seenDec.has(d.id)) {
            seenDec.add(d.id)
            matchingDecs.push(d)
            matchedDecisionIds.add(d.id)
            matchedDecisionIds.add(k)
          }
        }
      }
      if (matchingDecs.length > 0) matchedDecisionIds.add(item.id)

      const primaryDec = matchingDecs[0]
      const combinedDetail = matchingDecs
        .map((d) => (matchingDecs.length > 1 ? `[${d.id}] ${d.detail}` : d.detail))
        .filter(Boolean)
        .join(' ｜ ')
      const combinedOverride = matchingDecs
        .map((d) => d.overrideHint)
        .filter(Boolean)
        .join('；')
      const verifyNote = parsed.verifyWithAdvisor
        .filter((v) => v.includes(item.id))
        .join('；')
      feedbackItems.push({
        id: item.id,
        author: item.author,
        source: item.source,
        status: item.status,
        rationale: item.rationale,
        needsDecision: matchingDecs.length > 0,
        decisionTag: primaryDec?.tag,
        decisionDetail: combinedDetail || undefined,
        defaultHandling: primaryDec?.defaultHandling,
        overrideHint: combinedOverride || undefined,
        verifyWithAdvisor: verifyNote || undefined
      })
    }

    // Preserve previous user review state; if a previously accepted hunk was edited externally,
    // automatically reopen it as `pending` with `reopenedAfterEdit: true` so no change slips by.
    const contentHash = hashText(`${raw.file}\0${raw.oldText}\0${raw.newText}`)
    const exactPrev = previousHunks?.get(`${raw.file}::${raw.newText}`)
    const idPrev = !exactPrev ? previousHunks?.get(hunkId) : undefined
    const sameFileIdPrev = idPrev && idPrev.file === raw.file ? idPrev : undefined
    let prev = exactPrev ?? sameFileIdPrev
    if (!prev && previousHunks) {
      // Fall back to nearby anchor match in the same file (handles inserted hunks shifting hunkIds)
      for (const cand of previousHunks.values()) {
        if (cand.file !== raw.file) continue
        if (
          (raw.oldLines > 0 && cand.oldLines > 0 && Math.abs(cand.oldStart - raw.oldStart) <= 3) ||
          (raw.contextBefore && cand.contextBefore === raw.contextBefore)
        ) {
          prev = cand
          break
        }
      }
    }

    const contentChangedFromPrev = Boolean(prev && prev.newText !== raw.newText)
    const shouldReopen = Boolean(
      contentChangedFromPrev && (prev?.status === 'accepted' || prev?.status === 'reverted')
    )
    const nextStatus = shouldReopen ? 'pending' : (prev?.status ?? 'pending')
    const reopenedAfterEdit = shouldReopen ? true : (!contentChangedFromPrev ? prev?.reopenedAfterEdit : undefined)
    const sourceKind: HunkSourceKind = raw.isUntracked
      ? 'untracked'
      : feedbackItems.length > 0
        ? 'changelog'
        : 'free-edit'

    return {
      hunkId,
      file: raw.file,
      oldStart: raw.oldStart,
      oldLines: raw.oldLines,
      newStart: raw.newStart,
      newLines: raw.newLines,
      oldText: raw.oldText,
      newText: raw.newText,
      contextBefore: raw.contextBefore,
      contextAfter: raw.contextAfter,
      wordDiff: computeWordDiff(raw.oldText, raw.newText),
      status: nextStatus,
      feedbackItems,
      needsDecision: feedbackItems.some((f) => f.needsDecision),
      draftComment: prev?.draftComment ?? '',
      latestJobId: prev?.latestJobId,
      latestProposal: prev?.latestProposal,
      botChatId: prev?.botChatId,
      botChatBotId: prev?.botChatBotId,
      pdfPageHint: prev?.pdfPageHint,
      sourceKind,
      ...(raw.isNewFile ? { isNewFile: true } : {}),
      ...(raw.isDeletedFile ? { isDeletedFile: true } : {}),
      contentHash,
      ...(reopenedAfterEdit ? { reopenedAfterEdit: true } : {})
    }
  })

  const unmatchedDecisions: FeedbackMeta[] = []
  const seen = new Set<string>()
  for (const [id, dec] of parsed.decisions.entries()) {
    if (seen.has(dec.id) || matchedDecisionIds.has(id) || matchedDecisionIds.has(dec.id)) {
      continue
    }
    seen.add(dec.id)
    const tableItem = parsed.tableItems.find(
      (t) => t.id === dec.id || t.id === dec.id.replace(/[a-z]$/, '')
    )
    unmatchedDecisions.push({
      id: dec.id,
      author: tableItem?.author ?? 'Collaborator',
      source: tableItem?.source ?? 'Decision Digest',
      status: tableItem?.status ?? 'pending',
      rationale: tableItem?.rationale ?? dec.defaultHandling,
      needsDecision: true,
      decisionTag: dec.tag,
      decisionDetail: dec.detail,
      defaultHandling: dec.defaultHandling,
      overrideHint: dec.overrideHint
    })
  }

  return { hunks, unmatchedDecisions }
}

export type HunkPatch = {
  hunkId: string
  expectedText: string
  replacementText: string
  hintLine: number
  contextBefore?: string
  contextAfter?: string
  /** Allow safe bounded anchor resolution when `.tex` drifted via an external commit or edit. */
  allowAnchoredFallback?: boolean
}

function tokenOverlapRatio(a: string, b: string): number {
  const toksA = a.match(/[A-Za-z0-9\\]{3,}/g) ?? []
  const toksB = b.match(/[A-Za-z0-9\\]{3,}/g) ?? []
  if (toksA.length === 0 || toksB.length === 0) return 0
  const setA = new Set(toksA)
  const setB = new Set(toksB)
  let inter = 0
  for (const t of setA) {
    if (setB.has(t)) inter += 1
  }
  return inter / Math.min(setA.size, setB.size)
}

function findAnchoredFallbackSpan(
  normalized: string,
  lineStarts: number[],
  expected: string,
  hintLine: number,
  contextBefore?: string,
  contextAfter?: string
): { startOffset: number; endOffset: number } | null {
  const fileLines = normalized.split('\n')
  const expLines = expected.split('\n')
  const hasTrailingNewline = expected.endsWith('\n')
  const coreExpLines = hasTrailingNewline ? expLines.slice(0, -1) : expLines
  if (coreExpLines.length === 0) return null

  const hintIdx = Math.max(0, Math.min(fileLines.length - 1, hintLine - 1))
  const winStart = Math.max(0, hintIdx - 45)
  const winEnd = Math.min(fileLines.length - 1, hintIdx + coreExpLines.length + 45)

  let firstExpIdx = coreExpLines.findIndex((l) => l.trim().length >= 20)
  if (firstExpIdx === -1) firstExpIdx = coreExpLines.findIndex((l) => l.trim().length >= 10)
  const firstExpTrim = firstExpIdx >= 0 ? coreExpLines[firstExpIdx].trim() : ''

  let lastExpIdx = -1
  for (let i = coreExpLines.length - 1; i >= 0; i -= 1) {
    if (coreExpLines[i].trim().length >= 8) {
      lastExpIdx = i
      break
    }
  }
  const lastExpTrim = lastExpIdx >= 0 ? coreExpLines[lastExpIdx].trim() : ''

  const ctxBeforeLines = (contextBefore ?? '').replace(/\r\n/g, '\n').split('\n')
  let ctxBeforeTrim = ''
  let ctxBeforeTrailingBlanks = 0
  for (let i = ctxBeforeLines.length - 1; i >= 0; i -= 1) {
    const t = ctxBeforeLines[i].trim()
    if (!t) {
      if (!ctxBeforeTrim) ctxBeforeTrailingBlanks += 1
      continue
    }
    if (t.length >= 10) {
      ctxBeforeTrim = t
      break
    }
  }

  const ctxAfterLines = (contextAfter ?? '').replace(/\r\n/g, '\n').split('\n')
  let ctxAfterTrim = ''
  let ctxAfterLeadingBlanks = 0
  for (let i = 0; i < ctxAfterLines.length; i += 1) {
    const t = ctxAfterLines[i].trim()
    if (!t) {
      ctxAfterLeadingBlanks += 1
      continue
    }
    if (t.length >= 10) {
      ctxAfterTrim = t
      break
    }
    break
  }

  // 1. Resolve start line near hintIdx
  let startLineIdx = -1
  if (firstExpTrim) {
    const prefix = firstExpTrim.length >= 60 ? firstExpTrim.slice(0, 60) : ''
    let bestDist = Number.POSITIVE_INFINITY
    for (let i = winStart; i <= winEnd; i += 1) {
      const ft = fileLines[i].trim()
      if (ft === firstExpTrim || (prefix && ft.startsWith(prefix))) {
        const candidateStart = i - firstExpIdx
        if (candidateStart < 0) continue
        const dist = Math.abs(candidateStart - hintIdx)
        if (dist < bestDist) {
          bestDist = dist
          startLineIdx = candidateStart
        }
      }
    }
  }
  if (startLineIdx === -1 && ctxBeforeTrim) {
    const hits: number[] = []
    for (let i = winStart; i <= winEnd; i += 1) {
      if (fileLines[i].trim() === ctxBeforeTrim) hits.push(i)
    }
    if (hits.length === 1) {
      // Advance past contextBefore itself and any blank separator lines that belonged to contextBefore
      let s = hits[0] + 1
      const trailingBlanksInCtx = Math.max(0, ctxBeforeTrailingBlanks - 1)
      s += trailingBlanksInCtx
      if (firstExpIdx === 0) {
        while (s <= winEnd && fileLines[s].trim() === '') s += 1
      }
      if (s <= winEnd) startLineIdx = s
    }
  }
  if (startLineIdx === -1) return null

  // 2. Resolve end line within a bounded span after startLineIdx
  const maxSpanLines = Math.max(coreExpLines.length * 2, coreExpLines.length + 30)
  const searchEndLimit = Math.min(fileLines.length - 1, startLineIdx + maxSpanLines)
  let endLineIdx = -1

  if (ctxAfterTrim) {
    for (let i = startLineIdx + 1; i <= Math.min(fileLines.length - 1, searchEndLimit + 3); i += 1) {
      if (fileLines[i].trim() === ctxAfterTrim) {
        let e = i - 1 - ctxAfterLeadingBlanks
        if (!hasTrailingNewline && coreExpLines[coreExpLines.length - 1].trim() !== '') {
          while (e > startLineIdx && fileLines[e].trim() === '') e -= 1
        }
        if (e >= startLineIdx) {
          endLineIdx = e
        }
        break
      }
    }
  }

  if (endLineIdx === -1 && lastExpTrim) {
    const expectedEnd = startLineIdx + coreExpLines.length - 1
    let bestDist = Number.POSITIVE_INFINITY
    for (let i = startLineIdx; i <= searchEndLimit; i += 1) {
      if (fileLines[i].trim() === lastExpTrim) {
        const candidateEnd = hasTrailingNewline && i + 1 < fileLines.length && fileLines[i + 1] === '' ? i + 1 : i
        const dist = Math.abs(candidateEnd - expectedEnd)
        if (dist < bestDist) {
          bestDist = dist
          endLineIdx = candidateEnd
        }
      }
    }
  }

  if (endLineIdx < startLineIdx || endLineIdx >= fileLines.length) return null

  const startOffset = lineStarts[startLineIdx]
  const endOffset = lineStarts[endLineIdx] + fileLines[endLineIdx].length
  if (endOffset <= startOffset) return null

  const candidateText = normalized.slice(startOffset, endOffset)
  if (tokenOverlapRatio(expected, candidateText) < 0.35) {
    return null
  }
  return { startOffset, endOffset }
}

/**
 * Safely applies one or more text replacements to a `.tex` file in bottom-to-top order.
 * Verifies exact match near `hintLine` (preventing line-drift corruption when multiple parallel
 * proposals land on the exact same `.tex` file).
 */
export function applyHunkPatchesToText(
  fileContent: string,
  patches: HunkPatch[]
): {
  nextContent: string
  applied: string[]
  skipped: { hunkId: string; reason: string }[]
} {
  const newline = fileContent.includes('\r\n') ? '\r\n' : '\n'
  const normalized = fileContent.replace(/\r\n/g, '\n')
  const lineStarts: number[] = [0]
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === '\n') lineStarts.push(i + 1)
  }

  type ResolvedPatch = {
    hunkId: string
    startOffset: number
    endOffset: number
    replacementText: string
  }

  const resolved: ResolvedPatch[] = []
  const skipped: { hunkId: string; reason: string }[] = []

  for (const p of patches) {
    const expected = p.expectedText.replace(/\r\n/g, '\n')
    const replacement = p.replacementText.replace(/\r\n/g, '\n')

    if (!expected) {
      // Pure deletion revert (re-inserting deleted text at hintLine using contextBefore)
      const ctx = (p.contextBefore ?? '').replace(/\r\n/g, '\n')
      if (ctx) {
        const ctxIdx = normalized.indexOf(ctx)
        if (ctxIdx !== -1) {
          const insertPos = ctxIdx + ctx.length
          const prefixNl = normalized[insertPos] === '\n' ? '\n' : ''
          resolved.push({
            hunkId: p.hunkId,
            startOffset: insertPos,
            endOffset: insertPos,
            replacementText: `${prefixNl}${replacement}`
          })
          continue
        }
      }
      skipped.push({ hunkId: p.hunkId, reason: '纯删除块无法精确定位插入上下文，请在源码手动恢复' })
      continue
    }

    // Collect all occurrences of expected text and pick closest to hintLine
    const matches: number[] = []
    let pos = normalized.indexOf(expected)
    while (pos !== -1) {
      matches.push(pos)
      pos = normalized.indexOf(expected, pos + 1)
    }

    if (matches.length === 0) {
      if (p.allowAnchoredFallback) {
        const fallback = findAnchoredFallbackSpan(
          normalized,
          lineStarts,
          expected,
          p.hintLine,
          p.contextBefore,
          p.contextAfter
        )
        if (fallback) {
          resolved.push({
            hunkId: p.hunkId,
            startOffset: fallback.startOffset,
            endOffset: fallback.endOffset,
            replacementText: replacement
          })
          continue
        }
      }
      skipped.push({
        hunkId: p.hunkId,
        reason: '当前 .tex 文件中未找到完全匹配的原文段落（可能已被其他修改变更，请先点顶栏刷新）'
      })
      continue
    }

    const hintIdx = Math.max(0, Math.min(lineStarts.length - 1, p.hintLine - 1))
    const hintOffset = lineStarts[hintIdx] ?? 0
    let bestOffset = matches[0]
    let bestDist = Math.abs(bestOffset - hintOffset)
    for (const m of matches.slice(1)) {
      const dist = Math.abs(m - hintOffset)
      if (dist < bestDist) {
        bestDist = dist
        bestOffset = m
      }
    }

    resolved.push({
      hunkId: p.hunkId,
      startOffset: bestOffset,
      endOffset: bestOffset + expected.length,
      replacementText: replacement
    })
  }

  // Sort bottom-to-top and verify zero overlapping spans
  resolved.sort((a, b) => b.startOffset - a.startOffset)
  let out = normalized
  const applied: string[] = []
  let lastStart = Number.POSITIVE_INFINITY

  for (const r of resolved) {
    if (r.endOffset > lastStart) {
      skipped.push({
        hunkId: r.hunkId,
        reason: '与同一文件内另一条待应用精修存在重叠区间，已跳过以防冲突'
      })
      continue
    }
    out = out.slice(0, r.startOffset) + r.replacementText + out.slice(r.endOffset)
    lastStart = r.startOffset
    applied.push(r.hunkId)
  }

  const finalContent = newline === '\r\n' ? out.replace(/\n/g, '\r\n') : out
  return { nextContent: finalContent, applied, skipped }
}
