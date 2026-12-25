import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { LiveDirectionKind } from '../types'
import { hashText, mergeNonConflictingCloudIntoLocal, type RawDiffHunk } from './diff-engine'
import { getRepoLiveAnchorDir, getRepoLiveSnapshotDir } from './storage-paths'

const STRUCTURAL_BOUNDARY_RE =
  /^\s*\\(?:chapter|section|subsection|subsubsection|paragraph|subparagraph|item(?![a-zA-Z@])|(?:begin|end)\{(?:figure|table|equation|align|eqnarray|gather|multline|abstract|itemize|enumerate)\*?\})(?![a-zA-Z@])/

/**
 * Split a LaTeX / BibTeX file into paragraph-sized blocks while guaranteeing
 * `splitIntoParagraphBlocks(text).join('') === text` byte-for-byte.
 */
export function splitIntoParagraphBlocks(text: string): string[] {
  if (!text) return []
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  if (lines.length === 0) return []

  const blocks: string[] = []
  let cur = ''
  let prevWasBlank = false

  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i]
    const isBlank = ln.trim().length === 0
    const isStructural = !isBlank && STRUCTURAL_BOUNDARY_RE.test(ln)

    if (isStructural) {
      if (cur.length > 0) {
        blocks.push(cur)
        cur = ''
      }
      blocks.push(ln)
      prevWasBlank = false
      continue
    }

    if (cur.length > 0 && prevWasBlank && !isBlank) {
      blocks.push(cur)
      cur = ln
    } else {
      cur += ln
    }
    prevWasBlank = isBlank
  }
  if (cur.length > 0) blocks.push(cur)
  return blocks
}

/** Exact Myers/LCS matching on block hashes to find unchanged anchor indices `[iA, iB]`. */
function matchBlockAnchors(a: string[], b: string[]): Array<[number, number]> {
  const ha = a.map((x) => hashText(x))
  const hb = b.map((x) => hashText(x))

  let prefix = 0
  while (prefix < ha.length && prefix < hb.length && ha[prefix] === hb[prefix]) {
    prefix += 1
  }
  let sufA = ha.length - 1
  let sufB = hb.length - 1
  while (sufA >= prefix && sufB >= prefix && ha[sufA] === hb[sufB]) {
    sufA -= 1
    sufB -= 1
  }

  const pairs: Array<[number, number]> = []
  for (let i = 0; i < prefix; i += 1) pairs.push([i, i])

  const midLenA = sufA - prefix + 1
  const midLenB = sufB - prefix + 1
  if (midLenA > 0 && midLenB > 0) {
    if (midLenA * midLenB <= 250_000) {
      const dp = new Int32Array((midLenA + 1) * (midLenB + 1))
      const stride = midLenB + 1
      for (let i = midLenA - 1; i >= 0; i -= 1) {
        const h1 = ha[prefix + i]
        for (let j = midLenB - 1; j >= 0; j -= 1) {
          if (h1 === hb[prefix + j]) {
            dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1
          } else {
            const down = dp[(i + 1) * stride + j]
            const right = dp[i * stride + (j + 1)]
            dp[i * stride + j] = down >= right ? down : right
          }
        }
      }
      let i = 0
      let j = 0
      while (i < midLenA && j < midLenB) {
        if (ha[prefix + i] === hb[prefix + j]) {
          pairs.push([prefix + i, prefix + j])
          i += 1
          j += 1
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
          i += 1
        } else {
          j += 1
        }
      }
    } else {
      // Linear-time unique-hash anchor fallback on huge files
      const countA = new Map<string, number>()
      const countB = new Map<string, number>()
      const idxB = new Map<string, number>()
      for (let i = prefix; i <= sufA; i += 1) countA.set(ha[i], (countA.get(ha[i]) ?? 0) + 1)
      for (let j = prefix; j <= sufB; j += 1) {
        countB.set(hb[j], (countB.get(hb[j]) ?? 0) + 1)
        idxB.set(hb[j], j)
      }
      let lastJ = prefix - 1
      for (let i = prefix; i <= sufA; i += 1) {
        const h = ha[i]
        if (countA.get(h) === 1 && countB.get(h) === 1) {
          const j = idxB.get(h)!
          if (j > lastJ) {
            pairs.push([i, j])
            lastJ = j
          }
        }
      }
    }
  }

  const tailCount = ha.length - 1 - sufA
  for (let k = 1; k <= tailCount; k += 1) {
    pairs.push([sufA + k, sufB + k])
  }
  return pairs
}

export type ThreeWayRegion = {
  direction: 'synced' | LiveDirectionKind
  baseText: string
  cloudText: string
  localText: string
  cloudStartLine: number
  localStartLine: number
}

export type AbsorbedParagraphRecord = {
  oldText: string
  newText: string
  localStartLine: number
}

export type ThreeWayReconcileResult = {
  nextBaseText: string
  nextLocalText: string
  localModified: boolean
  absorbed: AbsorbedParagraphRecord[]
  regions: ThreeWayRegion[]
}

function countLines(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) n += 1
  }
  return n
}

/**
 * Reconcile `(baseText, cloudText, localText)` at paragraph granularity:
 * - Paragraphs changed ONLY in `cloudText` (`local == base`) are classified `'cloud-to-local'`
 *   and, when `autoAbsorbUntouched` is true, patched directly into `nextLocalText` while leaving
 *   all `'local-to-cloud'` and `'bidirectional-conflict'` paragraphs 100% untouched!
 */
export function reconcileThreeWayDocument(opts: {
  baseText: string
  cloudText: string
  localText: string
  autoAbsorbUntouched: boolean
}): ThreeWayReconcileResult {
  const norm = (s: string) => s.replace(/\r\n/g, '\n')
  const baseNorm = norm(opts.baseText)
  const cloudNorm = norm(opts.cloudText)
  const localNorm = norm(opts.localText)

  const baseBlocks = splitIntoParagraphBlocks(baseNorm)
  const cloudBlocks = splitIntoParagraphBlocks(cloudNorm)
  const localBlocks = splitIntoParagraphBlocks(localNorm)

  const bcMap = new Map<number, number>(matchBlockAnchors(baseBlocks, cloudBlocks))
  const blMap = new Map<number, number>(matchBlockAnchors(baseBlocks, localBlocks))

  // Common 3-way anchor points where base[bi] == cloud[ci] == local[li] monotonically
  const anchors: Array<{ bi: number; ci: number; li: number }> = []
  let lastC = -1
  let lastL = -1
  for (let bi = 0; bi < baseBlocks.length; bi += 1) {
    const ci = bcMap.get(bi)
    const li = blMap.get(bi)
    if (ci !== undefined && li !== undefined && ci > lastC && li > lastL) {
      anchors.push({ bi, ci, li })
      lastC = ci
      lastL = li
    }
  }
  anchors.push({ bi: baseBlocks.length, ci: cloudBlocks.length, li: localBlocks.length })

  let prevB = 0
  let prevC = 0
  let prevL = 0
  const nextBaseParts: string[] = []
  const nextLocalParts: string[] = []
  const absorbed: AbsorbedParagraphRecord[] = []
  const regions: ThreeWayRegion[] = []
  let cloudLineCursor = 1
  let localLineCursor = 1
  let localModified = false

  const emitAtomicRegion = (bStr: string, cStr: string, lStr: string) => {
    if (!bStr && !cStr && !lStr) return

    if (cStr === lStr) {
      nextBaseParts.push(cStr)
      nextLocalParts.push(lStr)
      regions.push({
        direction: 'synced',
        baseText: cStr,
        cloudText: cStr,
        localText: lStr,
        cloudStartLine: cloudLineCursor,
        localStartLine: localLineCursor
      })
      cloudLineCursor += countLines(cStr)
      localLineCursor += countLines(lStr)
      return
    }

    const bTrim = stripTrailingNewline(bStr)
    const cTrim = stripTrailingNewline(cStr)
    const lTrim = stripTrailingNewline(lStr)

    if (cStr !== bStr && (lStr === bStr || (lTrim === bTrim && cTrim !== bTrim))) {
      // Pure incoming cloud edit on an untouched local paragraph!
      if (opts.autoAbsorbUntouched) {
        nextBaseParts.push(cStr)
        nextLocalParts.push(cStr)
        localModified = true
        absorbed.push({
          oldText: bStr,
          newText: cStr,
          localStartLine: localLineCursor
        })
        regions.push({
          direction: 'synced',
          baseText: cStr,
          cloudText: cStr,
          localText: cStr,
          cloudStartLine: cloudLineCursor,
          localStartLine: localLineCursor
        })
        cloudLineCursor += countLines(cStr)
        localLineCursor += countLines(cStr)
      } else {
        nextBaseParts.push(bStr)
        nextLocalParts.push(lStr)
        regions.push({
          direction: 'cloud-to-local',
          baseText: bStr,
          cloudText: cStr,
          localText: lStr,
          cloudStartLine: cloudLineCursor,
          localStartLine: localLineCursor
        })
        cloudLineCursor += countLines(cStr)
        localLineCursor += countLines(lStr)
      }
      return
    }

    if (lStr !== bStr && (cStr === bStr || (cTrim === bTrim && lTrim !== bTrim))) {
      // Pure local / AI Bot unpushed edit
      nextBaseParts.push(bStr)
      nextLocalParts.push(lStr)
      regions.push({
        direction: 'local-to-cloud',
        baseText: bStr,
        cloudText: cStr,
        localText: lStr,
        cloudStartLine: cloudLineCursor,
        localStartLine: localLineCursor
      })
      cloudLineCursor += countLines(cStr)
      localLineCursor += countLines(lStr)
      return
    }

    // Both cloud and local edited this same region differently
    nextBaseParts.push(bStr)
    nextLocalParts.push(lStr)
    regions.push({
      direction: 'bidirectional-conflict',
      baseText: bStr,
      cloudText: cStr,
      localText: lStr,
      cloudStartLine: cloudLineCursor,
      localStartLine: localLineCursor
    })
    cloudLineCursor += countLines(cStr)
    localLineCursor += countLines(lStr)
  }

  const emitGapRange = (
    b0: number,
    bEnd: number,
    c0: number,
    cEnd: number,
    l0: number,
    lEnd: number
  ) => {
    if (b0 >= bEnd && c0 >= cEnd && l0 >= lEnd) return

    // 1. Check for exact unilateral match seam separating adjacent cloud-only & local-only edits
    for (let bi = b0 + 1; bi < bEnd; bi += 1) {
      const prevLi = blMap.get(bi - 1)
      const curCi = bcMap.get(bi)
      if (
        prevLi !== undefined &&
        curCi !== undefined &&
        prevLi >= l0 &&
        prevLi + 1 <= lEnd &&
        curCi >= c0 &&
        curCi <= cEnd
      ) {
        emitGapRange(b0, bi, c0, curCi, l0, prevLi + 1)
        emitGapRange(bi, bEnd, curCi, cEnd, prevLi + 1, lEnd)
        return
      }
      const prevCi = bcMap.get(bi - 1)
      const curLi = blMap.get(bi)
      if (
        prevCi !== undefined &&
        curLi !== undefined &&
        prevCi >= c0 &&
        prevCi + 1 <= cEnd &&
        curLi >= l0 &&
        curLi <= lEnd
      ) {
        emitGapRange(b0, bi, c0, prevCi + 1, l0, curLi)
        emitGapRange(bi, bEnd, prevCi + 1, cEnd, curLi, lEnd)
        return
      }
    }

    // 2. When block counts match 1-to-1 across base, cloud, and local, reconcile each paragraph individually
    const bLen = bEnd - b0
    if (bLen > 1 && bLen === cEnd - c0 && bLen === lEnd - l0) {
      for (let k = 0; k < bLen; k += 1) {
        emitAtomicRegion(baseBlocks[b0 + k], cloudBlocks[c0 + k], localBlocks[l0 + k])
      }
      return
    }

    emitAtomicRegion(
      baseBlocks.slice(b0, bEnd).join(''),
      cloudBlocks.slice(c0, cEnd).join(''),
      localBlocks.slice(l0, lEnd).join('')
    )
  }

  for (const anc of anchors) {
    emitGapRange(prevB, anc.bi, prevC, anc.ci, prevL, anc.li)
    if (anc.bi < baseBlocks.length) {
      const blk = cloudBlocks[anc.ci]
      nextBaseParts.push(blk)
      nextLocalParts.push(blk)
      regions.push({
        direction: 'synced',
        baseText: blk,
        cloudText: blk,
        localText: blk,
        cloudStartLine: cloudLineCursor,
        localStartLine: localLineCursor
      })
      const nl = countLines(blk)
      cloudLineCursor += nl
      localLineCursor += nl
    }
    prevB = anc.bi + 1
    prevC = anc.ci + 1
    prevL = anc.li + 1
  }

  return {
    nextBaseText: nextBaseParts.join(''),
    nextLocalText: nextLocalParts.join(''),
    localModified,
    absorbed,
    regions
  }
}

function stripTrailingNewline(s: string): string {
  return s.endsWith('\n') ? s.slice(0, -1) : s
}

/**
 * Synthesize a 3-way-aware target document for `latexdiff(cloudText, targetText)` in Live Cloud mode:
 * - Unabsorbed online collaborator additions/edits (`cloud-to-local` paragraphs AND non-conflicting
 *   `cloud-edit` sentences inside `bidirectional-conflict` paragraphs) are preserved as `cloudText`
 *   so `Diff PDF` NEVER falsely marks collaborator additions as red strikethrough deletions (`\DIFdel`).
 * - Genuine local additions, deletions, and true overlapping edits remain intact so `Diff PDF`
 *   highlights ONLY what the local working draft actually changes relative to the Live Cloud manuscript.
 */
export function buildThreeWayLatexDiffTarget(opts: {
  baseText: string
  cloudText: string
  localText: string
}): string {
  const normBase = opts.baseText.replace(/\r\n/g, '\n')
  const normCloud = opts.cloudText.replace(/\r\n/g, '\n')
  const normLocal = opts.localText.replace(/\r\n/g, '\n')
  const reconciled = reconcileThreeWayDocument({
    baseText: normBase,
    cloudText: normCloud,
    localText: normLocal,
    autoAbsorbUntouched: false
  })
  const parts: string[] = []
  for (const reg of reconciled.regions) {
    if (reg.direction === 'synced' || reg.direction === 'cloud-to-local') {
      parts.push(reg.cloudText)
    } else if (reg.direction === 'local-to-cloud') {
      parts.push(reg.localText)
    } else {
      const merged = mergeNonConflictingCloudIntoLocal(reg.baseText, reg.cloudText, reg.localText)
      parts.push(merged.nextLocalText)
    }
  }
  return parts.join('')
}

/**
 * Build direct Left (Live Cloud) vs Right (Local Draft) diff hunks with exact
 * 3-way semantic `liveDirection` (`'local-to-cloud' | 'cloud-to-local' | 'bidirectional-conflict'`).
 */
export function buildLiveThreeWayHunks(opts: {
  file: string
  baseText: string
  cloudText: string
  localText: string
}): Array<{ rawHunk: RawDiffHunk; liveDirection: LiveDirectionKind }> {
  const reconciled = reconcileThreeWayDocument({
    baseText: opts.baseText,
    cloudText: opts.cloudText,
    localText: opts.localText,
    autoAbsorbUntouched: false
  })

  const cloudLinesAll = opts.cloudText.replace(/\r\n/g, '\n').split('\n')
  const out: Array<{ rawHunk: RawDiffHunk; liveDirection: LiveDirectionKind }> = []

  for (const reg of reconciled.regions) {
    if (reg.direction === 'synced') continue
    const baseClean = stripTrailingNewline(reg.baseText)
    const oldClean = stripTrailingNewline(reg.cloudText)
    const newClean = stripTrailingNewline(reg.localText)
    if (oldClean === newClean) continue

    const baseArr = baseClean ? baseClean.split('\n') : []
    const oldArr = oldClean ? oldClean.split('\n') : []
    const newArr = newClean ? newClean.split('\n') : []

    // Trim matching leading/trailing lines across ALL THREE (base, cloud, local) so 3-way alignment stays exact
    let lead = 0
    while (
      lead < baseArr.length &&
      lead < oldArr.length &&
      lead < newArr.length &&
      baseArr[lead] === oldArr[lead] &&
      oldArr[lead] === newArr[lead]
    ) {
      lead += 1
    }
    let tailBase = baseArr.length - 1
    let tailOld = oldArr.length - 1
    let tailNew = newArr.length - 1
    while (
      tailBase >= lead &&
      tailOld >= lead &&
      tailNew >= lead &&
      baseArr[tailBase] === oldArr[tailOld] &&
      oldArr[tailOld] === newArr[tailNew]
    ) {
      tailBase -= 1
      tailOld -= 1
      tailNew -= 1
    }

    const baseBody = baseArr.slice(lead, tailBase + 1)
    const oldBody = oldArr.slice(lead, tailOld + 1)
    const newBody = newArr.slice(lead, tailNew + 1)
    if (oldBody.length === 0 && newBody.length === 0) continue

    const oldStart = reg.cloudStartLine + lead
    const newStart = reg.localStartLine + lead
    const ctxBeforeStart = Math.max(0, oldStart - 3)
    const ctxBefore = cloudLinesAll.slice(ctxBeforeStart, Math.max(0, oldStart - 1)).join('\n')
    const afterLineIdx = oldStart - 1 + oldBody.length
    const ctxAfter = cloudLinesAll.slice(afterLineIdx, afterLineIdx + 2).join('\n')

    const baseJoined = baseBody.join('\n')
    const oldJoined = oldBody.join('\n')
    const newJoined = newBody.join('\n')
    let effectiveDirection: LiveDirectionKind = reg.direction
    if (
      oldJoined === baseJoined &&
      oldBody.length === baseBody.length &&
      (newJoined !== baseJoined || newBody.length !== baseBody.length)
    ) {
      effectiveDirection = 'local-to-cloud'
    } else if (
      newJoined === baseJoined &&
      newBody.length === baseBody.length &&
      (oldJoined !== baseJoined || oldBody.length !== baseBody.length)
    ) {
      effectiveDirection = 'cloud-to-local'
    }

    out.push({
      liveDirection: effectiveDirection,
      rawHunk: {
        file: opts.file,
        oldStart,
        oldLines: oldBody.length,
        newStart,
        newLines: newBody.length,
        oldText: oldJoined,
        newText: newJoined,
        baseText: baseJoined,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter
      }
    })
  }
  return out
}

function anchorFileKey(relFile: string): string {
  const h = crypto.createHash('sha1').update(relFile).digest('hex').slice(0, 12)
  const base = path.posix.basename(relFile).replace(/[^A-Za-z0-9._-]+/g, '_')
  return `${base}__${h}.anchor.txt`
}

export function readSyncedAnchorText(repoRoot: string, relFile: string): string | null {
  const p = path.join(getRepoLiveAnchorDir(repoRoot), anchorFileKey(relFile))
  if (!fs.existsSync(p)) return null
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

export function writeSyncedAnchorText(repoRoot: string, relFile: string, content: string): void {
  const dir = getRepoLiveAnchorDir(repoRoot)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, anchorFileKey(relFile))
    const tmp = `${p}.tmp.${process.pid}`
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, p)
  } catch {
    // non-fatal cache write
  }
}

type CloudSnapshotManifest = {
  updatedAt: number
  files: Record<string, string>
}

function snapshotFileKey(relFile: string): string {
  const h = crypto.createHash('sha1').update(relFile).digest('hex').slice(0, 12)
  const base = path.posix.basename(relFile).replace(/[^A-Za-z0-9._-]+/g, '_')
  return `${base}__${h}.cloud.txt`
}

function readSnapshotManifest(dir: string): CloudSnapshotManifest {
  const p = path.join(dir, 'manifest.json')
  if (!fs.existsSync(p)) return { updatedAt: 0, files: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<CloudSnapshotManifest>
    return {
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
    }
  } catch {
    return { updatedAt: 0, files: {} }
  }
}

function writeSnapshotManifest(dir: string, manifest: CloudSnapshotManifest): void {
  const p = path.join(dir, 'manifest.json')
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8')
  fs.renameSync(tmp, p)
}

export function writeCloudDocSnapshot(repoRoot: string, relFile: string, content: string): void {
  const dir = getRepoLiveSnapshotDir(repoRoot)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const fname = snapshotFileKey(relFile)
    const p = path.join(dir, fname)
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, p)
    const manifest = readSnapshotManifest(dir)
    manifest.updatedAt = Date.now()
    manifest.files[relFile] = fname
    writeSnapshotManifest(dir, manifest)
  } catch {
    // non-fatal cache write
  }
}

export function writeAllCloudDocSnapshots(
  repoRoot: string,
  docs: ReadonlyMap<string, { text: string }>
): void {
  if (docs.size === 0) return
  const dir = getRepoLiveSnapshotDir(repoRoot)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const nextFiles: Record<string, string> = {}
    for (const [relFile, doc] of docs.entries()) {
      const fname = snapshotFileKey(relFile)
      const p = path.join(dir, fname)
      const tmp = `${p}.tmp.${process.pid}.${Date.now()}`
      fs.writeFileSync(tmp, doc.text, 'utf8')
      fs.renameSync(tmp, p)
      nextFiles[relFile] = fname
    }
    writeSnapshotManifest(dir, {
      updatedAt: Date.now(),
      files: nextFiles
    })
  } catch {
    // non-fatal cache write
  }
}

export function readAllCloudDocSnapshots(
  repoRoot: string
): { docs: Map<string, { text: string }>; updatedAt: number } | null {
  const dir = getRepoLiveSnapshotDir(repoRoot)
  if (!fs.existsSync(dir)) return null
  const manifest = readSnapshotManifest(dir)
  const entries = Object.entries(manifest.files)
  if (entries.length === 0) return null
  const docs = new Map<string, { text: string }>()
  for (const [relFile, fname] of entries) {
    const p = path.join(dir, fname)
    if (!fs.existsSync(p)) continue
    try {
      docs.set(relFile, { text: fs.readFileSync(p, 'utf8') })
    } catch {
      // skip unreadable cached file
    }
  }
  if (docs.size === 0) return null
  return {
    docs,
    updatedAt: manifest.updatedAt || Date.now()
  }
}
