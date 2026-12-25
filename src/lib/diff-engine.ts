import type {
  AppliedAiNote,
  FeedbackMeta,
  HunkSourceKind,
  ReviewHunk,
  ReviewImageChange,
  ThreeWayDiffSegment,
  ThreeWayDiffStats,
  WordDiffSegment
} from '../types'

export type RawDiffHunk = {
  file: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  oldText: string
  newText: string
  baseText?: string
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
  const re =
    /(\$\$|\$[^$\n]+\$|\\[a-zA-Z@]+\*?|\\[^a-zA-Z@]|\\|\$|\s+|[A-Za-z0-9_'-]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_'\u4e00-\u9fff\\$]+|[\s\S])/g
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

const NON_SENTENCE_ABBREV_RE =
  /\b(?:Fig|Figs|Eq|Eqs|Tab|Tabs|Sec|Secs|Ch|Ref|Refs|No|Nos|Vol|Dr|Prof|Mr|Mrs|Ms|et\s+al|al|e\.g|i\.e|vs|cf|approx)\.$/i

/**
 * Find the character index of an unescaped LaTeX `%` comment on a single line, or `-1` if none.
 * Respects `\%` escaped literal percents (odd backslash run) vs `\\%` (line-break `\\` + `%` comment),
 * and avoids splitting inside `\url{...}` / `\href{...}` / `\verb` lines unless the whole line starts with `%`.
 */
export function findUnescapedLatexCommentIndex(line: string): number {
  const leadingMatch = /^\s*%/.exec(line)
  if (leadingMatch) {
    return line.indexOf('%')
  }
  if (/\\verb\b/.test(line)) {
    return -1
  }
  const masked = line.replace(
    /\\(?:url|lstinline)\{[^{}]*\}|\\href\{[^{}]*\}\{[^{}]*\}/g,
    (m) => 'X'.repeat(m.length)
  )
  let backslashes = 0
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]
    if (ch === '\\') {
      backslashes += 1
      continue
    }
    if (ch === '%' && backslashes % 2 === 0) {
      return i
    }
    backslashes = 0
  }
  return -1
}

/** True when a line is a pure LaTeX `%` comment line (`^\s*%`, never matching `\%`). */
export function isPureLatexCommentLine(line: string): boolean {
  return /^\s*%/.test(line)
}

/**
 * Visually fold LaTeX `%` comments (pure `%` comment lines + trailing unescaped inline `%` notes)
 * while preserving escaped literal percents like `99\%`. Never mutates underlying disk/OT text.
 */
export function foldLatexCommentLines(text: string): {
  visibleText: string
  foldedCount: number
} {
  if (!text) return { visibleText: '', foldedCount: 0 }
  const lines = text.split('\n')
  const kept: string[] = []
  let foldedCount = 0

  for (const line of lines) {
    if (isPureLatexCommentLine(line)) {
      foldedCount += 1
      continue
    }
    const commentIdx = findUnescapedLatexCommentIndex(line)
    if (commentIdx > 0) {
      foldedCount += 1
      kept.push(line.slice(0, commentIdx).replace(/[ \t]+$/, ''))
    } else {
      kept.push(line)
    }
  }

  return {
    visibleText: kept.join('\n'),
    foldedCount
  }
}

/**
 * Split a long single-line or multi-line LaTeX block into lossless sentence/line units
 * (`splitIntoSentenceUnits(text).join('') === text`) without splitting inside inline `$...$` math
 * or after standard academic abbreviations (`Fig.`, `et al.`, `e.g.`, `Eq.`).
 */
export function splitIntoSentenceUnits(text: string): string[] {
  if (!text) return []
  const units: string[] = []
  let start = 0
  let inInlineMath = false
  let backslashes = 0

  const flushThrough = (endExclusive: number) => {
    if (endExclusive > start) {
      units.push(text.slice(start, endExclusive))
      start = endExclusive
    }
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n') {
      inInlineMath = false
      backslashes = 0
      flushThrough(i + 1)
      i += 1
      continue
    }
    if (ch === '\\') {
      // Explicit LaTeX line break `\\` outside math
      if (!inInlineMath && backslashes % 2 === 0 && text[i + 1] === '\\') {
        let j = i + 2
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1
        flushThrough(j)
        i = j
        backslashes = 0
        continue
      }
      backslashes += 1
      i += 1
      continue
    }
    if (ch === '$' && backslashes % 2 === 0) {
      if (text[i + 1] === '$') {
        i += 2
        backslashes = 0
        continue
      }
      inInlineMath = !inInlineMath
      backslashes = 0
      i += 1
      continue
    }
    backslashes = 0

    if (!inInlineMath) {
      // CJK sentence boundaries (`。！？；`)
      if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
        let j = i + 1
        while (j < text.length && (text[j] === '”' || text[j] === '’' || text[j] === ')' || text[j] === '）')) {
          j += 1
        }
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1
        flushThrough(j)
        i = j
        continue
      }
      // Western sentence boundaries (`. ! ? ;` followed by whitespace)
      if (ch === '.' || ch === '!' || ch === '?' || ch === ';') {
        let j = i + 1
        while (j < text.length && (text[j] === '"' || text[j] === "'" || text[j] === ')' || text[j] === ']')) {
          j += 1
        }
        if (j < text.length && (text[j] === ' ' || text[j] === '\t')) {
          const candidatePrefix = text.slice(start, i + 1)
          if (ch !== '.' || !NON_SENTENCE_ABBREV_RE.test(candidatePrefix)) {
            while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1
            flushThrough(j)
            i = j
            continue
          }
        }
      }
    }
    i += 1
  }

  flushThrough(text.length)
  return units
}

/** Secondary clause splitter for extreme single sentences (>580 tokens without sentence punctuation). */
function splitIntoClauseUnits(text: string): string[] {
  if (!text) return []
  const parts = text.match(/[^,，&]+(?:[,，&]+\s*|$)/g)
  if (!parts || parts.join('') !== text) return [text]
  return parts
}

const MAX_TOKEN_DP_CELLS = 360_000

function lcsDiffTokensCore(
  a: string[],
  b: string[],
  depth = 0
): { segments: WordDiffSegment[]; subAligned: boolean } {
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

  if (midA.length === 0 && midB.length === 0) {
    return { segments: mergeSegments([...prefix, ...suffix]), subAligned: false }
  }
  if (midA.length === 0) {
    return {
      segments: mergeSegments([...prefix, { kind: 'add', text: midB.join('') }, ...suffix]),
      subAligned: false
    }
  }
  if (midB.length === 0) {
    return {
      segments: mergeSegments([...prefix, { kind: 'del', text: midA.join('') }, ...suffix]),
      subAligned: false
    }
  }

  const m = midA.length
  const n = midB.length
  if (m * n > MAX_TOKEN_DP_CELLS) {
    // Two-tier sub-alignment: align sentences first (depth 0), then clauses (depth 1), then run word diff per pair!
    if (depth < 2) {
      const rawA = midA.join('')
      const rawB = midB.join('')
      const unitsA = depth === 0 ? splitIntoSentenceUnits(rawA) : splitIntoClauseUnits(rawA)
      const unitsB = depth === 0 ? splitIntoSentenceUnits(rawB) : splitIntoClauseUnits(rawB)
      if ((unitsA.length > 1 || unitsB.length > 1) && unitsA.length * unitsB.length <= MAX_TOKEN_DP_CELLS) {
        const coarse = lcsDiffTokensCore(unitsA, unitsB, 2).segments
        const refined: WordDiffSegment[] = [...prefix]
        for (let k = 0; k < coarse.length; k += 1) {
          const cur = coarse[k]
          const nxt = coarse[k + 1]
          if (cur.kind === 'del' && nxt && nxt.kind === 'add') {
            const sub = lcsDiffTokensCore(tokenizeLatex(cur.text), tokenizeLatex(nxt.text), depth + 1)
            refined.push(...sub.segments)
            k += 1
          } else {
            refined.push(cur)
          }
        }
        refined.push(...suffix)
        return { segments: mergeSegments(refined), subAligned: true }
      }
    }
    return {
      segments: mergeSegments([
        ...prefix,
        { kind: 'del', text: midA.join('') },
        { kind: 'add', text: midB.join('') },
        ...suffix
      ]),
      subAligned: false
    }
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

  return { segments: mergeSegments([...prefix, ...mid, ...suffix]), subAligned: false }
}

export function computeWordDiffWithMeta(
  oldText: string,
  newText: string
): { segments: WordDiffSegment[]; sentenceAligned: boolean } {
  if (oldText === newText) {
    return { segments: oldText ? [{ kind: 'equal', text: oldText }] : [], sentenceAligned: false }
  }
  if (!oldText) return { segments: [{ kind: 'add', text: newText }], sentenceAligned: false }
  if (!newText) return { segments: [{ kind: 'del', text: oldText }], sentenceAligned: false }

  const res = lcsDiffTokensCore(tokenizeLatex(oldText), tokenizeLatex(newText), 0)
  return { segments: res.segments, sentenceAligned: res.subAligned }
}

type BaseEditSpan = {
  bStart: number
  bEnd: number
  repText: string
}

function extractEditsFromBaseDiff(segs: WordDiffSegment[]): BaseEditSpan[] {
  const edits: BaseEditSpan[] = []
  let bPos = 0
  let i = 0
  while (i < segs.length) {
    const s = segs[i]
    if (s.kind === 'equal') {
      bPos += s.text.length
      i += 1
      continue
    }
    const bStart = bPos
    let delLen = 0
    let repText = ''
    while (i < segs.length && segs[i].kind !== 'equal') {
      if (segs[i].kind === 'del') {
        delLen += segs[i].text.length
      } else {
        repText += segs[i].text
      }
      i += 1
    }
    bPos += delLen
    edits.push({ bStart, bEnd: bPos, repText })
  }
  return edits
}

function applySubsetEditsToBaseSlice(
  baseText: string,
  sliceStart: number,
  sliceEnd: number,
  subset: BaseEditSpan[]
): string {
  let out = ''
  let cur = sliceStart
  for (const e of subset) {
    if (e.bStart > cur) {
      out += baseText.slice(cur, e.bStart)
    }
    out += e.repText
    cur = e.bEnd
  }
  if (cur < sliceEnd) {
    out += baseText.slice(cur, sliceEnd)
  }
  return out
}

/**
 * Exact sentence/token-level 3-way diff (`diff3(baseText, cloudText, localText)`).
 * Distinguishes:
 * - `'cloud-edit'` (`local === base && cloud !== base`): online collaborator newly wrote or modified text while local left it untouched (NEVER mistaken for a local deletion!)
 * - `'local-edit'` (`cloud === base && local !== base`): local author / AI Bot modified text based on baseline while cloud left it untouched
 * - `'conflict'` (`cloud !== base && local !== base && cloud !== local`): both sides modified the exact same baseline span differently
 * - `'equal'`: identical in cloud and local
 *
 * Mathematically guarantees lossless byte-for-byte reconstruction of all 3 texts.
 */
export function computeThreeWayDiff(
  baseText: string,
  cloudText: string,
  localText: string
): { segments: ThreeWayDiffSegment[]; stats: ThreeWayDiffStats } {
  if (cloudText === localText) {
    return {
      segments: cloudText
        ? [{ kind: 'equal', baseText, cloudText, localText }]
        : [],
      stats: { cloudOnlyCount: 0, localOnlyCount: 0, trueConflictCount: 0 }
    }
  }

  const editsBC = extractEditsFromBaseDiff(computeWordDiffWithMeta(baseText, cloudText).segments)
  const editsBL = extractEditsFromBaseDiff(computeWordDiffWithMeta(baseText, localText).segments)

  const rawSegs: ThreeWayDiffSegment[] = []
  let i = 0
  let j = 0
  let bCursor = 0

  while (i < editsBC.length || j < editsBL.length) {
    const nextBC = i < editsBC.length ? editsBC[i] : null
    const nextBL = j < editsBL.length ? editsBL[j] : null

    let clusterStart: number
    let clusterEnd: number
    const clusterBC: BaseEditSpan[] = []
    const clusterBL: BaseEditSpan[] = []

    if (nextBC && (!nextBL || nextBC.bStart <= nextBL.bStart)) {
      clusterStart = nextBC.bStart
      clusterEnd = nextBC.bEnd
      clusterBC.push(nextBC)
      i += 1
    } else {
      clusterStart = nextBL!.bStart
      clusterEnd = nextBL!.bEnd
      clusterBL.push(nextBL!)
      j += 1
    }

    // Absorb any overlapping or directly adjacent edits from either side into one closed cluster
    let grew = true
    while (grew) {
      grew = false
      while (i < editsBC.length && editsBC[i].bStart <= clusterEnd) {
        clusterEnd = Math.max(clusterEnd, editsBC[i].bEnd)
        clusterBC.push(editsBC[i])
        i += 1
        grew = true
      }
      while (j < editsBL.length && editsBL[j].bStart <= clusterEnd) {
        clusterEnd = Math.max(clusterEnd, editsBL[j].bEnd)
        clusterBL.push(editsBL[j])
        j += 1
        grew = true
      }
    }

    if (clusterStart > bCursor) {
      const eq = baseText.slice(bCursor, clusterStart)
      rawSegs.push({ kind: 'equal', baseText: eq, cloudText: eq, localText: eq })
    }

    const bSub = baseText.slice(clusterStart, clusterEnd)
    const cRep = applySubsetEditsToBaseSlice(baseText, clusterStart, clusterEnd, clusterBC)
    const lRep = applySubsetEditsToBaseSlice(baseText, clusterStart, clusterEnd, clusterBL)

    if (cRep === lRep) {
      if (cRep.length > 0 || bSub.length > 0) {
        rawSegs.push({ kind: 'equal', baseText: bSub, cloudText: cRep, localText: lRep })
      }
    } else if (lRep === bSub) {
      rawSegs.push({ kind: 'cloud-edit', baseText: bSub, cloudText: cRep, localText: lRep })
    } else if (cRep === bSub) {
      rawSegs.push({ kind: 'local-edit', baseText: bSub, cloudText: cRep, localText: lRep })
    } else {
      rawSegs.push({ kind: 'conflict', baseText: bSub, cloudText: cRep, localText: lRep })
    }

    bCursor = clusterEnd
  }

  if (bCursor < baseText.length) {
    const tail = baseText.slice(bCursor)
    rawSegs.push({ kind: 'equal', baseText: tail, cloudText: tail, localText: tail })
  }

  // Coalesce adjacent segments of identical kind (including across pure-whitespace 'equal' bridges
  // so multi-word replacements render as one clean continuous phrase rather than word-by-word fragments)
  const merged: ThreeWayDiffSegment[] = []
  for (const seg of rawSegs) {
    if (!seg.baseText && !seg.cloudText && !seg.localText) continue
    const prev = merged[merged.length - 1]
    if (prev && prev.kind === seg.kind) {
      prev.baseText += seg.baseText
      prev.cloudText += seg.cloudText
      prev.localText += seg.localText
      continue
    }
    const prev2 = merged[merged.length - 2]
    if (
      prev &&
      prev.kind === 'equal' &&
      prev.cloudText.trim().length === 0 &&
      !prev.cloudText.includes('\n') &&
      prev2 &&
      prev2.kind === seg.kind &&
      seg.kind !== 'equal'
    ) {
      prev2.baseText += prev.baseText + seg.baseText
      prev2.cloudText += prev.cloudText + seg.cloudText
      prev2.localText += prev.localText + seg.localText
      merged.pop()
      continue
    }
    merged.push({ ...seg })
  }

  let cloudOnlyCount = 0
  let localOnlyCount = 0
  let trueConflictCount = 0
  for (const seg of merged) {
    const hasSubstance =
      Boolean(seg.baseText.trim() || seg.cloudText.trim() || seg.localText.trim())
    if (seg.kind === 'cloud-edit' && hasSubstance) cloudOnlyCount += 1
    else if (seg.kind === 'local-edit' && hasSubstance) localOnlyCount += 1
    else if (seg.kind === 'conflict' && hasSubstance) trueConflictCount += 1
  }

  return {
    segments: merged,
    stats: { cloudOnlyCount, localOnlyCount, trueConflictCount }
  }
}

/**
 * Losslessly merge ONLY non-conflicting online collaborator edits (`'cloud-edit'`, where `local === base`)
 * within a co-edited paragraph into `nextLocalText` and advance `nextBaseText` on those spans,
 * while leaving all `'local-edit'` and `'conflict'` spans 100% untouched.
 */
export function mergeNonConflictingCloudIntoLocal(
  baseText: string,
  cloudText: string,
  localText: string
): {
  nextBaseText: string
  nextLocalText: string
  absorbedCount: number
  remainingConflicts: number
  remainingLocalEdits: number
} {
  const { segments } = computeThreeWayDiff(baseText, cloudText, localText)
  let nextBaseText = ''
  let nextLocalText = ''
  let absorbedCount = 0
  let remainingConflicts = 0
  let remainingLocalEdits = 0

  for (const seg of segments) {
    if (seg.kind === 'equal') {
      nextBaseText += seg.cloudText
      nextLocalText += seg.localText
    } else if (seg.kind === 'cloud-edit') {
      nextBaseText += seg.cloudText
      nextLocalText += seg.cloudText
      if (seg.cloudText.trim() || seg.baseText.trim()) absorbedCount += 1
    } else if (seg.kind === 'local-edit') {
      nextBaseText += seg.baseText
      nextLocalText += seg.localText
      if (seg.localText.trim() || seg.baseText.trim()) remainingLocalEdits += 1
    } else {
      nextBaseText += seg.baseText
      nextLocalText += seg.localText
      if (seg.cloudText.trim() || seg.localText.trim() || seg.baseText.trim()) {
        remainingConflicts += 1
      }
    }
  }

  return {
    nextBaseText,
    nextLocalText,
    absorbedCount,
    remainingConflicts,
    remainingLocalEdits
  }
}

export type AlignedManuscriptRow = {
  index: number
  changed: boolean
  leftText: string
  rightText: string
  /** Synced 3-way baseline text for this row when `baseText` is passed to `alignFullManuscriptParagraphs` */
  baseText?: string
  leftStartLine: number
  leftEndLine: number
  rightStartLine: number
  rightEndLine: number
}

const PURE_PARA_BOUNDARY_RE =
  /^\s*\\(?:chapter|section|subsection|subsubsection|paragraph|subparagraph|item(?![a-zA-Z@])|(?:begin|end)\{(?:figure|table|equation|align|eqnarray|gather|multline|abstract|itemize|enumerate)\*?\})(?![a-zA-Z@])/

function splitManuscriptParagraphs(text: string): string[] {
  if (!text) return []
  const norm = text.replace(/\r\n/g, '\n')
  const lines = norm.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const blocks: string[] = []
  let cur = ''
  let prevBlank = false
  for (const ln of lines) {
    const isBlank = ln.trim().length === 0
    const isStruct = !isBlank && PURE_PARA_BOUNDARY_RE.test(ln)
    if (isStruct) {
      if (cur.length > 0) {
        blocks.push(cur)
        cur = ''
      }
      blocks.push(ln)
      prevBlank = false
      continue
    }
    if (cur.length > 0 && prevBlank && !isBlank) {
      blocks.push(cur)
      cur = ln
    } else {
      cur += ln
    }
    prevBlank = isBlank
  }
  if (cur.length > 0) blocks.push(cur)
  return blocks
}

function lineSpanOfBlock(block: string, startLine: number): { endLine: number; nextLine: number } {
  if (!block) return { endLine: startLine, nextLine: startLine }
  let nl = 0
  for (let i = 0; i < block.length; i += 1) {
    if (block.charCodeAt(i) === 10) nl += 1
  }
  const hasTrailingNl = block.endsWith('\n')
  const lineCount = hasTrailingNl ? Math.max(1, nl) : nl + 1
  return {
    endLine: startLine + lineCount - 1,
    nextLine: startLine + lineCount
  }
}

function lcsBlockAnchors(aBlocks: string[], bBlocks: string[]): Array<[number, number]> {
  const hL = aBlocks.map((b) => hashText(b))
  const hR = bBlocks.map((b) => hashText(b))

  let pre = 0
  while (pre < hL.length && pre < hR.length && hL[pre] === hR[pre]) pre += 1
  let sufL = hL.length - 1
  let sufR = hR.length - 1
  while (sufL >= pre && sufR >= pre && hL[sufL] === hR[sufR]) {
    sufL -= 1
    sufR -= 1
  }

  const anchors: Array<[number, number]> = []
  for (let i = 0; i < pre; i += 1) anchors.push([i, i])

  const mL = sufL - pre + 1
  const mR = sufR - pre + 1
  if (mL > 0 && mR > 0) {
    if (mL * mR <= 250_000) {
      const dp = new Int32Array((mL + 1) * (mR + 1))
      const stride = mR + 1
      for (let i = mL - 1; i >= 0; i -= 1) {
        for (let j = mR - 1; j >= 0; j -= 1) {
          if (hL[pre + i] === hR[pre + j]) {
            dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
          } else {
            const d = dp[(i + 1) * stride + j]
            const r = dp[i * stride + (j + 1)]
            dp[i * stride + j] = d >= r ? d : r
          }
        }
      }
      let i = 0
      let j = 0
      while (i < mL && j < mR) {
        if (hL[pre + i] === hR[pre + j]) {
          anchors.push([pre + i, pre + j])
          i += 1
          j += 1
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
          i += 1
        } else {
          j += 1
        }
      }
    }
  }
  const tail = hL.length - 1 - sufL
  for (let k = 1; k <= tail; k += 1) anchors.push([sufL + k, sufR + k])
  return anchors
}

/**
 * Browser-safe paragraph alignment between Left (Live Cloud / Milestone M) and Right (Local Draft / M+1)
 * for Full Dual-Column Manuscript View.
 * When `baseText` (the synced 3-way anchor) is supplied, performs true 3-way paragraph alignment so every
 * changed row receives its exact `baseText` — even when online collaborators split, insert, or comment-out
 * multiple paragraphs or when an adjacent whitespace hunk sits right next to a co-edited paragraph.
 */
export function alignFullManuscriptParagraphs(
  leftText: string,
  rightText: string,
  baseText?: string
): AlignedManuscriptRow[] {
  const leftBlocks = splitManuscriptParagraphs(leftText)
  const rightBlocks = splitManuscriptParagraphs(rightText)

  const rows: AlignedManuscriptRow[] = []
  let curLineL = 1
  let curLineR = 1

  const pushRow = (lStr: string, rStr: string, changed: boolean, bStr?: string) => {
    if (!lStr && !rStr) return
    const spanL = lineSpanOfBlock(lStr, curLineL)
    const spanR = lineSpanOfBlock(rStr, curLineR)
    rows.push({
      index: rows.length,
      changed,
      leftText: lStr.replace(/\n$/, ''),
      rightText: rStr.replace(/\n$/, ''),
      ...(bStr !== undefined ? { baseText: bStr.replace(/\n$/, '') } : {}),
      leftStartLine: curLineL,
      leftEndLine: spanL.endLine,
      rightStartLine: curLineR,
      rightEndLine: spanR.endLine
    })
    curLineL = spanL.nextLine
    curLineR = spanR.nextLine
  }

  if (baseText !== undefined) {
    const baseBlocks = splitManuscriptParagraphs(baseText)
    const anchorsBL = lcsBlockAnchors(baseBlocks, leftBlocks)
    const anchorsBR = lcsBlockAnchors(baseBlocks, rightBlocks)
    const mapBL = new Map<number, number>()
    for (const [ib, il] of anchorsBL) mapBL.set(ib, il)

    const triples: Array<[number, number, number]> = []
    let lastL = -1
    let lastR = -1
    for (const [ib, ir] of anchorsBR) {
      const il = mapBL.get(ib)
      if (il !== undefined && il > lastL && ir > lastR) {
        triples.push([ib, il, ir])
        lastL = il
        lastR = ir
      }
    }
    triples.push([baseBlocks.length, leftBlocks.length, rightBlocks.length])

    let pB = 0
    let pL = 0
    let pR = 0
    for (const [aB, aL, aR] of triples) {
      const gapB = baseBlocks.slice(pB, aB)
      const gapL = leftBlocks.slice(pL, aL)
      const gapR = rightBlocks.slice(pR, aR)

      if (gapB.length > 0 || gapL.length > 0 || gapR.length > 0) {
        if (gapB.length === gapL.length && gapL.length === gapR.length) {
          for (let k = 0; k < gapL.length; k += 1) {
            pushRow(gapL[k], gapR[k], gapL[k] !== gapR[k], gapB[k])
          }
        } else {
          const joinedB = gapB.join('')
          const joinedL = gapL.join('')
          const joinedR = gapR.join('')
          if (joinedL === joinedR && gapL.length === gapR.length) {
            for (let k = 0; k < gapL.length; k += 1) {
              pushRow(gapL[k], gapR[k], false, gapL[k])
            }
          } else {
            pushRow(joinedL, joinedR, joinedL !== joinedR, joinedB)
          }
        }
      }

      if (aB < baseBlocks.length) {
        pushRow(leftBlocks[aL], rightBlocks[aR], false, baseBlocks[aB])
      }
      pB = aB + 1
      pL = aL + 1
      pR = aR + 1
    }
    return rows
  }

  const anchors = lcsBlockAnchors(leftBlocks, rightBlocks)
  anchors.push([leftBlocks.length, rightBlocks.length])

  let pL = 0
  let pR = 0
  for (const [aL, aR] of anchors) {
    const gapL = leftBlocks.slice(pL, aL)
    const gapR = rightBlocks.slice(pR, aR)
    if (gapL.length > 0 || gapR.length > 0) {
      const pairCount = Math.max(gapL.length, gapR.length)
      for (let k = 0; k < pairCount; k += 1) {
        const lBlk = gapL[k] ?? ''
        const rBlk = gapR[k] ?? ''
        pushRow(lBlk, rBlk, lBlk !== rBlk)
      }
    }
    if (aL < leftBlocks.length) {
      pushRow(leftBlocks[aL], rightBlocks[aR], false)
    }
    pL = aL + 1
    pR = aR + 1
  }

  return rows
}

export function computeWordDiff(oldText: string, newText: string): WordDiffSegment[] {
  return computeWordDiffWithMeta(oldText, newText).segments
}

export type ParsedDecisionEntry = {
  id: string
  tag: string
  detail: string
  defaultHandling: string
  overrideHint: string
}

export type ParsedTableItem = {
  id: string
  author: string
  source: string
  status: string
  spanRaw: string
  fileHint: string | null
  imageHints?: string[]
  lineRanges: { start: number; end: number }[]
  rationale: string
  origin?: 'changelog' | 'changelog-delta'
  iterationTag?: string
}

export type ParsedChangelog = {
  round: string
  iterationTag: string
  baseCommit: string | null
  draftCommit: string | null
  defaultTexFile: string | null
  decisions: Map<string, ParsedDecisionEntry>
  /** All historical decision entries across passes (retained for reference even after closure) */
  historicalDecisions?: Map<string, ParsedDecisionEntry>
  hasDecisionSection?: boolean
  decisionsAllClosed?: boolean
  openDecisionIds?: Set<string>
  tableItems: ParsedTableItem[]
  deltaItems?: ParsedTableItem[]
  verifyWithAdvisor: string[]
}

export type GitCommitMeta = {
  sha: string
  shortSha: string
  subject: string
  body: string
  author: string
  date: string
  timestamp: number
}

export type DiffProvenanceMap = {
  commitsByHunkKey: Map<string, GitCommitMeta[]>
  uncommittedHunkKeys: Set<string>
  commitsByImageFile: Map<string, GitCommitMeta[]>
  uncommittedImageFiles: Set<string>
  latestChangelogTimestamp?: number | null
  /** Fallback previous-commit text for legacy reopened hunks without stored acceptedText */
  priorRevisionByHunkKey?: Map<string, { text: string; label: string }>
}

const IMAGE_PATH_RE = /([A-Za-z0-9_./-]+\.(?:pdf|png|jpe?g|svg|eps|webp|gif))/gi
const TEX_PATH_RE = /([A-Za-z0-9_./-]+\.(?:tex|bib|sty|cls|bst|tikz|ltx|dtx))/gi

function extractFileAndImageHints(
  raw: string,
  fallbackTexFile: string | null
): { fileHint: string | null; imageHints: string[] } {
  const imageSet = new Set<string>()
  let m: RegExpExecArray | null
  IMAGE_PATH_RE.lastIndex = 0
  while ((m = IMAGE_PATH_RE.exec(raw)) !== null) {
    imageSet.add(m[1].replace(/\\/g, '/').replace(/^\.\//, ''))
  }
  let fileHint: string | null = null
  TEX_PATH_RE.lastIndex = 0
  const texMatch = TEX_PATH_RE.exec(raw)
  if (texMatch) {
    fileHint = texMatch[1].replace(/\\/g, '/').replace(/^\.\//, '')
  } else {
    fileHint = fallbackTexFile
  }
  return { fileHint, imageHints: [...imageSet] }
}

export function parseLineRanges(
  spanRaw: string,
  allowBareNumbers = false
): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = []
  const seen = new Set<string>()
  const push = (a: number, b: number) => {
    if (Number.isNaN(a) || Number.isNaN(b) || a <= 0 || b <= 0) return
    const start = Math.min(a, b)
    const end = Math.max(a, b)
    const key = `${start}-${end}`
    if (!seen.has(key)) {
      seen.add(key)
      ranges.push({ start, end })
    }
  }

  // Pattern 1: L302, L307–313, L522-L525
  const reL = /\bL(\d+)(?:\s*[–—-]\s*L?(\d+))?/g
  let m: RegExpExecArray | null
  while ((m = reL.exec(spanRaw)) !== null) {
    push(Number(m[1]), m[2] ? Number(m[2]) : Number(m[1]))
  }

  // Pattern 2: file.tex:42 or file.tex:42-55
  const reColon = /\.(?:tex|bib|sty|cls|tikz|ltx):(\d+)(?:\s*[–—-]\s*(\d+))?/gi
  while ((m = reColon.exec(spanRaw)) !== null) {
    push(Number(m[1]), m[2] ? Number(m[2]) : Number(m[1]))
  }

  // Pattern 3: line 42, lines 42-55
  const reWord = /\blines?\s+(\d+)(?:\s*[–—-]\s*(\d+))?/gi
  while ((m = reWord.exec(spanRaw)) !== null) {
    push(Number(m[1]), m[2] ? Number(m[2]) : Number(m[1]))
  }

  // Pattern 4: bare numeric ranges like "42-55" or "42, 88" in a dedicated line column
  if (allowBareNumbers && ranges.length === 0) {
    const cleaned = spanRaw.replace(/`/g, '').trim()
    if (/^\d+(?:\s*[–—-]\s*\d+)?(?:\s*[,;]\s*\d+(?:\s*[–—-]\s*\d+)?)*$/.test(cleaned)) {
      const reBare = /(\d+)(?:\s*[–—-]\s*(\d+))?/g
      while ((m = reBare.exec(cleaned)) !== null) {
        push(Number(m[1]), m[2] ? Number(m[2]) : Number(m[1]))
      }
    }
  }

  return ranges
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim()
  const inner = trimmed.slice(trimmed.startsWith('|') ? 1 : 0, trimmed.endsWith('|') ? -1 : undefined)
  return inner.split('|').map((c) => c.trim())
}

function isMarkdownTableSep(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = splitMarkdownRow(trimmed)
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function extractMarkdownTables(text: string): { headers: string[]; rows: string[][] }[] {
  const lines = text.split('\n')
  const tables: { headers: string[]; rows: string[][] }[] = []
  let i = 0
  while (i < lines.length - 1) {
    const cur = lines[i].trim()
    const next = lines[i + 1]?.trim() ?? ''
    if (cur.includes('|') && isMarkdownTableSep(next)) {
      const headers = splitMarkdownRow(cur)
      const rows: string[][] = []
      i += 2
      while (i < lines.length) {
        const rowLine = lines[i].trim()
        if (!rowLine || !rowLine.includes('|')) break
        rows.push(splitMarkdownRow(rowLine))
        i += 1
      }
      if (headers.length >= 2 && rows.length > 0) {
        tables.push({ headers, rows })
      }
      continue
    }
    i += 1
  }
  return tables
}

function extractIdToken(cell: string): string | null {
  const cleaned = cell.replace(/\*\*/g, '').trim()
  // Prefer structured review IDs like R1-C01, R1-C13a, C01, REV-1, F01, #12
  const structured =
    /`((?:R\d+-[A-Za-z]\d+[a-z]?|[A-Za-z]{1,6}[-_.]?\d+[a-z]?|#\d+))`/.exec(cleaned) ||
    /\b(R\d+-[A-Za-z]\d+[a-z]?)\b/.exec(cleaned) ||
    /^`([^`\s]{1,24})`$/.exec(cleaned) ||
    /^([A-Za-z][A-Za-z0-9._-]{0,20}|#\d+)$/.exec(cleaned)
  return structured ? structured[1].trim() : null
}

function extractAllIdsFromText(text: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const re = /`(R\d+-[A-Za-z]\d+[a-z]?|[A-Za-z]{1,6}[-_]\d+[a-z]?|C\d+[a-z]?|#\d+)`/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1])
      ids.push(m[1])
    }
  }
  return ids
}

function inferIterationFromFilename(filename?: string): string | null {
  if (!filename) return null
  const base = filename.replace(/^.*[\\/]/, '')
  const m = /\b(R\d+(?:\.\d+)?|v\d+(?:\.\d+)?)\b/i.exec(base)
  return m ? m[1] : null
}

export function naturalCompareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

export function parseChangelogMarkdown(md: string, hintFilename?: string): ParsedChangelog {
  const inferredIter = inferIterationFromFilename(hintFilename)
  const result: ParsedChangelog = {
    round: inferredIter ? inferredIter.split('.')[0] : 'R1',
    iterationTag: inferredIter || 'R1.1',
    baseCommit: null,
    draftCommit: null,
    defaultTexFile: null,
    decisions: new Map(),
    hasDecisionSection: false,
    decisionsAllClosed: false,
    openDecisionIds: new Set(),
    tableItems: [],
    deltaItems: [],
    verifyWithAdvisor: []
  }
  if (!md) return result

  const iterMatch =
    /#\s*(?:Revision\s*)?Change\s*Log\s*[—–-]\s*([A-Za-z0-9._-]+)/i.exec(md) ||
    /\*\*Round\s*\/\s*Iteration\*\*:\s*`([^`]+)`/i.exec(md)
  if (iterMatch) {
    result.iterationTag = iterMatch[1].trim()
    result.round = result.iterationTag.split('.')[0]
  }
  const baseMatch = /\*\*Base\s*Commit(?:\s*\([^)]*\))?\*\*:\s*`([0-9a-f]{7,40})`/i.exec(md)
  if (baseMatch) result.baseCommit = baseMatch[1]
  const draftMatch =
    /\*\*(?:Draft|Current|Final)\s*(?:Commit|Snapshot)(?:\s*\([^)]*\))?\*\*:\s*`([0-9a-f]{7,40})`/i.exec(md)
  if (draftMatch) result.draftCommit = draftMatch[1]

  // Split by ## headings (also handle files with no ## headings by keeping whole text)
  const sections = md.split(/\n(?=##\s)/)
  for (const sec of sections) {
    const firstLine = sec.split('\n')[0] || ''

    // Decision Digest / Open Decisions section
    if (
      /##\s*1\./.test(firstLine) ||
      /Decision\s*Digest|Open\s*Decisions?|Pending\s*Decisions?|待拍板|集中待拍板/i.test(firstLine)
    ) {
      result.hasDecisionSection = true
      if (
        /本轮无新增争议项|无新增争议|全部闭环|no\s+new\s+(?:conflicts|decisions|disputes)|no\s+open\s+decisions|all\s+(?:items|decisions)\s+(?:resolved|closed)/i.test(
          sec
        )
      ) {
        result.decisionsAllClosed = true
      }

      // Rich numbered or top-level bullet decision blocks (never split indented sub-bullets like `   - **详情**`)
      const blocks = sec.split(/\n(?=(?: {0,2}\d+\.\s+|-\s+)\*\*)/)
      for (const blk of blocks.slice(1)) {
        const headerLine = blk.split('\n')[0] || ''
        const idMatches = extractAllIdsFromText(headerLine)
        // Capture optional advisor/collaborator talking points inside Section 1
        if (
          idMatches.length === 0 &&
          /与导师沟通|可选看点|follow-?up|verify\s+with|advisor\s+check/i.test(headerLine)
        ) {
          const cleaned = blk
            .replace(/^\s*(?:\d+\.|-)\s*/, '')
            .replace(/\s+/g, ' ')
            .trim()
          if (cleaned) result.verifyWithAdvisor.push(cleaned)
          continue
        }
        if (idMatches.length === 0) continue

        const colonIdx = Math.max(headerLine.indexOf('：'), headerLine.indexOf(':'))
        const headingPrefix = colonIdx >= 0 ? headerLine.slice(0, colonIdx) : headerLine
        const bracketMatch = /\[([^\]]+)\]/.exec(headerLine)
        const tagMatch =
          (bracketMatch && (colonIdx < 0 || bracketMatch.index < colonIdx)
            ? bracketMatch
            : null) || /[（(]([^）)]+)[）)]/.exec(headingPrefix)
        const rawTag = tagMatch ? tagMatch[1].replace(/`/g, '').trim() : ''
        const cleanedTag = rawTag
          .replace(new RegExp(`^${idMatches[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[，,\\s—–-]*`), '')
          .trim()
        const detailMatch =
          /-\s*\*\*(?:冲突\/张力详情|详情|Detail|Details|Conflict)\*\*[:：]\s*(.+)/i.exec(blk)
        const defMatch =
          /-\s*\*\*(?:本轮默认处理|默认处理|Default(?:\s*handling)?)\*\*[:：]\s*(.+)/i.exec(blk)
        const ovMatch =
          /-\s*\*\*(?:如需改判|改判|Override(?:\s*hint)?)\*\*[:：]\s*(.+)/i.exec(blk)

        // Single-line compact decision bullet fallback (e.g. R1.2/R1.3/R1.4)
        const inlineDetail =
          !detailMatch && colonIdx >= 0 ? headerLine.slice(colonIdx + 1).trim() : ''

        const primaryIds = idMatches.slice(0, 2)
        for (const id of primaryIds) {
          const baseId = id.replace(/[a-z]$/, '')
          const entry: ParsedDecisionEntry = {
            id,
            tag: cleanedTag || '待拍板',
            detail: detailMatch ? detailMatch[1].trim() : inlineDetail,
            defaultHandling: defMatch ? defMatch[1].trim() : '',
            overrideHint: ovMatch ? ovMatch[1].trim() : ''
          }
          result.decisions.set(id, entry)
          result.openDecisionIds?.add(id)
          if (baseId !== id && !result.decisions.has(baseId)) {
            result.decisions.set(baseId, entry)
            result.openDecisionIds?.add(baseId)
          }
        }
      }
    }

    // Follow-up / Verify with Advisor section
    if (
      /##\s*5\./.test(firstLine) ||
      /Verify\s+with\s+(?:Advisor|Collaborator)|Follow-?up|待复核|导师复核/i.test(firstLine)
    ) {
      for (const line of sec.split('\n').slice(1)) {
        const trimmed = line.trim()
        if (trimmed.startsWith('- ') || /^\d+\.\s+/.test(trimmed)) {
          const item = trimmed.replace(/^(?:-\s+|\d+\.\s+)/, '').trim()
          if (item && !result.verifyWithAdvisor.includes(item)) {
            result.verifyWithAdvisor.push(item)
          }
        }
      }
    }

    // Parse any Markdown tables in this section (full traceability tables AND delta tables)
    const tables = extractMarkdownTables(sec)
    for (const tbl of tables) {
      const headers = tbl.headers
      let tableDefaultTexFile = result.defaultTexFile
      for (const h of headers) {
        const colFileMatch = /\(`([^`]+\.(?:tex|bib|sty|cls|ltx))`\)/i.exec(h)
        if (colFileMatch) {
          tableDefaultTexFile = colFileMatch[1].replace(/\\/g, '/').replace(/^\.\//, '')
          if (!result.defaultTexFile) result.defaultTexFile = tableDefaultTexFile
        }
      }

      const findCol = (re: RegExp, exclude = new Set<number>()): number =>
        headers.findIndex((h, idx) => !exclude.has(idx) && re.test(h))

      const idIdx = findCol(/^(?:id|#|item(?:\s*id)?|ref|编号|条目)$/i)
      const used = new Set<number>()
      if (idIdx >= 0) used.add(idIdx)
      const authorIdx = findCol(/(?:author|reviewer|owner|who|作者|审稿人)/i, used)
      if (authorIdx >= 0) used.add(authorIdx)
      const spanIdx = findCol(
        /(?:target|modified\s*span|span|location|file|line|where|目标|位置|文件|行号|范围)/i,
        used
      )
      if (spanIdx >= 0) used.add(spanIdx)
      const statusIdx = findCol(/(?:status|state|disposition|状态)/i, used)
      if (statusIdx >= 0) used.add(statusIdx)
      const sourceIdx = findCol(/(?:source|anchor|related|origin|来源|关联)/i, used)
      if (sourceIdx >= 0) used.add(sourceIdx)
      let summaryIdx = findCol(
        /(?:summary|rationale|reason|change|description|detail|note|说明|原因|摘要|改动|处理)/i,
        used
      )
      if (summaryIdx < 0 && headers.length >= 3) {
        const last = headers.length - 1
        if (!used.has(last)) summaryIdx = last
      }

      if (summaryIdx < 0) continue

      // Case A: Full traceability / generic item table (has an ID column)
      if (idIdx >= 0) {
        for (const cells of tbl.rows) {
          if (cells.length <= Math.max(idIdx, summaryIdx)) continue
          const id = extractIdToken(cells[idIdx] || '')
          if (!id) continue
          const author = authorIdx >= 0 ? (cells[authorIdx] || '').trim() : ''
          const source = sourceIdx >= 0 ? (cells[sourceIdx] || '').replace(/`/g, '').trim() : ''
          const status = statusIdx >= 0 ? (cells[statusIdx] || '').replace(/`/g, '').trim() : 'applied'
          const spanRaw = spanIdx >= 0 ? (cells[spanIdx] || '').trim() : ''
          const rationale = (cells[summaryIdx] || '').trim()
          if (!rationale) continue

          const combinedPathText = `${spanRaw} ${source}`
          const { fileHint, imageHints } = extractFileAndImageHints(
            combinedPathText,
            tableDefaultTexFile
          )
          const lineRanges = parseLineRanges(spanRaw, true)
          if (lineRanges.length === 0 && source) {
            lineRanges.push(...parseLineRanges(source, false))
          }

          result.tableItems.push({
            id,
            author,
            source,
            status,
            spanRaw,
            fileHint,
            ...(imageHints.length > 0 ? { imageHints } : {}),
            lineRanges,
            rationale,
            origin: 'changelog',
            iterationTag: result.iterationTag
          })
        }
      } else if (spanIdx >= 0) {
        // Case B: Delta / Target table (e.g. `Target | Related ID / Source | Summary of Change`)
        for (const cells of tbl.rows) {
          if (cells.length <= Math.max(spanIdx, summaryIdx)) continue
          const spanRaw = (cells[spanIdx] || '').trim()
          const sourceCell = sourceIdx >= 0 ? (cells[sourceIdx] || '').trim() : ''
          const rationale = (cells[summaryIdx] || '').trim()
          if (!spanRaw || !rationale) continue

          const relatedIds = extractAllIdsFromText(sourceCell)
          const id = relatedIds[0] || result.iterationTag || 'Delta'
          const { fileHint, imageHints } = extractFileAndImageHints(
            `${spanRaw} ${sourceCell}`,
            tableDefaultTexFile
          )
          const lineRanges = parseLineRanges(spanRaw, true)
          if (lineRanges.length === 0 && imageHints.length === 0) continue

          result.deltaItems?.push({
            id,
            author: authorIdx >= 0 ? (cells[authorIdx] || '').trim() : '',
            source: sourceCell.replace(/`/g, '').trim() || result.iterationTag,
            status: statusIdx >= 0 ? (cells[statusIdx] || '').replace(/`/g, '').trim() : 'updated',
            spanRaw,
            fileHint,
            ...(imageHints.length > 0 ? { imageHints } : {}),
            lineRanges,
            rationale,
            origin: 'changelog-delta',
            iterationTag: result.iterationTag
          })
        }
      }
    }
  }

  return result
}

export function mergeParsedChangelogs(
  sources: { name: string; path: string; content: string }[]
): {
  parsed: ParsedChangelog
  loadedFiles: { name: string; path: string; iterationTag?: string; itemCount: number }[]
} {
  const empty: ParsedChangelog = {
    round: 'R1',
    iterationTag: 'R1.1',
    baseCommit: null,
    draftCommit: null,
    defaultTexFile: null,
    decisions: new Map(),
    hasDecisionSection: false,
    decisionsAllClosed: false,
    openDecisionIds: new Set(),
    tableItems: [],
    deltaItems: [],
    verifyWithAdvisor: []
  }
  if (sources.length === 0) return { parsed: empty, loadedFiles: [] }

  const sorted = [...sources].sort((a, b) => naturalCompareNames(a.name, b.name))
  const parsedList = sorted.map((s) => ({
    meta: s,
    parsed: parseChangelogMarkdown(s.content, s.name)
  }))

  const loadedFiles = parsedList.map(({ meta, parsed }) => ({
    name: meta.name,
    path: meta.path,
    iterationTag: parsed.iterationTag,
    itemCount: parsed.tableItems.length + (parsed.deltaItems?.length ?? 0)
  }))

  if (parsedList.length === 1) {
    return { parsed: parsedList[0].parsed, loadedFiles }
  }

  const merged: ParsedChangelog = {
    round: empty.round,
    iterationTag: empty.iterationTag,
    baseCommit: null,
    draftCommit: null,
    defaultTexFile: null,
    decisions: new Map(),
    hasDecisionSection: false,
    decisionsAllClosed: false,
    openDecisionIds: new Set(),
    tableItems: [],
    deltaItems: [],
    verifyWithAdvisor: []
  }

  const tableById = new Map<string, ParsedTableItem>()
  const historicalDecisions = new Map<string, ParsedDecisionEntry>()

  for (let i = 0; i < parsedList.length; i += 1) {
    const p = parsedList[i].parsed
    if (!merged.baseCommit && p.baseCommit) merged.baseCommit = p.baseCommit
    if (p.draftCommit) merged.draftCommit = p.draftCommit
    if (p.defaultTexFile) merged.defaultTexFile = p.defaultTexFile
    if (p.iterationTag) {
      merged.iterationTag = p.iterationTag
      merged.round = p.round
    }

    if (p.tableItems.length > 0) {
      for (const item of p.tableItems) {
        const prev = tableById.get(item.id)
        if (!prev) {
          tableById.set(item.id, { ...item })
        } else {
          const mergedImageHints = Array.from(
            new Set([...(prev.imageHints ?? []), ...(item.imageHints ?? [])])
          )
          // Preserve earlier richer rationale so a condensed later summary table never wipes detail
          const keepPrevRationale = prev.rationale.length >= item.rationale.length * 0.9
          const mergedRanges =
            item.lineRanges.length > 0
              ? item.lineRanges.length >= prev.lineRanges.length
                ? item.lineRanges
                : [...prev.lineRanges, ...item.lineRanges.filter((r) => !prev.lineRanges.some((pr) => pr.start === r.start && pr.end === r.end))]
              : prev.lineRanges
          tableById.set(item.id, {
            ...prev,
            ...item,
            author: item.author || prev.author,
            source: prev.source.length >= item.source.length ? prev.source : item.source,
            fileHint: item.fileHint || prev.fileHint,
            lineRanges: mergedRanges,
            rationale: keepPrevRationale ? prev.rationale : item.rationale,
            iterationTag: keepPrevRationale ? prev.iterationTag : item.iterationTag,
            ...(mergedImageHints.length > 0 ? { imageHints: mergedImageHints } : {})
          })
        }
      }
    }

    for (const [k, d] of p.decisions.entries()) {
      const prevDec = historicalDecisions.get(k)
      if (!prevDec) {
        historicalDecisions.set(k, d)
      } else {
        historicalDecisions.set(k, {
          id: d.id,
          tag: d.tag || prevDec.tag,
          detail: d.detail.length >= prevDec.detail.length ? d.detail : prevDec.detail,
          defaultHandling: d.defaultHandling || prevDec.defaultHandling,
          overrideHint: d.overrideHint || prevDec.overrideHint
        })
      }
    }
  }

  merged.tableItems = [...tableById.values()]
  merged.historicalDecisions = historicalDecisions

  // Keep chronological delta items from every pass so each subsequent iteration's edits
  // appear cleanly after the initial traceability rationale.
  const seenDeltaKeys = new Set<string>()
  for (let i = 0; i < parsedList.length; i += 1) {
    const p = parsedList[i].parsed
    const deltas = p.deltaItems ?? []
    for (const d of deltas) {
      const key = `${d.iterationTag ?? ''}::${d.spanRaw}::${d.rationale.slice(0, 48)}`
      if (seenDeltaKeys.has(key)) continue
      seenDeltaKeys.add(key)
      merged.deltaItems?.push({ ...d })
    }
  }

  // Smart latest-pass decision resolution:
  // Inspect the latest pass that contains a Decision Digest section.
  let latestDecisionPass: ParsedChangelog | null = null
  for (let i = parsedList.length - 1; i >= 0; i -= 1) {
    if (parsedList[i].parsed.hasDecisionSection) {
      latestDecisionPass = parsedList[i].parsed
      break
    }
  }
  if (latestDecisionPass) {
    merged.hasDecisionSection = true
    merged.decisionsAllClosed = Boolean(latestDecisionPass.decisionsAllClosed)
    for (const [k, d] of latestDecisionPass.decisions.entries()) {
      const prior = historicalDecisions.get(k)
      merged.decisions.set(k, {
        id: d.id,
        tag: d.tag || prior?.tag || '待拍板',
        detail: d.detail || prior?.detail || '',
        defaultHandling: d.defaultHandling || prior?.defaultHandling || '',
        overrideHint: d.overrideHint || prior?.overrideHint || ''
      })
      merged.openDecisionIds?.add(k)
    }
  } else {
    for (const [k, d] of historicalDecisions.entries()) {
      merged.decisions.set(k, d)
    }
  }

  // Follow-up checklist: if latest pass closed decisions, take only latest pass's explicit follow-ups;
  // otherwise merge unique follow-up items whose referenced IDs aren't closed.
  const latestPass = parsedList[parsedList.length - 1].parsed
  if (latestDecisionPass?.decisionsAllClosed) {
    merged.verifyWithAdvisor = [...latestPass.verifyWithAdvisor]
  } else {
    const seenVerify = new Set<string>()
    for (const { parsed: p } of parsedList) {
      for (const v of p.verifyWithAdvisor) {
        if (!seenVerify.has(v)) {
          seenVerify.add(v)
          merged.verifyWithAdvisor.push(v)
        }
      }
    }
  }

  return { parsed: merged, loadedFiles }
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

function fileMatchesHint(file: string, hint: string | null): boolean {
  if (!hint) return true
  const normFile = file.replace(/\\/g, '/').replace(/^\.\//, '')
  const normHint = hint.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normFile === normHint || normFile.endsWith(`/${normHint}`) || normFile.endsWith(normHint)) {
    return true
  }
  const baseFile = normFile.split('/').pop() || normFile
  const baseHint = normHint.split('/').pop() || normHint
  return baseFile.toLowerCase() === baseHint.toLowerCase()
}

function appliedAiNotesToFeedback(notes?: AppliedAiNote[]): FeedbackMeta[] {
  if (!notes || notes.length === 0) return []
  return notes.map((n, idx) => ({
    id: `AI-${idx + 1}`,
    author: n.runner === 'orca-bot' ? 'Bot' : n.runner,
    source: n.comment || 'Studio AI Refinement',
    status: 'applied',
    rationale: n.rationale || n.comment,
    needsDecision: false,
    origin: 'studio-ai',
    userInstruction: n.comment
  }))
}

function hasMeaningfulContext(ctx?: string): boolean {
  return Boolean(ctx && ctx.trim().length >= 16)
}

/**
 * Match each newly parsed diff hunk against previous review state using a strict two-pass
 * exclusive matcher:
 * 1. Pass 1 claims all exact revised-content hits (`file + newText`) so shifting hunk indices
 *    (when new edits are inserted above) can NEVER steal an already-matched hunk's state.
 * 2. Pass 2 matches remaining edited hunks ONLY against unclaimed previous hunks by genuine
 *    anchor proximity (`oldStart` on identical base commit, or non-whitespace `contextBefore`
 *    with >= 16 chars plus line proximity) — NEVER blindly by positional `hunkId` and NEVER on
 *    blank-line / whitespace-only context like `"\n"`.
 */
export function computeHunkStateKey(
  file: string,
  newText: string,
  oldText = '',
  contextBefore = ''
): string {
  if (newText.trim().length > 0) {
    return `${file}::${newText}`
  }
  const ctxTail = contextBefore.trim().slice(-80)
  return `${file}::EMPTY::${oldText}::CTX::${ctxTail}`
}

function matchPreviousHunks(
  rawHunks: RawDiffHunk[],
  previousHunks: Map<string, ReviewHunk> | undefined,
  sameBaseCommit: boolean
): (ReviewHunk | undefined)[] {
  const matched: (ReviewHunk | undefined)[] = new Array(rawHunks.length).fill(undefined)
  if (!previousHunks || previousHunks.size === 0 || rawHunks.length === 0) return matched

  // Deduplicate candidate objects (callers may store the same ReviewHunk under both content key & hunkId)
  const uniquePrevs: ReviewHunk[] = []
  const seenObj = new Set<ReviewHunk>()
  for (const cand of previousHunks.values()) {
    if (!seenObj.has(cand)) {
      seenObj.add(cand)
      uniquePrevs.push(cand)
    }
  }
  // Prefer entries from the active previous view (`hunkId !== ''`) over ledger-only hydrated entries (`hunkId === ''`)
  uniquePrevs.sort((a, b) => Number(Boolean(b.hunkId)) - Number(Boolean(a.hunkId)))

  const claimed = new Set<ReviewHunk>()

  // Pass 1: Exact content match (`file` + `newText`, disambiguated by `oldText`+`contextBefore` when `newText` is empty)
  for (let i = 0; i < rawHunks.length; i += 1) {
    const raw = rawHunks[i]
    const rawEmpty = raw.newText.trim().length === 0
    const stateKey = computeHunkStateKey(raw.file, raw.newText, raw.oldText, raw.contextBefore)
    const direct =
      previousHunks.get(stateKey) ?? (!rawEmpty ? previousHunks.get(`${raw.file}::${raw.newText}`) : undefined)
    if (
      direct &&
      !claimed.has(direct) &&
      direct.file === raw.file &&
      direct.newText === raw.newText &&
      (!rawEmpty ||
        (direct.oldText === raw.oldText &&
          (raw.oldText.trim().length > 0 || direct.contextBefore.trim() === raw.contextBefore.trim())))
    ) {
      matched[i] = direct
      claimed.add(direct)
      continue
    }
    let bestExact: ReviewHunk | undefined
    let bestDist = Number.POSITIVE_INFINITY
    for (const cand of uniquePrevs) {
      if (claimed.has(cand)) continue
      if (cand.file !== raw.file || cand.newText !== raw.newText) continue
      if (rawEmpty) {
        if (cand.oldText !== raw.oldText) continue
        if (raw.oldText.trim().length === 0 && cand.contextBefore.trim() !== raw.contextBefore.trim()) continue
      }
      const dist = Math.abs(cand.newStart - raw.newStart)
      if (dist < bestDist) {
        bestDist = dist
        bestExact = cand
      }
    }
    if (bestExact) {
      matched[i] = bestExact
      claimed.add(bestExact)
    }
  }

  // Pass 2: Genuine anchor match for edited hunks whose text changed since last review
  for (let i = 0; i < rawHunks.length; i += 1) {
    if (matched[i]) continue
    const raw = rawHunks[i]
    let best: ReviewHunk | undefined
    let bestScore = Number.POSITIVE_INFINITY

    for (const cand of uniquePrevs) {
      if (claimed.has(cand) || cand.file !== raw.file) continue

      if (sameBaseCommit) {
        // Ignore ledger-only entries hydrated from other baselines (`hunkId === ''`) for fuzzy matching
        if (!cand.hunkId) continue

        if (raw.oldLines > 0 && cand.oldLines > 0) {
          const dOld = Math.abs(cand.oldStart - raw.oldStart)
          if (dOld <= 3 && dOld < bestScore) {
            bestScore = dOld
            best = cand
            continue
          }
        } else if (raw.oldLines === 0 && cand.oldLines === 0 && cand.oldStart > 0) {
          const dOld = Math.abs(cand.oldStart - raw.oldStart)
          if (dOld <= 2 && dOld < bestScore) {
            bestScore = dOld
            best = cand
            continue
          }
        }

        if (hasMeaningfulContext(raw.contextBefore) && cand.contextBefore === raw.contextBefore) {
          const dNew = Math.abs(cand.newStart - raw.newStart)
          if (dNew <= 40) {
            const score = 10 + dNew
            if (score < bestScore) {
              bestScore = score
              best = cand
            }
          }
        }
      } else if (
        raw.newLines > 0 &&
        cand.newLines > 0 &&
        cand.newStart === raw.newStart &&
        hasMeaningfulContext(raw.contextBefore) &&
        cand.contextBefore === raw.contextBefore
      ) {
        best = cand
        break
      }
    }

    if (best) {
      matched[i] = best
      claimed.add(best)
    }
  }

  return matched
}

export function attachMetadataToHunks(
  rawHunks: RawDiffHunk[],
  parsed: ParsedChangelog,
  previousHunks?: Map<string, ReviewHunk>,
  opts?: { sameBaseCommit?: boolean }
): { hunks: ReviewHunk[]; unmatchedDecisions: FeedbackMeta[] } {
  const sameBaseCommit = opts?.sameBaseCommit !== false
  const matchedDecisionIds = new Set<string>()
  const deltaItems = parsed.deltaItems ?? []
  const matchedPrevList = matchPreviousHunks(rawHunks, previousHunks, sameBaseCommit)

  const hunks: ReviewHunk[] = rawHunks.map((raw, idx) => {
    const hunkId = `H${String(idx + 1).padStart(2, '0')}`
    const hStart = raw.newStart
    const hEnd = raw.newStart + Math.max(1, raw.newLines) - 1

    const exactItems = parsed.tableItems.filter((item) => {
      if (!fileMatchesHint(raw.file, item.fileHint)) return false
      return item.lineRanges.some((r) => rangesOverlap(hStart, hEnd, r.start, r.end, 1))
    })
    const matchedItems =
      exactItems.length > 0
        ? exactItems
        : parsed.tableItems.filter((item) => {
            if (!fileMatchesHint(raw.file, item.fileHint)) return false
            return item.lineRanges.some((r) => rangesOverlap(hStart, hEnd, r.start, r.end, 6))
          })

    const matchedDeltas = deltaItems.filter((item) => {
      if (item.lineRanges.length === 0) return false
      if (!fileMatchesHint(raw.file, item.fileHint)) return false
      return item.lineRanges.some((r) => rangesOverlap(hStart, hEnd, r.start, r.end, 2))
    })

    const feedbackItems: FeedbackMeta[] = []
    for (const item of matchedItems) {
      // Collect active decisions first; if already resolved in a later pass, fall back to
      // historicalDecisions so rich conflict/default background remains viewable without yellow alert.
      const collectFromMap = (
        map: Map<string, ParsedDecisionEntry> | undefined,
        trackMatched: boolean
      ): ParsedDecisionEntry[] => {
        if (!map) return []
        const out: ParsedDecisionEntry[] = []
        const seenDec = new Set<string>()
        for (const [k, d] of map.entries()) {
          if (k === item.id || d.id === item.id || d.id.replace(/[a-z]$/, '') === item.id) {
            if (!seenDec.has(d.id)) {
              seenDec.add(d.id)
              out.push(d)
              if (trackMatched) {
                matchedDecisionIds.add(d.id)
                matchedDecisionIds.add(k)
              }
            }
          }
        }
        if (trackMatched && out.length > 0) matchedDecisionIds.add(item.id)
        return out
      }

      const activeDecs = collectFromMap(parsed.decisions, true)
      const histDecs =
        activeDecs.length === 0 ? collectFromMap(parsed.historicalDecisions, false) : []
      const matchingDecs = activeDecs.length > 0 ? activeDecs : histDecs
      const isActiveDecision = activeDecs.length > 0
      const isResolvedHistorical = activeDecs.length === 0 && histDecs.length > 0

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
        needsDecision: isActiveDecision,
        ...(isResolvedHistorical ? { decisionResolved: true } : {}),
        decisionTag: primaryDec?.tag,
        decisionDetail: combinedDetail || undefined,
        defaultHandling: primaryDec?.defaultHandling || undefined,
        overrideHint: combinedOverride || undefined,
        verifyWithAdvisor: verifyNote || undefined,
        origin: 'changelog',
        iterationTag: item.iterationTag
      })
    }

    for (const d of matchedDeltas) {
      if (feedbackItems.some((f) => f.rationale === d.rationale)) continue
      feedbackItems.push({
        id: d.id,
        author: d.author,
        source: d.source,
        status: d.status,
        rationale: d.rationale,
        needsDecision: false,
        origin: 'changelog-delta',
        iterationTag: d.iterationTag
      })
    }

    // Preserve previous user review state via the strict two-pass exclusive matcher above;
    // if a previously accepted hunk was edited externally, reopen it cleanly with its exact
    // prior `acceptedText` without ever stealing unrelated hunks or matching blank-line context.
    const contentHash = hashText(`${raw.file}\0${raw.oldText}\0${raw.newText}`)
    const prev = matchedPrevList[idx]

    const appliedAiNotes = prev?.appliedAiNotes ? [...prev.appliedAiNotes] : undefined
    if (appliedAiNotes && appliedAiNotes.length > 0) {
      feedbackItems.push(...appliedAiNotesToFeedback(appliedAiNotes))
    }

    const contentChangedFromPrev = Boolean(prev && prev.newText !== raw.newText)
    const shouldReopen = Boolean(
      contentChangedFromPrev && (prev?.status === 'accepted' || prev?.status === 'reverted')
    )
    const nextStatus = shouldReopen ? 'pending' : (prev?.status ?? 'pending')
    const reopenedAfterEdit = shouldReopen ? true : (!contentChangedFromPrev ? prev?.reopenedAfterEdit : undefined)

    // Preserve exact snapshot of the text last accepted by the user so post-accept edits
    // can be diffed incrementally (`acceptedText -> newText`) instead of mixing old & new edits.
    let acceptedText: string | undefined
    let acceptedAt: number | undefined
    let acceptedCommit: string | undefined
    if (shouldReopen && prev?.status === 'accepted') {
      acceptedText = prev.acceptedText ?? prev.newText
      acceptedAt = prev.acceptedAt
      acceptedCommit = prev.acceptedCommit
    } else if (nextStatus === 'accepted') {
      acceptedText = prev?.acceptedText ?? raw.newText
      acceptedAt = prev?.acceptedAt
      acceptedCommit = prev?.acceptedCommit
    } else if (reopenedAfterEdit) {
      acceptedText = prev?.acceptedText
      acceptedAt = prev?.acceptedAt
      acceptedCommit = prev?.acceptedCommit
    }

    const incrementalWordDiff =
      reopenedAfterEdit && acceptedText && acceptedText !== raw.newText
        ? computeWordDiff(acceptedText, raw.newText)
        : undefined

    const hasChangelog = feedbackItems.some(
      (f) => !f.origin || f.origin === 'changelog' || f.origin === 'changelog-delta'
    )
    const hasAiNote = feedbackItems.some((f) => f.origin === 'studio-ai')
    const sourceKind: HunkSourceKind = raw.isUntracked
      ? 'untracked'
      : hasChangelog
        ? 'changelog'
        : hasAiNote
          ? 'studio-ai'
          : 'free-edit'

    // Auto-invalidate any pending (unapplied, non-structural) proposal if the underlying hunk
    // changed externally so a stale proposal can NEVER overwrite newer worktree edits.
    const rawPrevProposal = prev?.latestProposal
    const proposalIsPending = Boolean(
      rawPrevProposal &&
        !rawPrevProposal.appliedAt &&
        !rawPrevProposal.discarded &&
        !rawPrevProposal.structuralMode
    )
    const proposalIsStale = Boolean(
      proposalIsPending &&
        (contentChangedFromPrev ||
          (rawPrevProposal?.baseTextHash && rawPrevProposal.baseTextHash !== hashText(raw.newText)))
    )
    const carriedProposal = proposalIsStale ? undefined : rawPrevProposal

    const wordDiffMeta = computeWordDiffWithMeta(raw.oldText, raw.newText)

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
      wordDiff: wordDiffMeta.segments,
      ...(wordDiffMeta.sentenceAligned ? { sentenceAligned: true } : {}),
      status: nextStatus,
      feedbackItems,
      needsDecision: feedbackItems.some((f) => f.needsDecision),
      draftComment: prev?.draftComment ?? '',
      latestJobId: prev?.latestJobId,
      latestProposal: carriedProposal,
      botChatId: prev?.botChatId,
      botChatBotId: prev?.botChatBotId,
      pdfPageHint: prev?.pdfPageHint,
      sourceKind,
      ...(appliedAiNotes && appliedAiNotes.length > 0 ? { appliedAiNotes } : {}),
      ...(raw.isNewFile ? { isNewFile: true } : {}),
      ...(raw.isDeletedFile ? { isDeletedFile: true } : {}),
      contentHash,
      ...(reopenedAfterEdit ? { reopenedAfterEdit: true } : {}),
      ...(acceptedText !== undefined ? { acceptedText } : {}),
      ...(acceptedAt !== undefined ? { acceptedAt } : {}),
      ...(acceptedCommit ? { acceptedCommit } : {}),
      ...(incrementalWordDiff ? { incrementalWordDiff } : {})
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
      overrideHint: dec.overrideHint,
      origin: 'changelog'
    })
  }

  return { hunks, unmatchedDecisions }
}

export function attachMetadataToImageChanges(
  images: ReviewImageChange[],
  parsed: ParsedChangelog
): ReviewImageChange[] {
  const allItems = [...parsed.tableItems, ...(parsed.deltaItems ?? [])]
  return images.map((img) => {
    const matched = allItems.filter((item) => {
      const hints = item.imageHints ?? []
      if (hints.length === 0) return false
      return hints.some(
        (h) => fileMatchesHint(img.file, h) || (img.oldFile ? fileMatchesHint(img.oldFile, h) : false)
      )
    })

    const feedbackItems: FeedbackMeta[] = []
    for (const item of matched) {
      if (feedbackItems.some((f) => f.rationale === item.rationale)) continue
      const dec =
        parsed.decisions.get(item.id) ||
        parsed.decisions.get(item.id.replace(/[a-z]$/, ''))
      feedbackItems.push({
        id: item.id,
        author: item.author,
        source: item.source,
        status: item.status,
        rationale: item.rationale,
        needsDecision: Boolean(dec),
        decisionTag: dec?.tag,
        decisionDetail: dec?.detail || undefined,
        defaultHandling: dec?.defaultHandling || undefined,
        overrideHint: dec?.overrideHint || undefined,
        origin: item.origin ?? 'changelog',
        iterationTag: item.iterationTag
      })
    }

    return {
      ...img,
      ...(feedbackItems.length > 0 ? { feedbackItems } : {}),
      ...(feedbackItems.some((f) => f.needsDecision) ? { needsDecision: true } : {})
    }
  })
}

function commitToFeedbackMeta(c: GitCommitMeta): FeedbackMeta {
  const bodyClean = c.body.trim()
  const rationale = bodyClean ? `${c.subject}\n${bodyClean}` : c.subject
  return {
    id: c.shortSha,
    author: c.author,
    source: `git commit ${c.shortSha}`,
    status: 'committed',
    rationale,
    needsDecision: false,
    origin: 'git-commit',
    commitSha: c.shortSha,
    commitDate: c.date
  }
}

/**
 * Layer-3 fusion: attach Git commit provenance as fallback when no changelog item covers a hunk/image,
 * OR as a supplement when a commit occurred strictly after the latest changelog snapshot.
 */
export function mergeGitProvenance(
  hunks: ReviewHunk[],
  images: ReviewImageChange[],
  provenance: DiffProvenanceMap
): { hunks: ReviewHunk[]; images: ReviewImageChange[] } {
  const cutoffTs = provenance.latestChangelogTimestamp ?? null

  const nextHunks = hunks.map((h) => {
    const key = `${h.file}::${h.newStart}::${h.newLines}`
    const hasUncommitted = provenance.uncommittedHunkKeys.has(key)
    const commits = provenance.commitsByHunkKey.get(key) ?? []
    const hasChangelog = h.feedbackItems.some(
      (f) => !f.origin || f.origin === 'changelog' || f.origin === 'changelog-delta'
    )

    const eligibleCommits = hasChangelog
      ? cutoffTs
        ? commits.filter((c) => c.timestamp > cutoffTs)
        : []
      : commits

    // Present commits in chronological order (oldest -> newest) so earlier vs later edits are crystal clear
    const chronological = [...eligibleCommits]
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-4)
    const extraFeedback = chronological.map(commitToFeedbackMeta)
    const combinedFeedback =
      extraFeedback.length > 0 ? [...h.feedbackItems, ...extraFeedback] : h.feedbackItems

    let nextSourceKind = h.sourceKind
    if (nextSourceKind === 'free-edit' && extraFeedback.length > 0) {
      nextSourceKind = 'git-commit'
    }

    // Legacy fallback for reopened hunks that predate acceptedText capture:
    // use the immediate prior commit text so users can still isolate the newest pass's diff.
    let priorRevisionText = h.priorRevisionText
    let priorRevisionLabel = h.priorRevisionLabel
    let incrementalWordDiff = h.incrementalWordDiff
    if (h.reopenedAfterEdit && !h.acceptedText && !incrementalWordDiff) {
      const prior = provenance.priorRevisionByHunkKey?.get(key)
      if (prior && prior.text !== h.newText) {
        priorRevisionText = prior.text
        priorRevisionLabel = prior.label
        incrementalWordDiff = computeWordDiff(prior.text, h.newText)
      }
    }

    return {
      ...h,
      feedbackItems: combinedFeedback,
      sourceKind: nextSourceKind,
      ...(hasUncommitted ? { hasUncommittedChanges: true } : {}),
      ...(priorRevisionText !== undefined ? { priorRevisionText } : {}),
      ...(priorRevisionLabel ? { priorRevisionLabel } : {}),
      ...(incrementalWordDiff ? { incrementalWordDiff } : {})
    }
  })

  const nextImages = images.map((im) => {
    const hasUncommitted = provenance.uncommittedImageFiles.has(im.file)
    const commits = provenance.commitsByImageFile.get(im.file) ?? []
    const existing = im.feedbackItems ?? []
    const hasChangelog = existing.some(
      (f) => !f.origin || f.origin === 'changelog' || f.origin === 'changelog-delta'
    )
    const eligibleCommits = hasChangelog
      ? cutoffTs
        ? commits.filter((c) => c.timestamp > cutoffTs)
        : []
      : commits

    const extraFeedback = eligibleCommits.slice(0, 2).map(commitToFeedbackMeta)
    const combinedFeedback =
      extraFeedback.length > 0 ? [...existing, ...extraFeedback] : existing

    return {
      ...im,
      ...(combinedFeedback.length > 0 ? { feedbackItems: combinedFeedback } : {}),
      ...(hasUncommitted ? { hasUncommittedChanges: true } : {})
    }
  })

  return { hunks: nextHunks, images: nextImages }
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
      // Pure insertion / pure deletion revert: locate insertion point closest to hintLine
      // (disambiguating repeated context lines like BibTeX `archiveprefix = {arXiv}\n}`)
      const ctx = (p.contextBefore ?? '').replace(/\r\n/g, '\n')
      const ctxAfter = (p.contextAfter ?? '').replace(/\r\n/g, '\n')
      const hintOffset =
        p.hintLine > lineStarts.length
          ? normalized.length
          : (lineStarts[Math.max(0, Math.min(lineStarts.length - 1, p.hintLine - 1))] ?? 0)

      if (ctx) {
        const candidatePositions: number[] = []
        if (ctxAfter) {
          const seam = `${ctx}\n${ctxAfter}`
          let sPos = normalized.indexOf(seam)
          while (sPos !== -1) {
            candidatePositions.push(sPos + ctx.length)
            sPos = normalized.indexOf(seam, sPos + 1)
          }
        }
        if (candidatePositions.length === 0) {
          let cPos = normalized.indexOf(ctx)
          while (cPos !== -1) {
            if (cPos === 0 || normalized[cPos - 1] === '\n') {
              candidatePositions.push(cPos + ctx.length)
            }
            cPos = normalized.indexOf(ctx, cPos + 1)
          }
          if (candidatePositions.length === 0) {
            let anyPos = normalized.indexOf(ctx)
            while (anyPos !== -1) {
              candidatePositions.push(anyPos + ctx.length)
              anyPos = normalized.indexOf(ctx, anyPos + 1)
            }
          }
        }
        if (candidatePositions.length > 0) {
          let bestEndOfCtx = candidatePositions[0]
          let bestDist = Math.abs(bestEndOfCtx - hintOffset)
          for (const cand of candidatePositions.slice(1)) {
            const d = Math.abs(cand - hintOffset)
            if (d < bestDist) {
              bestDist = d
              bestEndOfCtx = cand
            }
          }
          // Preserve classic mid-line `\n` splice (`startOffset = bestEndOfCtx`, `prefixNl = '\n'`)
          // AND support EOF when `normalized` has or lacks a trailing `\n`!
          if (bestEndOfCtx < normalized.length && normalized[bestEndOfCtx] === '\n') {
            const afterNl = bestEndOfCtx + 1
            if (afterNl === normalized.length) {
              resolved.push({
                hunkId: p.hunkId,
                startOffset: afterNl,
                endOffset: afterNl,
                replacementText: `${replacement}\n`
              })
            } else {
              resolved.push({
                hunkId: p.hunkId,
                startOffset: bestEndOfCtx,
                endOffset: bestEndOfCtx,
                replacementText: `\n${replacement}`
              })
            }
          } else {
            const prefixNl = bestEndOfCtx > 0 && normalized[bestEndOfCtx - 1] !== '\n' ? '\n' : ''
            const suffixNl = bestEndOfCtx < normalized.length ? '\n' : ''
            resolved.push({
              hunkId: p.hunkId,
              startOffset: bestEndOfCtx,
              endOffset: bestEndOfCtx,
              replacementText: `${prefixNl}${replacement}${suffixNl}`
            })
          }
          continue
        }
      } else if (ctxAfter) {
        const afterHits: number[] = []
        let aPos = normalized.indexOf(ctxAfter)
        while (aPos !== -1) {
          if (aPos === 0 || normalized[aPos - 1] === '\n') afterHits.push(aPos)
          aPos = normalized.indexOf(ctxAfter, aPos + 1)
        }
        if (afterHits.length > 0) {
          let bestAfter = afterHits[0]
          let bestDist = Math.abs(bestAfter - hintOffset)
          for (const cand of afterHits.slice(1)) {
            const d = Math.abs(cand - hintOffset)
            if (d < bestDist) {
              bestDist = d
              bestAfter = cand
            }
          }
          resolved.push({
            hunkId: p.hunkId,
            startOffset: bestAfter,
            endOffset: bestAfter,
            replacementText: `${replacement}\n`
          })
          continue
        }
      } else if (!normalized.trim()) {
        resolved.push({
          hunkId: p.hunkId,
          startOffset: 0,
          endOffset: 0,
          replacementText: replacement
        })
        continue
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
          let endOff = fallback.endOffset
          if (
            replacement === '' &&
            (fallback.startOffset === 0 || normalized[fallback.startOffset - 1] === '\n') &&
            normalized[endOff] === '\n'
          ) {
            endOff += 1
          }
          resolved.push({
            hunkId: p.hunkId,
            startOffset: fallback.startOffset,
            endOffset: endOff,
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
    // Prefer whole-line span matches over mid-line prefix/substring hits (critical when `expected` is indentation like `'    '`)
    const wholeLineMatches = matches.filter(
      (m) =>
        (m === 0 || normalized[m - 1] === '\n') &&
        (m + expected.length === normalized.length || normalized[m + expected.length] === '\n')
    )
    const candidateMatches = wholeLineMatches.length > 0 ? wholeLineMatches : matches
    let bestOffset = candidateMatches[0]
    let bestDist = Math.abs(bestOffset - hintOffset)
    for (const m of candidateMatches.slice(1)) {
      const dist = Math.abs(m - hintOffset)
      if (dist < bestDist) {
        bestDist = dist
        bestOffset = m
      }
    }

    let endOffset = bestOffset + expected.length
    if (
      replacement === '' &&
      (bestOffset === 0 || normalized[bestOffset - 1] === '\n') &&
      normalized[endOffset] === '\n'
    ) {
      endOffset += 1
    }

    resolved.push({
      hunkId: p.hunkId,
      startOffset: bestOffset,
      endOffset,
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
