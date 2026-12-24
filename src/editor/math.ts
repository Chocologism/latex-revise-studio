import katex from './vendor/katex/katex.mjs'
import type { ThreeWayDiffSegment, WordDiffSegment } from '../types'

/**
 * Common physics, astrophysics (AASTeX / MNRAS / Nature), and manuscript macros
 * so KaTeX compiles domain-specific LaTeX expressions cleanly offline.
 */
const LATEX_MACROS: Record<string, string> = {
  '\\farcs': '\\mathord{.{}^{\\prime\\prime}}',
  '\\farcm': '\\mathord{.{}^{\\prime}}',
  '\\fdg': '\\mathord{.{}^{\\circ}}',
  '\\arcsec': '{}^{\\prime\\prime}',
  '\\arcmin': '{}^{\\prime}',
  '\\lsim': '\\lesssim',
  '\\gsim': '\\gtrsim',
  '\\om': '\\Omega_{\\mathrm{M}}',
  '\\te': '\\theta_{\\mathrm{E}}',
  '\\saltc': '\\mathcal{C}',
  '\\Msun': 'M_\\odot',
  '\\msun': 'M_\\odot',
  '\\Rsun': 'R_\\odot',
  '\\Lsun': 'L_\\odot',
  '\\micron': '\\mu\\mathrm{m}',
  '\\AA': '\\mathrm{\\mathring{A}}',
  '\\dd': '\\mathrm{d}',
  '\\bm': '\\boldsymbol{#1}',
  '\\beq': '',
  '\\eeq': '',
  '\\be': '',
  '\\ee': ''
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Normalize minor TeX idioms that KaTeX dislikes (e.g. \label{...}, \hbox,
 * \begin{equation} wrappers, eqnarray) while preserving mathematical meaning.
 */
function preprocessMathBody(raw: string): { tex: string; display: boolean } {
  let s = raw.trim()
  let display = false

  if (s.startsWith('$$') && s.endsWith('$$') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    display = true
  } else if (s.startsWith('\\[') && s.endsWith('\\]') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    display = true
  } else if (s.startsWith('\\(') && s.endsWith('\\)') && s.length >= 4) {
    s = s.slice(2, -2).trim()
    display = false
  } else if (s.startsWith('$') && s.endsWith('$') && s.length >= 2) {
    s = s.slice(1, -1).trim()
    display = false
  } else {
    const envMatch = s.match(
      /^\\begin\{(equation|align|eqnarray|gather|multline)\*?\}([\s\S]*?)\\end\{\1\*?\}$/
    )
    if (envMatch) {
      display = true
      const envName = envMatch[1]
      const inner = envMatch[2].trim()
      if (envName === 'equation' || envName === 'multline') {
        s = inner
      } else if (envName === 'eqnarray') {
        s = `\\begin{aligned}${inner.replace(/\s*&\s*=\s*&\s*/g, ' &= ')}\\end{aligned}`
      } else if (envName === 'align') {
        s = `\\begin{aligned}${inner}\\end{aligned}`
      } else {
        s = `\\begin{gathered}${inner}\\end{gathered}`
      }
    }
  }

  // Strip non-rendering equation labels and references inside math blocks
  s = s.replace(/\\label\{[^{}]*\}/g, '')
  s = s.replace(/\\nonumber\b/g, '')
  s = s.replace(/\\notag\b/g, '')
  // Handle \farcs followed immediately by digits (e.g. 0\farcs13 -> 0\farcs 13)
  s = s.replace(/\\(farcs|farcm|fdg)(?=[0-9])/g, '\\$1 ')

  return { tex: s, display }
}

/**
 * Compile a single LaTeX math token with KaTeX. Never throws; gracefully falls
 * back to styled code span on malformed TeX fragments.
 */
export function renderMathToken(rawMath: string, forceDisplay?: boolean): string {
  const { tex, display } = preprocessMathBody(rawMath)
  if (!tex) return escapeHtml(rawMath)
  const displayMode = forceDisplay ?? display
  try {
    const html = katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      macros: { ...LATEX_MACROS }
    })
    return displayMode
      ? `<span class="lrs-math-display">${html}</span>`
      : `<span class="lrs-math-inline">${html}</span>`
  } catch {
    return `<span class="tex-cmd">${escapeHtml(rawMath)}</span>`
  }
}

// Match display math environments, $$...$$, \[...\], \(...\), and inline $...$
// Avoid matching escaped \$ or currency like $100 followed by space before another $
const MATH_SPLIT_RE =
  /(\\begin\{(?:equation|align|eqnarray|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|eqnarray|gather|multline)\*?\}|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s|\\)\$)/g

/**
 * Format non-math academic prose in `学术版` reading mode: renders inline
 * typography commands (\emph, \textbf, --, ---, ~) cleanly and styles residual
 * LaTeX macros (\cite, \ref, \section, etc.) as subtle chips.
 */
function formatProsePlainText(raw: string): string {
  // LaTeX source line comments (% ...) render as quiet italic notes, not prose
  const lines = raw.split('\n')
  if (lines.some((l) => /^\s*%/.test(l))) {
    return lines
      .map((line, i) => {
        const sep = i < lines.length - 1 ? '\n' : ''
        const m = line.match(/^(\s*)%\s?(.*)$/)
        if (m) return `<span class="tex-comment">${escapeHtml(m[2])}</span>${sep}`
        return formatProseInline(line) + sep
      })
      .join('')
      .replace(/\n[ \t]*\n\s*/g, '<span class="pbreak"></span>')
  }
  return formatProseInline(raw).replace(/\n[ \t]*\n\s*/g, '<span class="pbreak"></span>')
}

function formatProseInline(raw: string): string {
  // Replace simple text-formatting macros while leaving complex commands as chips
  const tokenRe =
    /(\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{[^{}]*\}?|\\(?:emph|textit)\{[^{}]*\}|\\textbf\{[^{}]*\}|\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*(?:\{[^{}]*\})*)/g
  const parts = raw.split(tokenRe)
  return parts
    .map((part) => {
      if (!part) return ''
      const em = part.match(/^\\(?:emph|textit)\{([^{}]*)\}$/)
      if (em) return `<em>${escapeHtml(em[1])}</em>`
      const bf = part.match(/^\\textbf\{([^{}]*)\}$/)
      if (bf) return `<strong>${escapeHtml(bf[1])}</strong>`
      const cite = part.match(/^\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{([^{}]*)\}?$/)
      if (cite) {
        const keys = cite[1].split(',').map((k) => k.trim()).filter(Boolean).join(', ')
        return `<span class="tex-cite" title="${escapeHtml(part)}">[${escapeHtml(keys)}]</span>`
      }
      const sec = part.match(
        /^\\(chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?:\[[^\]]*\])*\{([^{}]*)\}$/
      )
      if (sec) {
        return `<strong class="tex-sec-heading lvl-${sec[1]}" title="${escapeHtml(part)}"><span class="tex-sec-mark">§</span>${escapeHtml(sec[2].trim())}</strong>`
      }
      if (part.startsWith('\\')) {
        return `<span class="tex-cmd">${escapeHtml(part)}</span>`
      }
      // Bare grouping braces are invisible in the typeset paper
      return escapeHtml(part.replace(/[{}]/g, ''))
        .replace(/---/g, '—')
        .replace(/--/g, '–')
        .replace(/~/g, '\u00A0')
    })
    .join('')
}

/**
 * Render a text chunk with compiled KaTeX math in prose mode, or raw escaped
 * text in code mode.
 */
export function renderProseWithMath(raw: string, mode: 'prose' | 'code'): string {
  if (mode === 'code') return escapeHtml(raw)
  const parts = raw.split(MATH_SPLIT_RE)
  return parts
    .map((part, idx) => {
      if (!part) return ''
      if (idx % 2 === 1) {
        return renderMathToken(part)
      }
      return formatProsePlainText(part)
    })
    .join('')
}

/**
 * Render Chinese/English editorial notes (changelog rationale, decision details,
 * proposal explanations) with real KaTeX inline/display formulas plus Markdown
 * `code` and **bold**.
 */
export function renderNoteWithMath(raw: string): string {
  const parts = raw.split(MATH_SPLIT_RE)
  return parts
    .map((part, idx) => {
      if (!part) return ''
      if (idx % 2 === 1) {
        return renderMathToken(part)
      }
      let s = escapeHtml(part)
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      return s
    })
    .join('')
}

type DiffAtom =
  | { type: 'seg'; kind: 'equal' | 'del' | 'add'; text: string; marks?: string[] }
  | { type: 'math-change'; oldMath: string; newMath: string; display: boolean; marks?: string[] }
  | { type: 'cursor'; cursor: SideCursor }

/** A comment anchored on the original text: [start, end) offsets into the hunk's oldText. */
export type SideMark = { id: string; start: number; end: number }

/** A live collaborator cursor anchored at a 0-based character offset into the cloud text. */
export type SideCursor = {
  clientId: string
  name: string
  color: string
  offset: number
  labelLoc?: string
}

export function computeBlockCursorOffsets(
  blockText: string,
  blockStartLine: number,
  cursors: Array<{
    clientId: string
    name: string
    color: string
    row?: number
    column?: number
  }>
): SideCursor[] {
  if (!cursors || cursors.length === 0) return []
  const lines = blockText.split('\n')
  const lineStarts: number[] = []
  let acc = 0
  for (const ln of lines) {
    lineStarts.push(acc)
    acc += ln.length + 1
  }
  const out: SideCursor[] = []
  for (const c of cursors) {
    if (c.row === undefined) continue
    const relRow = c.row - blockStartLine
    if (relRow < 0 || relRow >= lines.length) continue
    const col = Math.max(0, Math.min(lines[relRow].length, c.column ?? 0))
    out.push({
      clientId: c.clientId,
      name: c.name,
      color: c.color,
      offset: lineStarts[relRow] + col,
      labelLoc: `L${c.row}${c.column !== undefined ? `:${c.column}` : ''}`
    })
  }
  return out.sort((a, b) => a.offset - b.offset)
}

export function renderInlineCollaboratorCursorHtml(c: SideCursor): string {
  const tip = `${c.name}${c.labelLoc ? ` · ${c.labelLoc}` : ''}`
  return (
    `<span class="live-cursor-inline-anchor" data-collab-id="${escapeHtml(c.clientId)}" style="--collab-color:${escapeHtml(c.color)}" title="${escapeHtml(tip)}">` +
    `<span class="live-cursor-caret"></span>` +
    `<span class="live-cursor-pill">● ${escapeHtml(c.name)}</span>` +
    `</span>`
  )
}

function snapAtomProseOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, offset))
  const atomicRe =
    /(\\begin\{(?:equation|align|eqnarray|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|eqnarray|gather|multline)\*?\}|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s|\\)\$|\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*(?:\{[^{}]*\})+)/g
  let m: RegExpExecArray | null
  while ((m = atomicRe.exec(text)) !== null) {
    const s = m.index
    const e = s + m[0].length
    if (clamped > s && clamped < e) return e
  }
  return clamped
}

function injectCursorsIntoAtoms(
  atoms: DiffAtom[],
  trimmedSegs: MarkedSeg[],
  refText: string,
  cursors: SideCursor[],
  targetSide: 'old' | 'new',
  mode: 'prose' | 'code'
): DiffAtom[] {
  if (!cursors || cursors.length === 0) return atoms
  const S = trimmedSegs
    .filter((s) => (targetSide === 'old' ? s.kind !== 'add' : s.kind !== 'del'))
    .map((s) => s.text)
    .join('')
  const map = new Int32Array(refText.length + 1)
  let j = 0
  for (let i = 0; i < refText.length; i++) {
    map[i] = j
    if (j < S.length && refText[i] === S[j]) j++
  }
  map[refText.length] = j

  const mapped = cursors
    .map((c) => ({
      pos: map[Math.max(0, Math.min(refText.length, c.offset))],
      cursor: c
    }))
    .sort((a, b) => a.pos - b.pos)

  const out: DiffAtom[] = []
  let pos = 0
  let ci = 0

  while (ci < mapped.length && mapped[ci].pos === 0) {
    out.push({ type: 'cursor', cursor: mapped[ci].cursor })
    ci++
  }

  for (const atom of atoms) {
    if (atom.type === 'cursor') {
      out.push(atom)
      continue
    }
    if (atom.type === 'math-change') {
      const spanLen = targetSide === 'old' ? atom.oldMath.length : atom.newMath.length
      const nextPos = pos + spanLen
      out.push(atom)
      while (ci < mapped.length && mapped[ci].pos <= nextPos) {
        out.push({ type: 'cursor', cursor: mapped[ci].cursor })
        ci++
      }
      pos = nextPos
      continue
    }

    const countsOnTarget = targetSide === 'old' ? atom.kind !== 'add' : atom.kind !== 'del'
    if (!countsOnTarget) {
      out.push(atom)
      continue
    }

    const segStart = pos
    const segEnd = pos + atom.text.length
    pos = segEnd

    if (ci >= mapped.length || mapped[ci].pos > segEnd) {
      out.push(atom)
      continue
    }

    let localPos = 0
    while (ci < mapped.length && mapped[ci].pos <= segEnd) {
      const rawLocal = Math.max(localPos, Math.min(atom.text.length, mapped[ci].pos - segStart))
      const safeLocal =
        mode === 'prose' ? Math.max(localPos, snapAtomProseOffset(atom.text, rawLocal)) : rawLocal
      if (safeLocal > localPos) {
        out.push({
          type: 'seg',
          kind: atom.kind,
          text: atom.text.slice(localPos, safeLocal),
          marks: atom.marks
        })
      }
      out.push({ type: 'cursor', cursor: mapped[ci].cursor })
      localPos = safeLocal
      ci++
    }
    if (localPos < atom.text.length) {
      out.push({
        type: 'seg',
        kind: atom.kind,
        text: atom.text.slice(localPos),
        marks: atom.marks
      })
    }
  }

  while (ci < mapped.length) {
    out.push({ type: 'cursor', cursor: mapped[ci].cursor })
    ci++
  }

  return out
}

function renderChangedTextWithVisibleWhitespace(text: string, mode: 'prose' | 'code'): string {
  if (text.length > 0 && text.trim().length === 0) {
    const hasNl = text.includes('\n')
    const sym = hasNl ? '↵' : '␣'.repeat(Math.min(3, text.length))
    return `<span class="ws-diff-glyph" title="${hasNl ? '换行变更' : '空格变更'}">${sym}</span>${mode === 'code' ? escapeHtml(text) : ''}`
  }
  return renderProseWithMath(text, mode)
}

type MarkedSeg = WordDiffSegment & { marks?: string[] }

function unionMarks(list: (string[] | undefined)[]): string[] | undefined {
  const out = new Set<string>()
  for (const m of list) m?.forEach((x) => out.add(x))
  return out.size > 0 ? [...out] : undefined
}

/**
 * Split the original-side segments at comment boundaries so each piece knows which
 * comments cover it. Offsets come from the raw oldText; the tokenizer drops a few
 * characters (lone `\\`, stray `$`), so we align oldText to the segment text first.
 * In prose mode a mark that touches a formula grows to cover the whole formula,
 * so KaTeX never receives half an expression.
 */
function applyOldSideMarks(
  segs: WordDiffSegment[],
  oldText: string,
  marks: SideMark[],
  mode: 'prose' | 'code'
): MarkedSeg[] {
  if (marks.length === 0) return segs.map((s) => ({ ...s }))
  const S = segs.filter((s) => s.kind !== 'add').map((s) => s.text).join('')
  const map = new Int32Array(oldText.length + 1)
  let j = 0
  for (let i = 0; i < oldText.length; i++) {
    map[i] = j
    if (j < S.length && oldText[i] === S[j]) j++
  }
  map[oldText.length] = j
  const clampIdx = (n: number) => Math.max(0, Math.min(oldText.length, n))
  const ranges = marks.map((m) => {
    const s = map[clampIdx(m.start)]
    let e = map[clampIdx(m.end)]
    if (e <= s) e = Math.min(S.length, s + 1)
    return { id: m.id, s, e }
  })
  if (mode === 'prose') {
    for (const mm of S.matchAll(MATH_SPLIT_RE)) {
      const ms = mm.index ?? 0
      const me = ms + mm[0].length
      for (const r of ranges) {
        if (r.s < me && r.e > ms) {
          r.s = Math.min(r.s, ms)
          r.e = Math.max(r.e, me)
        }
      }
    }
  }
  const out: MarkedSeg[] = []
  let pos = 0
  for (const seg of segs) {
    if (seg.kind === 'add') {
      out.push({ ...seg })
      continue
    }
    const segStart = pos
    const segEnd = pos + seg.text.length
    pos = segEnd
    const cuts = new Set<number>([segStart, segEnd])
    for (const r of ranges) {
      if (r.s > segStart && r.s < segEnd) cuts.add(r.s)
      if (r.e > segStart && r.e < segEnd) cuts.add(r.e)
    }
    const points = [...cuts].sort((a, b) => a - b)
    for (let k = 0; k < points.length - 1; k++) {
      const a = points[k]
      const b = points[k + 1]
      if (b <= a) continue
      const ids = ranges.filter((r) => r.s <= a && r.e >= b).map((r) => r.id)
      out.push({
        kind: seg.kind,
        text: seg.text.slice(a - segStart, b - segStart),
        marks: ids.length > 0 ? ids : undefined
      })
    }
  }
  return out
}

function wrapMarks(html: string, marks?: string[]): string {
  if (!html || !marks || marks.length === 0) return html
  return `<mark class="cmt-mark" data-cmt="${escapeHtml(marks.join(' '))}" tabindex="0" role="button" aria-label="查看批注">${html}</mark>`
}

/**
 * Count unescaped `$` signs in a string (treating `$$` as a single delimiter).
 */
function countInlineDollarToggles(text: string): number {
  let toggles = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      if (text[i + 1] === '$') {
        i++
      }
      toggles++
    }
  }
  return toggles
}

/**
 * Merge WordDiffSegments that split across an inline `$...$` formula boundary
 * into atomic `math-change` pairs so KaTeX always receives valid complete old
 * and new formulas instead of broken unmatched `$` halves.
 */
function buildMathAwareAtoms(segs: MarkedSeg[]): DiffAtom[] {
  const atoms: DiffAtom[] = []
  let i = 0

  while (i < segs.length) {
    const seg = segs[i]
    // Check if this segment leaves an inline $ open (odd number of unescaped $)
    const toggles = countInlineDollarToggles(seg.text)
    if (toggles % 2 === 1) {
      // Find where the opening $ starts inside seg.text (the last unmatched $)
      const openIdx = findLastUnmatchedDollar(seg.text)
      if (openIdx >= 0) {
        // Scan forward to find a balancing odd-toggle segment within reasonable range
        let j = i + 1
        let oldOpen = seg.kind !== 'add' ? 1 : 0
        let newOpen = seg.kind !== 'del' ? 1 : 0
        let balancedAt = -1

        while (j < segs.length && j - i <= 24) {
          const t = countInlineDollarToggles(segs[j].text)
          if (segs[j].kind !== 'add') oldOpen = (oldOpen + t) % 2
          if (segs[j].kind !== 'del') newOpen = (newOpen + t) % 2
          if (oldOpen === 0 && newOpen === 0) {
            balancedAt = j
            break
          }
          j++
        }

        if (balancedAt > i) {
          // Emit prefix before the opening $ of segs[i]
          const prefix = seg.text.slice(0, openIdx)
          if (prefix) {
            atoms.push({ type: 'seg', kind: seg.kind, text: prefix, marks: seg.marks })
          }

          // Collect the math span across i..balancedAt
          const tailEnd = findFirstClosingDollarEnd(segs[balancedAt].text)
          let oldMath = ''
          let newMath = ''

          for (let k = i; k <= balancedAt; k++) {
            const s = segs[k]
            let slice = s.text
            if (k === i) slice = slice.slice(openIdx)
            if (k === balancedAt && tailEnd >= 0) slice = slice.slice(0, tailEnd)
            if (s.kind === 'equal') {
              oldMath += slice
              newMath += slice
            } else if (s.kind === 'del') {
              oldMath += slice
            } else {
              newMath += slice
            }
          }

          const display = oldMath.startsWith('$$') || newMath.startsWith('$$')
          atoms.push({
            type: 'math-change',
            oldMath,
            newMath,
            display,
            marks: unionMarks(segs.slice(i, balancedAt + 1).map((s) => s.marks))
          })

          // Emit remainder after closing $ of segs[balancedAt]
          if (tailEnd >= 0 && tailEnd < segs[balancedAt].text.length) {
            const suffix = segs[balancedAt].text.slice(tailEnd)
            if (suffix) {
              atoms.push({ type: 'seg', kind: segs[balancedAt].kind, text: suffix, marks: segs[balancedAt].marks })
            }
          }
          i = balancedAt + 1
          continue
        }
      }
    }

    atoms.push({ type: 'seg', kind: seg.kind, text: seg.text, marks: seg.marks })
    i++
  }

  return atoms
}

function findLastUnmatchedDollar(text: string): number {
  let openPos = -1
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      const isDouble = text[i + 1] === '$'
      if (openPos === -1) {
        openPos = i
      } else {
        openPos = -1
      }
      if (isDouble) i++
    }
  }
  return openPos
}

function findFirstClosingDollarEnd(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      return text[i + 1] === '$' ? i + 2 : i + 1
    }
  }
  return text.length
}

/**
 * Render an inline word diff with KaTeX math compilation (prose mode) or raw
 * monospace tokens (code mode), with optional folding of long unchanged runs.
 */
export function renderDiffInlineHtml(
  segs: WordDiffSegment[],
  opts: {
    hunkId: string
    mode: 'prose' | 'code'
    allowFold: boolean
    expanded: boolean
    cursors?: {
      refText: string
      side: 'old' | 'new'
      list: SideCursor[]
    }
  }
): string {
  const trimmed: MarkedSeg[] = segs.map((s) => ({ ...s }))
  if (trimmed.length > 0 && trimmed[0].text.trim().length > 0) {
    trimmed[0].text = trimmed[0].text.replace(/^\s+/, '')
  }
  if (trimmed.length > 0 && trimmed[trimmed.length - 1].text.trim().length > 0) {
    trimmed[trimmed.length - 1].text = trimmed[trimmed.length - 1].text.replace(/\s+$/, '')
  }

  const baseAtoms: DiffAtom[] =
    opts.mode === 'prose'
      ? buildMathAwareAtoms(trimmed)
      : trimmed.map((s) => ({ type: 'seg', kind: s.kind, text: s.text }))

  const atoms: DiffAtom[] =
    opts.cursors && opts.cursors.list.length > 0
      ? injectCursorsIntoAtoms(
          baseAtoms,
          trimmed,
          opts.cursors.refText,
          opts.cursors.list,
          opts.cursors.side,
          opts.mode
        )
      : baseAtoms

  return atoms
    .map((atom, idx) => {
      if (atom.type === 'cursor') {
        return renderInlineCollaboratorCursorHtml(atom.cursor)
      }
      if (atom.type === 'math-change') {
        const oldClean = atom.oldMath.trim()
        const newClean = atom.newMath.trim()
        if (oldClean === newClean) {
          return `<span class="tok-eq">${renderMathToken(newClean, atom.display)}</span>`
        }
        const delPart = oldClean
          ? `<span class="tok-del math-tok">${renderMathToken(oldClean, atom.display)}</span>`
          : ''
        const addPart = newClean
          ? `<span class="tok-add math-tok">${renderMathToken(newClean, atom.display)}</span>`
          : ''
        return `<span class="math-diff-pair">${delPart}${addPart}</span>`
      }

      if (!atom.text) return ''
      if (atom.kind === 'del') {
        return `<span class="tok-del">${renderChangedTextWithVisibleWhitespace(atom.text, opts.mode)}</span>`
      }
      if (atom.kind === 'add') {
        return `<span class="tok-add">${renderChangedTextWithVisibleWhitespace(atom.text, opts.mode)}</span>`
      }

      // Fold distant unchanged context inside giant single-line LaTeX paragraphs
      if (opts.allowFold && !opts.expanded && atom.text.length > 260) {
        const isLeading = idx === 0
        const isTrailing = idx === atoms.length - 1
        if (isLeading) {
          const tail = safeCutTailOutsideMath(atom.text, 120)
          const hiddenWords = Math.max(1, Math.round((atom.text.length - tail.length) / 6))
          return `<button class="fold-pill" data-action="expand-long-diff" data-hunk="${escapeHtml(opts.hunkId)}" title="展开未改动的前文">前文 ${hiddenWords} 词</button><span class="tok-eq">${renderProseWithMath(tail, opts.mode)}</span>`
        }
        if (isTrailing) {
          const head = safeCutHeadOutsideMath(atom.text, 120)
          const hiddenWords = Math.max(1, Math.round((atom.text.length - head.length) / 6))
          return `<span class="tok-eq">${renderProseWithMath(head, opts.mode)}</span><button class="fold-pill" data-action="expand-long-diff" data-hunk="${escapeHtml(opts.hunkId)}" title="展开未改动的后文">后文 ${hiddenWords} 词</button>`
        }
        const head = safeCutHeadOutsideMath(atom.text, 95)
        const tail = safeCutTailOutsideMath(atom.text, 95)
        if (head.length + tail.length + 30 < atom.text.length) {
          const hiddenWords = Math.max(
            1,
            Math.round((atom.text.length - head.length - tail.length) / 6)
          )
          return `<span class="tok-eq">${renderProseWithMath(head, opts.mode)}</span><button class="fold-pill" data-action="expand-long-diff" data-hunk="${escapeHtml(opts.hunkId)}" title="展开未改动的部分">省略 ${hiddenWords} 词</button><span class="tok-eq">${renderProseWithMath(tail, opts.mode)}</span>`
        }
      }

      return `<span class="tok-eq">${renderProseWithMath(atom.text, opts.mode)}</span>`
    })
    .join('')
}

/**
 * Render one side (`old` = main原稿, `new` = 修订分支) for side-by-side `对照` mode
 * WITH word-level red/green highlights AND compiled KaTeX math!
 */
export function renderDiffSideHtml(
  segs: WordDiffSegment[],
  side: 'old' | 'new',
  mode: 'prose' | 'code',
  comments?: {
    oldText: string
    marks: SideMark[]
    cursors?: SideCursor[]
    preserveEdgeWhitespace?: boolean
    allowEmpty?: boolean
  }
): string {
  const trimmed: MarkedSeg[] =
    side === 'old' && comments && comments.marks.length > 0
      ? applyOldSideMarks(segs, comments.oldText, comments.marks, mode)
      : segs.map((s) => ({ ...s }))
  if (!comments?.preserveEdgeWhitespace) {
    if (trimmed.length > 0 && trimmed[0].text.trim().length > 0) {
      trimmed[0].text = trimmed[0].text.replace(/^\s+/, '')
    }
    if (trimmed.length > 0 && trimmed[trimmed.length - 1].text.trim().length > 0) {
      trimmed[trimmed.length - 1].text = trimmed[trimmed.length - 1].text.replace(/\s+$/, '')
    }
  }

  const baseAtoms: DiffAtom[] =
    mode === 'prose'
      ? buildMathAwareAtoms(trimmed)
      : trimmed.map((s) => ({ type: 'seg', kind: s.kind, text: s.text, marks: s.marks }))

  const atoms: DiffAtom[] =
    side === 'old' && comments?.cursors && comments.cursors.length > 0
      ? injectCursorsIntoAtoms(baseAtoms, trimmed, comments.oldText, comments.cursors, 'old', mode)
      : baseAtoms

  const html = atoms
    .map((atom) => {
      if (atom.type === 'cursor') {
        return renderInlineCollaboratorCursorHtml(atom.cursor)
      }
      if (atom.type === 'math-change') {
        const raw = side === 'old' ? atom.oldMath.trim() : atom.newMath.trim()
        if (!raw) return ''
        const changed = atom.oldMath.trim() !== atom.newMath.trim()
        const cls = !changed ? 'tok-eq' : side === 'old' ? 'tok-del math-tok' : 'tok-add math-tok'
        return wrapMarks(`<span class="${cls}">${renderMathToken(raw, atom.display)}</span>`, atom.marks)
      }
      if (!atom.text) return ''
      if (atom.kind === 'equal') {
        return wrapMarks(`<span class="tok-eq">${renderProseWithMath(atom.text, mode)}</span>`, atom.marks)
      }
      if (side === 'old' && atom.kind === 'del') {
        return wrapMarks(`<span class="tok-del">${renderChangedTextWithVisibleWhitespace(atom.text, mode)}</span>`, atom.marks)
      }
      if (side === 'new' && atom.kind === 'add') {
        return `<span class="tok-add">${renderChangedTextWithVisibleWhitespace(atom.text, mode)}</span>`
      }
      return ''
    })
    .join('')

  if (comments?.allowEmpty) {
    return html
  }
  return html.trim() || `<span class="tok-eq">${side === 'old' ? '（原稿无此段）' : '（已删除）'}</span>`
}

/**
 * Render one side (`cloud` = Left Live Overleaf, `local` = Right Local Draft) of a
 * co-edited paragraph using true 3-way diff (`Base` vs `Cloud` vs `Local`):
 * - `'cloud-edit'` (`Local === Base`): online collaborator newly wrote/changed text -> 🟣 Purple on Left (NEVER red strikethrough!), muted gray baseline on Right (NEVER green!)
 * - `'local-edit'` (`Cloud === Base`): local/Bot changed text -> 🔴 Red strikethrough on Left, 🟢 Green on Right
 * - `'conflict'` (`Cloud !== Base && Local !== Base`): both changed the exact same phrase -> 🟣⚡ Purple+Amber on Left, 🟢⚡ Green+Amber on Right with original Base tooltip
 */
export function renderThreeWaySideHtml(
  segs3: ThreeWayDiffSegment[],
  side: 'cloud' | 'local',
  mode: 'prose' | 'code',
  opts?: {
    cursors?: SideCursor[]
  }
): string {
  const sortedCursors = [...(opts?.cursors ?? [])].sort((a, b) => a.offset - b.offset)
  let ci = 0
  let cloudOffset = 0
  const parts: string[] = []

  for (let idx = 0; idx < segs3.length; idx += 1) {
    const seg = segs3[idx]
    const segStart = cloudOffset
    const segEnd = cloudOffset + seg.cloudText.length
    cloudOffset = segEnd
    const isLast = idx === segs3.length - 1

    const localCursors: SideCursor[] = []
    if (side === 'cloud') {
      while (
        ci < sortedCursors.length &&
        (sortedCursors[ci].offset < segEnd ||
          (sortedCursors[ci].offset === segEnd && (isLast || seg.cloudText.length === 0)))
      ) {
        localCursors.push({
          ...sortedCursors[ci],
          offset: Math.max(0, sortedCursors[ci].offset - segStart)
        })
        ci += 1
      }
    }

    if (seg.kind === 'equal') {
      const txt = side === 'cloud' ? seg.cloudText : seg.localText
      if (side === 'cloud' && localCursors.length > 0) {
        parts.push(
          renderDiffSideHtml([{ kind: 'equal', text: txt }], 'old', mode, {
            oldText: txt,
            marks: [],
            cursors: localCursors,
            preserveEdgeWhitespace: true,
            allowEmpty: true
          })
        )
      } else if (txt) {
        parts.push(`<span class="tok-eq">${renderProseWithMath(txt, mode)}</span>`)
      }
      continue
    }

    if (seg.kind === 'cloud-edit') {
      if (side === 'cloud') {
        if (!seg.cloudText) {
          if (localCursors.length > 0) {
            parts.push(localCursors.map(renderInlineCollaboratorCursorHtml).join(''))
          }
          continue
        }
        const inner = renderDiffSideHtml([{ kind: 'del', text: seg.cloudText }], 'old', mode, {
          oldText: seg.cloudText,
          marks: [],
          cursors: localCursors,
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
        parts.push(
          `<span class="tw-cloud-new" title="☁️ 云端协作者后来新写/修改的内容（本地并未删改此处）">${inner}</span>`
        )
      } else if (seg.baseText) {
        const inner = renderDiffSideHtml([{ kind: 'del', text: seg.baseText }], 'old', mode, {
          oldText: seg.baseText,
          marks: [],
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
        parts.push(
          `<span class="tw-base-stale" title="原稿旧文（本地未曾修改此处，云端协作者已更新为左栏紫色内容）">${inner}</span>`
        )
      }
      continue
    }

    if (seg.kind === 'local-edit') {
      if (side === 'cloud') {
        if (!seg.cloudText && localCursors.length > 0) {
          parts.push(localCursors.map(renderInlineCollaboratorCursorHtml).join(''))
        } else if (seg.cloudText) {
          parts.push(
            renderDiffSideHtml([{ kind: 'del', text: seg.cloudText }], 'old', mode, {
              oldText: seg.cloudText,
              marks: [],
              cursors: localCursors,
              preserveEdgeWhitespace: true,
              allowEmpty: true
            })
          )
        }
      } else if (seg.localText) {
        parts.push(
          renderDiffSideHtml([{ kind: 'add', text: seg.localText }], 'new', mode, {
            oldText: '',
            marks: [],
            preserveEdgeWhitespace: true,
            allowEmpty: true
          })
        )
      }
      continue
    }

    // `seg.kind === 'conflict'`: both sides modified the exact same baseline span differently
    const baseClean = seg.baseText.replace(/\s+/g, ' ').trim().slice(0, 160)
    const tip = baseClean
      ? `⚡ 双方同时修改了此处 · 原稿基线为：${baseClean}`
      : '⚡ 双方在此同一位置各自写入了不同内容'
    if (side === 'cloud') {
      const inner = seg.cloudText
        ? renderDiffSideHtml([{ kind: 'del', text: seg.cloudText }], 'old', mode, {
            oldText: seg.cloudText,
            marks: [],
            cursors: localCursors,
            preserveEdgeWhitespace: true,
            allowEmpty: true
          })
        : localCursors.map(renderInlineCollaboratorCursorHtml).join('')
      if (inner) parts.push(`<span class="tw-conflict-cloud" title="${escapeHtml(tip)}">${inner}</span>`)
    } else if (seg.localText) {
      const inner = renderDiffSideHtml([{ kind: 'add', text: seg.localText }], 'new', mode, {
        oldText: '',
        marks: [],
        preserveEdgeWhitespace: true,
        allowEmpty: true
      })
      parts.push(`<span class="tw-conflict-local" title="${escapeHtml(tip)}">${inner}</span>`)
    }
  }

  if (side === 'cloud') {
    while (ci < sortedCursors.length) {
      parts.push(renderInlineCollaboratorCursorHtml(sortedCursors[ci]))
      ci += 1
    }
  }

  const joined = parts.join('').replace(/^\s+|\s+$/g, '')
  return joined || `<span class="tok-eq">${side === 'cloud' ? '（云端无此段）' : '（本地无此段）'}</span>`
}

export function renderThreeWayInlineHtml(
  segs3: ThreeWayDiffSegment[],
  opts: {
    hunkId: string
    mode: 'prose' | 'code'
    allowFold: boolean
    expanded: boolean
    cursors?: SideCursor[]
  }
): string {
  const sortedCursors = [...(opts.cursors ?? [])].sort((a, b) => a.offset - b.offset)
  let ci = 0
  let cloudOffset = 0
  const parts: string[] = []

  for (let idx = 0; idx < segs3.length; idx += 1) {
    const seg = segs3[idx]
    const segStart = cloudOffset
    const segEnd = cloudOffset + seg.cloudText.length
    cloudOffset = segEnd
    const isLast = idx === segs3.length - 1

    const localCursors: SideCursor[] = []
    while (
      ci < sortedCursors.length &&
      (sortedCursors[ci].offset < segEnd ||
        (sortedCursors[ci].offset === segEnd && (isLast || seg.cloudText.length === 0)))
    ) {
      localCursors.push({
        ...sortedCursors[ci],
        offset: Math.max(0, sortedCursors[ci].offset - segStart)
      })
      ci += 1
    }

    if (seg.kind === 'equal') {
      if (localCursors.length === 0 && opts.allowFold && !opts.expanded && seg.cloudText.length > 260) {
        if (idx === 0) {
          const tail = safeCutTailOutsideMath(seg.cloudText, 120)
          const hiddenWords = Math.max(1, Math.round((seg.cloudText.length - tail.length) / 6))
          parts.push(
            `<button class="fold-pill" data-action="expand-long-diff" data-hunk="${escapeHtml(opts.hunkId)}">前文 ${hiddenWords} 词</button><span class="tok-eq">${renderProseWithMath(tail, opts.mode)}</span>`
          )
          continue
        }
        if (idx === segs3.length - 1) {
          const head = safeCutHeadOutsideMath(seg.cloudText, 120)
          const hiddenWords = Math.max(1, Math.round((seg.cloudText.length - head.length) / 6))
          parts.push(
            `<span class="tok-eq">${renderProseWithMath(head, opts.mode)}</span><button class="fold-pill" data-action="expand-long-diff" data-hunk="${escapeHtml(opts.hunkId)}">后文 ${hiddenWords} 词</button>`
          )
          continue
        }
      }
      parts.push(
        renderDiffSideHtml([{ kind: 'equal', text: seg.cloudText }], 'old', opts.mode, {
          oldText: seg.cloudText,
          marks: [],
          cursors: localCursors,
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
      )
      continue
    }

    if (seg.kind === 'cloud-edit') {
      if (seg.baseText) {
        const staleHtml = renderDiffSideHtml([{ kind: 'del', text: seg.baseText }], 'old', opts.mode, {
          oldText: seg.baseText,
          marks: [],
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
        if (staleHtml) {
          parts.push(
            `<span class="tw-base-stale" title="原稿旧文（本地未改此处，同步后将替换为紫色云端新内容）">${staleHtml}</span>`
          )
        }
      }
      const cloudHtml = seg.cloudText
        ? renderDiffSideHtml([{ kind: 'del', text: seg.cloudText }], 'old', opts.mode, {
            oldText: seg.cloudText,
            marks: [],
            cursors: localCursors,
            preserveEdgeWhitespace: true,
            allowEmpty: true
          })
        : localCursors.map(renderInlineCollaboratorCursorHtml).join('')
      if (cloudHtml) {
        parts.push(
          `<span class="tw-cloud-new" title="☁️ 云端协作者新写/修改（本地未删改）">${cloudHtml}</span>`
        )
      }
      continue
    }

    if (seg.kind === 'local-edit') {
      const sub: WordDiffSegment[] = [
        ...(seg.cloudText ? [{ kind: 'del' as const, text: seg.cloudText }] : []),
        ...(seg.localText ? [{ kind: 'add' as const, text: seg.localText }] : [])
      ]
      parts.push(
        renderDiffInlineHtml(sub, {
          hunkId: opts.hunkId,
          mode: opts.mode,
          allowFold: false,
          expanded: true,
          ...(localCursors.length > 0
            ? { cursors: { refText: seg.cloudText, side: 'old', list: localCursors } }
            : {})
        })
      )
      continue
    }

    // Conflict
    const baseClean = seg.baseText.replace(/\s+/g, ' ').trim().slice(0, 160)
    const tip = baseClean ? `⚡ 双方同处修改 · 原稿基线：${baseClean}` : '⚡ 双方同处修改'
    const cHtml = seg.cloudText
      ? renderDiffSideHtml([{ kind: 'del', text: seg.cloudText }], 'old', opts.mode, {
          oldText: seg.cloudText,
          marks: [],
          cursors: localCursors,
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
      : localCursors.map(renderInlineCollaboratorCursorHtml).join('')
    const lHtml = seg.localText
      ? renderDiffSideHtml([{ kind: 'add', text: seg.localText }], 'new', opts.mode, {
          oldText: '',
          marks: [],
          preserveEdgeWhitespace: true,
          allowEmpty: true
        })
      : ''
    parts.push(
      `<span class="tw-inline-conflict" title="${escapeHtml(tip)}">` +
        `<span class="tw-conflict-cloud"><span class="tw-side-tag">☁️</span>${cHtml}</span>` +
        `<span class="tw-conflict-sep">⇄</span>` +
        `<span class="tw-conflict-local"><span class="tw-side-tag">✍️</span>${lHtml}</span>` +
        `</span>`
    )
  }

  while (ci < sortedCursors.length) {
    parts.push(renderInlineCollaboratorCursorHtml(sortedCursors[ci]))
    ci += 1
  }

  return parts.join('').replace(/^\s+|\s+$/g, '')
}

/**
 * Cut a prefix of `text` near `maxChars` without slicing inside an inline `$...$` span.
 */
function safeCutHeadOutsideMath(text: string, maxChars: number): string {
  let inMath = false
  let lastSafeSpace = -1
  for (let i = 0; i < Math.min(text.length, maxChars + 60); i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      inMath = !inMath
      if (text[i + 1] === '$') i++
      continue
    }
    if (!inMath && text[i] === ' ') {
      if (i <= maxChars) lastSafeSpace = i
      else if (lastSafeSpace === -1) {
        lastSafeSpace = i
        break
      }
    }
  }
  return lastSafeSpace > 10 ? text.slice(0, lastSafeSpace) : text.slice(0, maxChars)
}

/**
 * Cut a suffix of `text` near `maxChars` without slicing inside an inline `$...$` span.
 */
function safeCutTailOutsideMath(text: string, maxChars: number): string {
  const targetStart = Math.max(0, text.length - maxChars)
  let inMath = false
  let chosen = -1
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '$') {
      inMath = !inMath
      if (text[i + 1] === '$') i++
      continue
    }
    if (!inMath && text[i] === ' ' && i >= targetStart) {
      chosen = i + 1
      break
    }
  }
  return chosen > 0 && chosen < text.length ? text.slice(chosen) : text.slice(targetStart)
}
