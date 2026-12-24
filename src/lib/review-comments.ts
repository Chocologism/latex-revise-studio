import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { CommentPdfMark, ReviewComment, ReviewDocument } from '../types'
import {
  getOriginalBuildTempDir,
  getOriginalPdfCachePath,
  getRepoCommentsCachePath
} from './storage-paths'

const execFileAsync = promisify(execFile)

const TEX_PATH = ['/opt/homebrew/bin', '/Library/TeX/texbin', '/usr/local/bin', '/usr/bin', '/bin']

function texEnv(): NodeJS.ProcessEnv {
  const cur = (process.env.PATH || '').split(':').filter(Boolean)
  return { ...process.env, PATH: [...new Set([...TEX_PATH, ...cur])].join(':') }
}

async function git(cwd: string, args: string[], maxBuffer = 32 * 1024 * 1024): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: 20_000, maxBuffer })
  return stdout
}

/* ----------------------------------------------------------- comments.json */

type RawThread = {
  anchor?: {
    file?: string
    line_start?: number
    line_end?: number
    col_start?: number
    col_end?: number
    text?: string
    line_context?: string
  }
  messages?: {
    content?: string
    timestamp?: number
    user?: { first_name?: string; last_name?: string; email?: string }
  }[]
  resolved?: boolean
}

/**
 * Locate the newest collaborator comments JSON, preferring the plugin's OS cache
 * written by the built-in Overleaf/CE sync bridge, with optional fallback to
 * `review_history/comments.json` if present in the repo.
 */
export async function findCommentsFile(worktreePath: string, repoRoot?: string): Promise<string | null> {
  const candidates = new Set<string>([
    getRepoCommentsCachePath(repoRoot || worktreePath),
    path.join(worktreePath, 'review_history', 'comments.json')
  ])
  try {
    const list = await git(worktreePath, ['worktree', 'list', '--porcelain'])
    for (const m of list.matchAll(/^worktree (.+)$/gm)) {
      const wt = m[1].trim()
      candidates.add(getRepoCommentsCachePath(wt))
      candidates.add(path.join(wt, 'review_history', 'comments.json'))
    }
  } catch {
    // not a git checkout; only the local copy applies
  }
  let best: { p: string; t: number } | null = null
  for (const p of candidates) {
    try {
      const t = fs.statSync(p).mtimeMs
      if (!best || t > best.t) best = { p, t }
    } catch {
      // missing
    }
  }
  return best?.p ?? null
}

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function authorName(u?: { first_name?: string; last_name?: string; email?: string }): string {
  const name = [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim()
  return name || u?.email?.split('@')[0] || 'Collaborator'
}

/** Find the anchor in the base revision: exact position first, else the nearest exact match. */
function locateInText(
  text: string,
  starts: number[],
  a: NonNullable<RawThread['anchor']>
): { start: number; end: number; located: boolean } {
  const ls = Math.max(1, a.line_start ?? 1)
  const cs = Math.max(1, a.col_start ?? 1)
  const expected = (starts[ls - 1] ?? 0) + cs - 1
  const needle = a.text ?? ''
  if (!needle) return { start: expected, end: expected + 1, located: false }
  if (text.startsWith(needle, expected)) return { start: expected, end: expected + needle.length, located: true }

  let bestIdx = -1
  let from = 0
  while (true) {
    const idx = text.indexOf(needle, from)
    if (idx < 0) break
    if (bestIdx < 0 || Math.abs(idx - expected) < Math.abs(bestIdx - expected)) bestIdx = idx
    from = idx + 1
  }
  // Very short anchors (a single symbol) only count when they stay close to the original spot
  if (bestIdx >= 0 && (needle.length >= 6 || Math.abs(bestIdx - expected) < 400)) {
    return { start: bestIdx, end: bestIdx + needle.length, located: true }
  }
  return { start: expected, end: expected + needle.length, located: false }
}

async function loadBaseCommitComments(
  worktreePath: string,
  baseCommit: string
): Promise<Record<string, RawThread> | null> {
  if (!baseCommit) return null
  try {
    const raw = await git(worktreePath, ['show', `${baseCommit}:review_history/comments.json`])
    const parsed = JSON.parse(raw) as Record<string, RawThread>
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function loadMirrorComments(
  repoRoot: string | undefined,
  worktreePath: string
): Promise<Record<string, RawThread> | null> {
  const cwd = repoRoot || worktreePath
  for (const ref of ['refs/revise-studio/remote-sync', 'refs/heads/overleaf/live']) {
    try {
      const raw = await git(cwd, ['show', `${ref}:review_history/comments.json`])
      const parsed = JSON.parse(raw) as Record<string, RawThread>
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // try next mirror ref
    }
  }
  return null
}

export async function loadReviewComments(
  doc: ReviewDocument,
  cloudDocs?: ReadonlyMap<string, { text: string }> | null
): Promise<{ sourcePath: string | null; comments: ReviewComment[] }> {
  const [sourcePath, baseRaw, mirrorRaw] = await Promise.all([
    findCommentsFile(doc.worktreePath, doc.repoRoot),
    loadBaseCommitComments(doc.worktreePath, doc.baseCommit),
    loadMirrorComments(doc.repoRoot, doc.worktreePath)
  ])
  let latestRaw: Record<string, RawThread> | null = null
  if (sourcePath) {
    try {
      latestRaw = JSON.parse(fs.readFileSync(sourcePath, 'utf8')) as Record<string, RawThread>
    } catch {
      latestRaw = null
    }
  }
  if (!latestRaw && mirrorRaw) {
    latestRaw = mirrorRaw
  }
  if (!latestRaw && !baseRaw) return { sourcePath, comments: [] }

  // Merge: keep resolved state & latest collaborator messages from newest comments.json,
  // while preferring baseCommit's exact pre-edit anchor coordinates/text so comments
  // stay accurately anchored on `doc.baseCommit` even after upstream sync shifts line numbers.
  const raw: Record<string, RawThread> = {}
  const activeSource = latestRaw ?? baseRaw!
  for (const [id, th] of Object.entries(activeSource)) {
    if (!th || typeof th !== 'object') continue
    const baseAnchor = baseRaw?.[id]?.anchor
    raw[id] = baseAnchor ? { ...th, anchor: baseAnchor } : th
  }

  const texDir = path.posix.dirname(doc.mainTex.replace(/\\/g, '/'))
  const fileCache = new Map<string, { text: string; starts: number[] } | null>()
  const readBase = async (repoRel: string) => {
    if (fileCache.has(repoRel)) return fileCache.get(repoRel)!
    let entry: { text: string; starts: number[] } | null = null
    if (doc.isLiveCloudBaseline && cloudDocs?.has(repoRel)) {
      const text = cloudDocs.get(repoRel)!.text
      entry = { text, starts: lineStartsOf(text) }
      fileCache.set(repoRel, entry)
      return entry
    }
    try {
      const text = await git(doc.worktreePath, ['show', `${doc.baseCommit}:${repoRel}`])
      entry = { text, starts: lineStartsOf(text) }
    } catch {
      entry = null
    }
    fileCache.set(repoRel, entry)
    return entry
  }

  const comments: ReviewComment[] = []
  for (const [id, th] of Object.entries(raw)) {
    if (!th || th.resolved) continue
    const a = th.anchor
    if (!a?.file) continue
    const repoRel = texDir && texDir !== '.' ? path.posix.join(texDir, a.file) : a.file
    const base = await readBase(repoRel)
    const messages = (th.messages ?? [])
      .filter((m) => m.content)
      .map((m) => ({ author: authorName(m.user), content: String(m.content), timestamp: m.timestamp ?? 0 }))
    if (messages.length === 0) continue

    let start = 0
    let end = 0
    let located = false
    let lineStart = a.line_start ?? 1
    let lineEnd = a.line_end ?? lineStart
    let colStart = a.col_start ?? 1
    let colEnd = a.col_end ?? colStart
    let lineText = a.line_context ?? ''
    if (base) {
      const r = locateInText(base.text, base.starts, a)
      start = r.start
      end = Math.max(r.end, r.start + 1)
      located = r.located
      // Re-derive line/col from the resolved offset so SyncTeX gets the true line
      let li = 0
      while (li + 1 < base.starts.length && base.starts[li + 1] <= start) li++
      lineStart = li + 1
      colStart = start - base.starts[li] + 1
      let le = li
      while (le + 1 < base.starts.length && base.starts[le + 1] <= end - 1) le++
      lineEnd = le + 1
      colEnd = end - base.starts[le]
      lineText = base.text.slice(base.starts[li], (base.starts[li + 1] ?? base.text.length + 1) - 1)
    }

    const c: ReviewComment = {
      id,
      file: repoRel,
      lineStart,
      lineEnd,
      colStart,
      colEnd,
      text: a.text ?? '',
      lineText,
      located,
      messages
    }

    if (base) {
      for (const h of doc.hunks) {
        if (h.file !== repoRel || h.oldLines <= 0) continue
        const hStart = base.starts[h.oldStart - 1] ?? 0
        const nextLine = base.starts[h.oldStart - 1 + h.oldLines]
        const hEnd = nextLine !== undefined ? nextLine - 1 : base.text.length
        if (start < hEnd && end > hStart) {
          c.hunkId = h.hunkId
          c.hunkOldStart = Math.max(start, hStart) - hStart
          c.hunkOldEnd = Math.min(end, hEnd) - hStart
          break
        }
      }
    }
    comments.push(c)
  }
  comments.sort((x, y) => x.file.localeCompare(y.file) || x.lineStart - y.lineStart || x.colStart - y.colStart)
  return { sourcePath, comments }
}

/* ------------------------------------------------------ original-text PDF */

export function computeCloudDocsStamp(
  cloudDocs: ReadonlyMap<string, { text: string }>,
  assetRef = ''
): string {
  const h = crypto.createHash('sha1')
  h.update(`asset:${assetRef}\0`)
  for (const rel of [...cloudDocs.keys()].sort()) {
    const body = cloudDocs.get(rel)?.text ?? ''
    h.update(`${rel}\0${body.length}\0`)
    h.update(body)
    h.update('\0')
  }
  return `live-cloud:${h.digest('hex').slice(0, 14)}`
}

export function originalBuildRoot(doc: ReviewDocument): string {
  const stampKey = doc.isLiveCloudBaseline ? 'live-cloud' : doc.baseCommit
  return getOriginalBuildTempDir(doc.repoRoot || doc.worktreePath, stampKey)
}

export function originalPdfTarget(doc: ReviewDocument): string {
  return getOriginalPdfCachePath(doc.repoRoot || doc.worktreePath, doc.branch)
}

function originalBuildPaths(doc: ReviewDocument) {
  const root = originalBuildRoot(doc)
  const texRel = doc.mainTex.replace(/\\/g, '/')
  const texDir = path.join(root, 'src', path.posix.dirname(texRel))
  const mainFile = path.posix.basename(texRel)
  const outDir = path.join(texDir, '_build')
  const pdf = path.join(outDir, mainFile.replace(/\.tex$/, '.pdf'))
  return { root, texDir, mainFile, outDir, pdf, stamp: path.join(root, 'BASE') }
}

export function readOriginalPdfBuiltStamp(doc: ReviewDocument): string | null {
  const p = originalBuildPaths(doc)
  try {
    if (!fs.existsSync(originalPdfTarget(doc)) || !fs.existsSync(p.stamp)) return null
    return fs.readFileSync(p.stamp, 'utf8').trim() || null
  } catch {
    return null
  }
}

export function originalPdfIsFresh(doc: ReviewDocument, expectedStamp?: string): boolean {
  const p = originalBuildPaths(doc)
  const targetStamp = expectedStamp || doc.cloudBaselineStamp || doc.baseCommit
  try {
    return (
      fs.existsSync(originalPdfTarget(doc)) &&
      fs.existsSync(p.pdf) &&
      fs.readFileSync(p.stamp, 'utf8').trim() === targetStamp
    )
  } catch {
    return false
  }
}

function copyMissingAssetsFromWorktree(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === '_build' || ent.name.startsWith('.revise')) continue
    const s = path.join(srcDir, ent.name)
    const d = path.join(dstDir, ent.name)
    if (ent.isDirectory()) {
      fs.mkdirSync(d, { recursive: true })
      copyMissingAssetsFromWorktree(s, d)
    } else if (ent.isFile() && !fs.existsSync(d)) {
      try {
        fs.mkdirSync(path.dirname(d), { recursive: true })
        fs.copyFileSync(s, d)
      } catch {
        // ignore unreadable auxiliary file
      }
    }
  }
}

/**
 * Compile the baseline manuscript PDF (either Live Overleaf `cloudDocs` when in Live Cloud mode,
 * or the exact Git `baseCommit` snapshot in historical/local mode) with SyncTeX for comment lookup.
 */
export async function buildOriginalPdf(
  doc: ReviewDocument,
  engine: 'pdflatex' | 'xelatex' | 'lualatex' = 'pdflatex',
  opts?: {
    cloudDocs?: ReadonlyMap<string, { text: string }> | null
    expectedStamp?: string
    archiveRef?: string
  }
): Promise<{ ok: boolean; pdfPath: string | null; summary: string; builtStamp?: string }> {
  const p = originalBuildPaths(doc)
  const srcRoot = path.join(p.root, 'src')
  fs.rmSync(p.root, { recursive: true, force: true })
  fs.mkdirSync(srcRoot, { recursive: true })
  const archiveCommit = opts?.archiveRef || doc.baseCommit
  const tarPath = path.join(p.root, 'base.tar')
  await execFileAsync('git', ['-C', doc.worktreePath, 'archive', '--format=tar', '-o', tarPath, archiveCommit], {
    timeout: 60_000
  })
  await execFileAsync('tar', ['-xf', tarPath, '-C', srcRoot], { timeout: 60_000 })
  fs.rmSync(tarPath, { force: true })

  // Overlay Live Overleaf / cached cloud manuscript text buffers when compiling Live Cloud baseline
  const cloudDocs = opts?.cloudDocs ?? null
  const isCloudBuild = Boolean(cloudDocs && cloudDocs.size > 0)
  if (isCloudBuild && cloudDocs) {
    // Backfill any newly added figure binaries not yet present in `archiveCommit` so `\includegraphics` resolves
    copyMissingAssetsFromWorktree(doc.worktreePath, srcRoot)
    for (const [relFile, cDoc] of cloudDocs.entries()) {
      const cleanRel = relFile.replace(/^\/+/, '')
      if (!cleanRel || cleanRel.includes('..')) continue
      const dest = path.join(srcRoot, cleanRel)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, cDoc.text, 'utf8')
    }
  }

  const engineFlag = engine === 'xelatex' ? '-xelatex' : engine === 'lualatex' ? '-lualatex' : '-pdf'
  let log = ''
  try {
    const r = await execFileAsync(
      'latexmk',
      [engineFlag, '-synctex=1', '-interaction=nonstopmode', `-outdir=${p.outDir}`, p.mainFile],
      { cwd: p.texDir, env: texEnv(), timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }
    )
    log = `${r.stdout}\n${r.stderr}`
  } catch (err) {
    // latexmk exits non-zero on warnings it cannot resolve; the PDF may still be fine
    log = err instanceof Error ? err.message : String(err)
  }
  if (!fs.existsSync(p.pdf)) {
    return { ok: false, pdfPath: null, summary: `Original PDF build failed: ${log.slice(-400)}` }
  }
  const builtStamp =
    opts?.expectedStamp ||
    (isCloudBuild && cloudDocs ? computeCloudDocsStamp(cloudDocs, archiveCommit) : doc.baseCommit)
  const target = originalPdfTarget(doc)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(p.pdf, target)
  fs.writeFileSync(p.stamp, builtStamp, 'utf8')
  const label = isCloudBuild ? 'live-cloud' : doc.baseCommit.slice(0, 7)
  return {
    ok: true,
    pdfPath: target,
    builtStamp,
    summary: `Original PDF built (${label}, ${engine})`
  }
}

export async function locateCommentsInOriginal(
  doc: ReviewDocument,
  comments: ReviewComment[],
  pythonBin: string,
  helperScript: string,
  pdfPathOverride?: string | null
): Promise<CommentPdfMark[]> {
  const p = originalBuildPaths(doc)
  const pdfPath = pdfPathOverride && fs.existsSync(pdfPathOverride) ? pdfPathOverride : originalPdfTarget(doc)
  if (!fs.existsSync(pdfPath) || comments.length === 0) return []
  const texRel = doc.mainTex.replace(/\\/g, '/')
  const hasSynctex = fs.existsSync(p.pdf)
  const items = comments
    .filter((c) => c.file === texRel)
    .map((c) => ({
      id: c.id,
      line: c.lineStart,
      colStart: c.colStart,
      colEnd: c.colEnd,
      text: c.text,
      lineText: c.lineText
    }))
  const payloadPath = path.join(os.tmpdir(), `lrs-locate-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(
    payloadPath,
    JSON.stringify({
      synctexPdf: hasSynctex ? p.pdf : null,
      texPath: hasSynctex ? path.join(p.texDir, p.mainFile) : null,
      items
    }),
    'utf8'
  )
  try {
    const { stdout } = await execFileAsync(pythonBin, [helperScript, 'locate', pdfPath, payloadPath], {
      env: texEnv(),
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024
    })
    const res = JSON.parse(stdout) as { ok: boolean; marks?: CommentPdfMark[] }
    return (res.marks ?? []).map((m) => ({ id: m.id, page: m.page, rects: m.rects }))
  } finally {
    fs.rmSync(payloadPath, { force: true })
  }
}
