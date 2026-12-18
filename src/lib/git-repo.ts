import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type {
  BaseRefMode,
  NonGitFolderHint,
  OtherFileChange,
  PaperBranchInfo,
  ReviewImageChange,
  TexImageRef
} from '../types'
import { buildUntrackedFileHunk, hashText, parseUnifiedDiff, type RawDiffHunk } from './diff-engine'

const execFileAsync = promisify(execFile)

export const TEXT_EXTS = new Set([
  '.tex',
  '.bib',
  '.sty',
  '.cls',
  '.bst',
  '.tikz',
  '.def',
  '.cfg',
  '.ltx',
  '.dtx'
])

export const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.pdf',
  '.svg',
  '.eps',
  '.webp',
  '.gif'
])

const BUILD_NOISE_EXTS = new Set([
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.toc',
  '.out',
  '.bbl',
  '.blg',
  '.nav',
  '.snm',
  '.vrb',
  '.xdv',
  '.dvi',
  '.lof',
  '.lot',
  '.idx',
  '.ind',
  '.ilg',
  '.bcf',
  '.run.xml',
  '.spl',
  '.brf'
])

export async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 24 * 1024 * 1024
  })
  return stdout
}

export function isIgnoredArtifact(relPath: string, mainTex?: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  const base = path.posix.basename(norm)
  const lower = norm.toLowerCase()
  const baseLower = base.toLowerCase()

  if (
    baseLower === '.ds_store' ||
    baseLower === 'thumbs.db' ||
    baseLower.endsWith('.revise-review.json') ||
    baseLower.endsWith('.synctex.gz') ||
    baseLower.endsWith('.synctex(busy)') ||
    baseLower.endsWith('.run.xml')
  ) {
    return true
  }

  const segs = lower.split('/')
  if (
    segs.includes('_build') ||
    segs.includes('.git') ||
    segs.includes('node_modules') ||
    segs[0] === 'review_history'
  ) {
    return true
  }

  const ext = path.posix.extname(baseLower)
  if (BUILD_NOISE_EXTS.has(ext)) return true

  // Exclude compiled manuscript output PDF matching mainTex (while keeping figure PDFs!)
  if (ext === '.pdf' && mainTex) {
    const mainNorm = mainTex.replace(/\\/g, '/').replace(/^\.\//, '')
    const mainPdf = mainNorm.replace(/\.tex$/i, '.pdf').toLowerCase()
    const mainBasePdf = path.posix.basename(mainPdf)
    if (lower === mainPdf || lower === mainBasePdf) {
      return true
    }
  }
  return false
}

export function classifyFile(
  relPath: string,
  mainTex?: string
): 'ignored' | 'text' | 'image' | 'other' {
  if (isIgnoredArtifact(relPath, mainTex)) return 'ignored'
  const ext = path.posix.extname(relPath).toLowerCase()
  if (TEXT_EXTS.has(ext)) return 'text'
  if (IMAGE_EXTS.has(ext)) return 'image'
  return 'other'
}

export function detectMainTexInDir(dirPath: string): string {
  const candidates = ['source/main.tex', 'main.tex', 'source/sn-article.tex', 'manuscript.tex', 'paper.tex']
  for (const c of candidates) {
    if (fs.existsSync(path.join(dirPath, c))) return c
  }

  // Fallback: pick first .tex containing \documentclass in root or common subdirectories
  for (const sub of ['.', 'source', 'src', 'tex', 'paper']) {
    const scanDir = sub === '.' ? dirPath : path.join(dirPath, sub)
    if (!fs.existsSync(scanDir)) continue
    try {
      const texFiles = fs
        .readdirSync(scanDir)
        .filter((f) => f.toLowerCase().endsWith('.tex'))
        .sort()
      for (const f of texFiles) {
        const full = path.join(scanDir, f)
        try {
          const head = fs.readFileSync(full, 'utf8').slice(0, 4096)
          if (/\\documentclass\b/.test(head)) {
            return sub === '.' ? f : `${sub}/${f}`
          }
        } catch {
          // ignore
        }
      }
      if (texFiles.length > 0) {
        return sub === '.' ? texFiles[0] : `${sub}/${texFiles[0]}`
      }
    } catch {
      // ignore
    }
  }

  return 'main.tex'
}

export function isLikelyLatexDir(dirPath: string): boolean {
  if (!dirPath || !fs.existsSync(dirPath)) return false
  for (const sub of ['.', 'source', 'src', 'tex', 'paper']) {
    const scanDir = sub === '.' ? dirPath : path.join(dirPath, sub)
    if (!fs.existsSync(scanDir)) continue
    try {
      const entries = fs.readdirSync(scanDir)
      if (entries.some((f) => f.toLowerCase().endsWith('.tex'))) return true
    } catch {
      // ignore
    }
  }
  return false
}

export function inspectNonGitLatexDir(dirPath: string): NonGitFolderHint | null {
  const abs = path.resolve(dirPath)
  if (!fs.existsSync(abs) || fs.existsSync(path.join(abs, '.git'))) return null
  let texCount = 0
  for (const sub of ['.', 'source', 'src', 'tex', 'paper']) {
    const scanDir = sub === '.' ? abs : path.join(abs, sub)
    if (!fs.existsSync(scanDir)) continue
    try {
      texCount += fs.readdirSync(scanDir).filter((f) => f.toLowerCase().endsWith('.tex')).length
    } catch {
      // ignore
    }
  }
  if (texCount === 0) return null
  return {
    path: abs,
    name: path.basename(abs),
    mainTex: detectMainTexInDir(abs),
    texCount
  }
}

const DEFAULT_LATEX_GITIGNORE = `# LaTeX build artifacts
*.aux
*.bbl
*.blg
*.fdb_latexmk
*.fls
*.log
*.out
*.synctex.gz
*.toc
*.lof
*.lot
*.nav
*.snm
*.vrb
*.xdv
*.dvi
*.bcf
*.run.xml
_build/
.DS_Store
`

/**
 * One-click Git baseline initialization for a non-Git local LaTeX folder.
 * Creates an initial baseline commit on `main` (without touching user files) so
 * diffs, branches, and safe rollback snapshots work immediately.
 */
export async function initGitBaselineRepo(
  dirPath: string,
  initialBranch = 'main'
): Promise<{ ok: boolean; repoRoot?: string; error?: string }> {
  const abs = path.resolve(dirPath)
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `Directory does not exist: ${abs}` }
  }
  if (fs.existsSync(path.join(abs, '.git'))) {
    return { ok: true, repoRoot: abs }
  }
  try {
    await runGit(abs, ['init', '-b', initialBranch])
    const giPath = path.join(abs, '.gitignore')
    if (!fs.existsSync(giPath)) {
      fs.writeFileSync(giPath, DEFAULT_LATEX_GITIGNORE, 'utf8')
    }
    await runGit(abs, ['add', '-A'])
    try {
      await runGit(abs, ['commit', '-m', 'Initial manuscript baseline'])
    } catch {
      // Handle machines with unset global git user.name / user.email
      await runGit(abs, [
        '-c',
        'user.name=LaTeX Revise Studio',
        '-c',
        'user.email=author@local',
        'commit',
        '-m',
        'Initial manuscript baseline'
      ])
    }
    return { ok: true, repoRoot: abs }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export type ParsedGitWorktree = {
  path: string
  head: string
  branch: string | null
  detached: boolean
  bare: boolean
}

export function parseWorktreeListPorcelain(output: string): ParsedGitWorktree[] {
  const blocks = output.replace(/\r\n/g, '\n').trim().split(/\n\n+/)
  const out: ParsedGitWorktree[] = []
  for (const blk of blocks) {
    if (!blk.trim()) continue
    let wtPath = ''
    let head = ''
    let branch: string | null = null
    let detached = false
    let bare = false
    for (const rawLine of blk.split('\n')) {
      const line = rawLine.trim()
      if (line.startsWith('worktree ')) {
        wtPath = line.slice(9).trim()
      } else if (line.startsWith('HEAD ')) {
        head = line.slice(5).trim()
      } else if (line.startsWith('branch ')) {
        const ref = line.slice(7).trim()
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'detached') {
        detached = true
      } else if (line === 'bare') {
        bare = true
      }
    }
    if (wtPath) {
      out.push({ path: path.resolve(wtPath), head, branch, detached, bare })
    }
  }
  return out
}

export async function detectDefaultBranch(cwd: string): Promise<string> {
  for (const cand of ['main', 'master']) {
    try {
      await runGit(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${cand}`])
      return cand
    } catch {
      // try next
    }
  }
  try {
    const sym = (await runGit(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD'])).trim()
    const m = /refs\/remotes\/origin\/(.+)$/.exec(sym)
    if (m) return m[1]
  } catch {
    // ignore
  }
  try {
    const cur = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (cur && cur !== 'HEAD') return cur
  } catch {
    // ignore
  }
  return 'main'
}

export async function getWorktreeDirtyCount(worktreePath: string, mainTex?: string): Promise<number> {
  try {
    const raw = await runGit(worktreePath, ['status', '--porcelain=v1', '-uall'])
    let count = 0
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const filePart = line.slice(3).trim()
      const target = filePart.includes(' -> ') ? filePart.split(' -> ').pop()!.trim() : filePart
      const unquoted = target.replace(/^"(.*)"$/, '$1')
      if (!isIgnoredArtifact(unquoted, mainTex)) {
        count += 1
      }
    }
    return count
  } catch {
    return 0
  }
}

export async function inspectRepoBranches(
  anyPathInRepo: string,
  workspaceMap: Map<string, string> = new Map(),
  mainTex?: string
): Promise<{
  repoRoot: string
  defaultBranch: string
  worktrees: ParsedGitWorktree[]
  branches: PaperBranchInfo[]
}> {
  const abs = path.resolve(anyPathInRepo)
  let worktrees: ParsedGitWorktree[] = []
  try {
    const porcelain = await runGit(abs, ['worktree', 'list', '--porcelain'])
    worktrees = parseWorktreeListPorcelain(porcelain)
  } catch {
    // Fallback single-repo
    let head = ''
    let branch: string | null = null
    try {
      head = (await runGit(abs, ['rev-parse', 'HEAD'])).trim()
      branch = (await runGit(abs, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    } catch {
      // ignore
    }
    worktrees = [{ path: abs, head, branch, detached: branch === 'HEAD', bare: false }]
  }

  const repoRoot = worktrees[0]?.path ?? abs
  const defaultBranch = await detectDefaultBranch(repoRoot)
  const resolvedMainTex = mainTex || detectMainTexInDir(repoRoot)

  const wtByBranch = new Map<string, ParsedGitWorktree>()
  for (const wt of worktrees) {
    if (wt.branch && !wtByBranch.has(wt.branch)) {
      wtByBranch.set(wt.branch, wt)
    }
  }

  const rawBranches: { name: string; head: string }[] = []
  try {
    const refOut = await runGit(repoRoot, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)\t%(objectname:short)',
      'refs/heads'
    ])
    for (const line of refOut.split('\n')) {
      if (!line.trim()) continue
      const [name, head] = line.split('\t')
      if (name) rawBranches.push({ name: name.trim(), head: (head || '').trim() })
    }
  } catch {
    for (const wt of worktrees) {
      if (wt.branch) rawBranches.push({ name: wt.branch, head: wt.head.slice(0, 7) })
    }
  }

  const branches: PaperBranchInfo[] = []
  const seenNames = new Set<string>()
  for (const item of rawBranches) {
    seenNames.add(item.name)
    const wt = wtByBranch.get(item.name) ?? null
    const isMainWorktree = Boolean(wt && wt.path === repoRoot)
    const dirtyCount = wt ? await getWorktreeDirtyCount(wt.path, resolvedMainTex) : 0
    let aheadCount = 0
    let behindCount = 0
    if (item.name !== defaultBranch) {
      try {
        const counts = (
          await runGit(repoRoot, ['rev-list', '--left-right', '--count', `${defaultBranch}...${item.name}`])
        ).trim()
        const [b, a] = counts.split(/\s+/).map((x) => Number(x) || 0)
        behindCount = b
        aheadCount = a
      } catch {
        // ignore
      }
    }
    branches.push({
      name: item.name,
      ref: item.name,
      isDefault: item.name === defaultBranch,
      isCurrent: Boolean(wt && wt.path === abs),
      headCommit: item.head,
      worktreePath: wt ? wt.path : null,
      workspaceId: wt ? (workspaceMap.get(wt.path) ?? null) : null,
      isMainWorktree,
      isDirty: dirtyCount > 0,
      dirtyCount,
      aheadCount,
      behindCount
    })
  }

  // Also include any detached worktrees so nothing is hidden
  for (const wt of worktrees) {
    if (!wt.branch && !wt.bare) {
      const name = `detached@${wt.head.slice(0, 7) || 'HEAD'}`
      if (seenNames.has(name)) continue
      const dirtyCount = await getWorktreeDirtyCount(wt.path, resolvedMainTex)
      branches.push({
        name,
        ref: wt.head || 'HEAD',
        isDefault: false,
        isCurrent: wt.path === abs,
        headCommit: wt.head.slice(0, 7),
        worktreePath: wt.path,
        workspaceId: workspaceMap.get(wt.path) ?? null,
        isMainWorktree: wt.path === repoRoot,
        isDirty: dirtyCount > 0,
        dirtyCount
      })
    }
  }

  // Sort: non-default worktrees first (revise/* boosted), then non-default branches, then default branch last unless dirty
  branches.sort((a, b) => {
    const score = (x: PaperBranchInfo) => {
      if (!x.isDefault && x.worktreePath) return 0
      if (!x.isDefault) return 1
      return x.isDirty ? 2 : 3
    }
    const diff = score(a) - score(b)
    if (diff !== 0) return diff
    return a.name.localeCompare(b.name)
  })

  return { repoRoot, defaultBranch, worktrees, branches }
}

export async function resolveBaseCommit(opts: {
  cwd: string
  defaultBranch: string
  targetRef: string
  baseMode: BaseRefMode
  customBaseRef?: string
  changelogBaseCommit?: string | null
}): Promise<{ baseCommit: string; baseMode: BaseRefMode; baseLabel: string }> {
  const { cwd, defaultBranch, targetRef, customBaseRef, changelogBaseCommit } = opts
  let mode: BaseRefMode = opts.baseMode || 'merge-base'

  const revParse = async (ref: string): Promise<string | null> => {
    try {
      const sha = (await runGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()
      return sha || null
    } catch {
      return null
    }
  }

  if (mode === 'custom' && customBaseRef?.trim()) {
    const sha = await revParse(customBaseRef.trim())
    if (sha) {
      return {
        baseCommit: sha,
        baseMode: 'custom',
        baseLabel: `${customBaseRef.trim()} (${sha.slice(0, 7)})`
      }
    }
    mode = 'merge-base'
  }

  if (mode === 'changelog' && changelogBaseCommit?.trim()) {
    const sha = await revParse(changelogBaseCommit.trim())
    if (sha) {
      return {
        baseCommit: sha,
        baseMode: 'changelog',
        baseLabel: `台账基线 (${sha.slice(0, 7)})`
      }
    }
    mode = 'merge-base'
  }

  if (mode === 'default-branch') {
    const sha = await revParse(defaultBranch)
    if (sha) {
      return {
        baseCommit: sha,
        baseMode: 'default-branch',
        baseLabel: `最新 ${defaultBranch} (${sha.slice(0, 7)})`
      }
    }
  }

  // Default: merge-base between defaultBranch and targetRef
  try {
    const mb = (await runGit(cwd, ['merge-base', defaultBranch, targetRef])).trim()
    if (mb) {
      const defSha = await revParse(defaultBranch)
      const sameAsDefault = defSha === mb
      return {
        baseCommit: mb,
        baseMode: 'merge-base',
        baseLabel: sameAsDefault
          ? `${defaultBranch} 分叉点 (${mb.slice(0, 7)})`
          : `分叉点 ${mb.slice(0, 7)}（${defaultBranch} 有新提交）`
      }
    }
  } catch {
    // Fall through
  }

  // Fallback chain: defaultBranch -> changelogBaseCommit -> HEAD~1 -> HEAD
  const fallbackDefault = await revParse(defaultBranch)
  if (fallbackDefault) {
    return {
      baseCommit: fallbackDefault,
      baseMode: 'default-branch',
      baseLabel: `最新 ${defaultBranch} (${fallbackDefault.slice(0, 7)})`
    }
  }
  if (changelogBaseCommit) {
    const chSha = await revParse(changelogBaseCommit)
    if (chSha) {
      return {
        baseCommit: chSha,
        baseMode: 'changelog',
        baseLabel: `台账基线 (${chSha.slice(0, 7)})`
      }
    }
  }
  const headParent = await revParse(`${targetRef}~1`)
  if (headParent) {
    return {
      baseCommit: headParent,
      baseMode: 'custom',
      baseLabel: `上一提交 (${headParent.slice(0, 7)})`
    }
  }
  const head = (await revParse(targetRef)) || 'HEAD'
  return {
    baseCommit: head,
    baseMode: 'merge-base',
    baseLabel: `${head.slice(0, 7)}`
  }
}

type NameStatusEntry = {
  status: 'A' | 'M' | 'D' | 'R'
  file: string
  oldFile?: string
}

function parseNameStatusZ(raw: string): NameStatusEntry[] {
  const parts = raw.split('\0')
  const entries: NameStatusEntry[] = []
  let i = 0
  while (i < parts.length) {
    const tok = parts[i]
    if (!tok) {
      i += 1
      continue
    }
    const code = tok[0]
    if (code === 'R' || code === 'C') {
      const oldFile = parts[i + 1]
      const newFile = parts[i + 2]
      if (oldFile && newFile) {
        entries.push({ status: code === 'R' ? 'R' : 'A', oldFile, file: newFile })
      }
      i += 3
    } else if (code === 'A' || code === 'M' || code === 'D' || code === 'T') {
      const file = parts[i + 1]
      if (file) {
        entries.push({ status: code === 'T' ? 'M' : code, file })
      }
      i += 2
    } else {
      i += 2
    }
  }
  return entries
}

async function gitBlobSize(cwd: string, ref: string, relFile: string): Promise<number | undefined> {
  try {
    const out = (await runGit(cwd, ['cat-file', '-s', `${ref}:${relFile}`])).trim()
    const n = Number(out)
    return Number.isFinite(n) ? n : undefined
  } catch {
    return undefined
  }
}

async function gitBlobHash(cwd: string, ref: string, relFile: string): Promise<string | undefined> {
  try {
    const out = (await runGit(cwd, ['rev-parse', '--verify', `${ref}:${relFile}`])).trim()
    return out || undefined
  } catch {
    return undefined
  }
}

function fileSha1(absPath: string): string {
  try {
    const st = fs.statSync(absPath)
    if (st.size <= 16 * 1024 * 1024) {
      return crypto.createHash('sha1').update(fs.readFileSync(absPath)).digest('hex').slice(0, 16)
    }
    return `${st.size}:${Math.floor(st.mtimeMs)}`
  } catch {
    return ''
  }
}

/**
 * Scan `.tex` files in the worktree (or a read-only git branch) to find `\includegraphics` citations
 * pointing to each changed image file.
 */
export async function findTexImageReferences(
  cwd: string,
  imageFiles: string[],
  targetRef: string,
  isReadOnly: boolean
): Promise<Map<string, TexImageRef[]>> {
  const result = new Map<string, TexImageRef[]>()
  for (const img of imageFiles) result.set(img, [])
  if (imageFiles.length === 0) return result

  // Collect all .tex files to scan
  const texSources: { relPath: string; content: string }[] = []
  if (isReadOnly) {
    try {
      const ls = await runGit(cwd, ['ls-tree', '-r', '--name-only', targetRef])
      const texFiles = ls
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.toLowerCase().endsWith('.tex'))
        .slice(0, 80)
      for (const rel of texFiles) {
        try {
          const content = await runGit(cwd, ['show', `${targetRef}:${rel}`])
          texSources.push({ relPath: rel, content })
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  } else {
    const visited = new Set<string>()
    const walk = (dir: string, depth: number) => {
      if (depth > 4 || texSources.length >= 80) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === '_build' || e.name === 'node_modules') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          walk(full, depth + 1)
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.tex')) {
          const rel = path.relative(cwd, full).replace(/\\/g, '/')
          if (visited.has(rel)) continue
          visited.add(rel)
          try {
            const st = fs.statSync(full)
            if (st.size <= 4 * 1024 * 1024) {
              texSources.push({ relPath: rel, content: fs.readFileSync(full, 'utf8') })
            }
          } catch {
            // ignore
          }
        }
      }
    }
    walk(cwd, 0)
  }

  const normalizedTargets = imageFiles.map((file) => {
    const norm = file.replace(/\\/g, '/')
    const noExt = norm.replace(/\.[^/.]+$/, '')
    const base = path.posix.basename(norm)
    const baseNoExt = base.replace(/\.[^/.]+$/, '')
    return { file, norm: norm.toLowerCase(), noExt: noExt.toLowerCase(), base: base.toLowerCase(), baseNoExt: baseNoExt.toLowerCase() }
  })

  const includeRe = /\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g

  for (const src of texSources) {
    const lines = src.content.replace(/\r\n/g, '\n').split('\n')
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx]
      // Skip commented-out lines
      if (/^\s*%/.test(lineText)) continue
      const uncommented = lineText.replace(/(?<!\\)%.*$/, '')
      if (!uncommented.includes('includegraphics')) continue
      includeRe.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = includeRe.exec(uncommented)) !== null) {
        const rawRef = m[1].trim().replace(/^\.\//, '').replace(/\\/g, '/').toLowerCase()
        if (!rawRef) continue
        const rawRefNoExt = rawRef.replace(/\.[^/.]+$/, '')
        const rawBase = path.posix.basename(rawRef)
        const rawBaseNoExt = rawBase.replace(/\.[^/.]+$/, '')
        for (const t of normalizedTargets) {
          const matched =
            t.norm === rawRef ||
            t.noExt === rawRefNoExt ||
            t.norm.endsWith(`/${rawRef}`) ||
            t.noExt.endsWith(`/${rawRefNoExt}`) ||
            (rawBase === t.base && rawRef.includes('/') === false) ||
            (rawBaseNoExt === t.baseNoExt && rawRef.includes('/') === false)
          if (matched) {
            const list = result.get(t.file)!
            if (list.length < 12) {
              list.push({
                file: src.relPath,
                line: idx + 1,
                snippet: uncommented.trim().slice(0, 140)
              })
            }
          }
        }
      }
    }
  }

  return result
}

export type CollectedChanges = {
  rawHunks: RawDiffHunk[]
  imageChanges: ReviewImageChange[]
  otherFiles: OtherFileChange[]
}

/**
 * Zero-omission diff collector: captures tracked edits, deletions, renames, AND untracked files
 * across text sources, image assets (including vector PDF figures), and other non-ignored files.
 */
export async function collectAllChanges(opts: {
  cwd: string
  baseCommit: string
  targetRef: string
  isReadOnly: boolean
  mainTex?: string
  previousImages?: Map<string, ReviewImageChange>
}): Promise<CollectedChanges> {
  const { cwd, baseCommit, targetRef, isReadOnly, mainTex, previousImages } = opts
  const nameStatusArgs = isReadOnly
    ? ['diff', '--name-status', '-M', '-z', baseCommit, targetRef]
    : ['diff', '--name-status', '-M', '-z', baseCommit]

  let trackedEntries: NameStatusEntry[] = []
  try {
    const rawNs = await runGit(cwd, nameStatusArgs)
    trackedEntries = parseNameStatusZ(rawNs)
  } catch {
    trackedEntries = []
  }

  const untrackedFiles: string[] = []
  if (!isReadOnly) {
    try {
      const rawUntracked = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])
      for (const f of rawUntracked.split('\0')) {
        if (f) untrackedFiles.push(f)
      }
    } catch {
      // ignore
    }
  }

  const trackedTextFiles: string[] = []
  const untrackedTextFiles: string[] = []
  const imageRecords: {
    file: string
    oldFile?: string
    changeKind: 'added' | 'modified' | 'deleted' | 'renamed'
    isUntracked: boolean
  }[] = []
  const otherFiles: OtherFileChange[] = []

  const seenPaths = new Set<string>()

  for (const entry of trackedEntries) {
    const kind = classifyFile(entry.file, mainTex)
    if (kind === 'ignored') continue
    seenPaths.add(entry.file)
    const changeKind =
      entry.status === 'A'
        ? 'added'
        : entry.status === 'D'
          ? 'deleted'
          : entry.status === 'R'
            ? 'renamed'
            : 'modified'

    if (kind === 'text') {
      trackedTextFiles.push(entry.file)
    } else if (kind === 'image') {
      imageRecords.push({ file: entry.file, oldFile: entry.oldFile, changeKind, isUntracked: false })
    } else {
      let sizeBytes: number | undefined
      if (!isReadOnly && changeKind !== 'deleted') {
        try {
          sizeBytes = fs.statSync(path.join(cwd, entry.file)).size
        } catch {
          // ignore
        }
      }
      otherFiles.push({
        file: entry.file,
        ...(entry.oldFile ? { oldFile: entry.oldFile } : {}),
        changeKind,
        sizeBytes
      })
    }
  }

  for (const uf of untrackedFiles) {
    if (seenPaths.has(uf)) continue
    const kind = classifyFile(uf, mainTex)
    if (kind === 'ignored') continue
    seenPaths.add(uf)

    if (kind === 'text') {
      untrackedTextFiles.push(uf)
    } else if (kind === 'image') {
      imageRecords.push({ file: uf, changeKind: 'added', isUntracked: true })
    } else {
      let sizeBytes: number | undefined
      try {
        sizeBytes = fs.statSync(path.join(cwd, uf)).size
      } catch {
        // ignore
      }
      otherFiles.push({ file: uf, changeKind: 'added', isUntracked: true, sizeBytes })
    }
  }

  // 1. Text hunks (tracked unified diff + synthesized untracked new files)
  const rawHunks: RawDiffHunk[] = []
  if (trackedTextFiles.length > 0) {
    try {
      const diffArgs = isReadOnly
        ? ['diff', '--unified=3', baseCommit, targetRef, '--', ...trackedTextFiles]
        : ['diff', '--unified=3', baseCommit, '--', ...trackedTextFiles]
      const rawDiff = await runGit(cwd, diffArgs)
      rawHunks.push(...parseUnifiedDiff(rawDiff))
    } catch {
      // ignore
    }
  }

  for (const uf of untrackedTextFiles.sort()) {
    const abs = path.join(cwd, uf)
    try {
      const st = fs.statSync(abs)
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
      const content = fs.readFileSync(abs, 'utf8')
      rawHunks.push(buildUntrackedFileHunk(uf, content))
    } catch {
      // ignore unreadable file
    }
  }

  // 2. First-class image changes with TeX reference lookup
  imageRecords.sort((a, b) => a.file.localeCompare(b.file))
  const refsMap = await findTexImageReferences(
    cwd,
    imageRecords.map((r) => r.file),
    targetRef,
    isReadOnly
  )

  const imageChanges: ReviewImageChange[] = []
  for (let i = 0; i < imageRecords.length; i += 1) {
    const rec = imageRecords[i]
    const imageId = `IMG${String(i + 1).padStart(2, '0')}`
    const ext = path.posix.extname(rec.file).toLowerCase().replace(/^\./, '')
    const format = ext === 'jpeg' ? 'jpg' : ext

    const oldLookupFile = rec.oldFile || rec.file
    const oldSizeBytes =
      rec.changeKind === 'added' ? undefined : await gitBlobSize(cwd, baseCommit, oldLookupFile)
    let newSizeBytes: number | undefined
    let newSig = ''

    if (rec.changeKind !== 'deleted') {
      if (isReadOnly) {
        newSizeBytes = await gitBlobSize(cwd, targetRef, rec.file)
        newSig = (await gitBlobHash(cwd, targetRef, rec.file)) || ''
      } else {
        const abs = path.join(cwd, rec.file)
        try {
          newSizeBytes = fs.statSync(abs).size
          newSig = fileSha1(abs)
        } catch {
          // ignore
        }
      }
    }

    const oldSig =
      rec.changeKind === 'added' ? '' : ((await gitBlobHash(cwd, baseCommit, oldLookupFile)) || '')
    const contentHash = hashText(`${rec.file}\0${rec.changeKind}\0${oldSig}\0${newSig}`)

    const prev = previousImages?.get(rec.file) ?? previousImages?.get(imageId)
    const contentChanged = Boolean(prev && prev.contentHash && prev.contentHash !== contentHash)
    const shouldReopen = Boolean(contentChanged && (prev?.status === 'accepted' || prev?.status === 'reverted'))

    imageChanges.push({
      imageId,
      file: rec.file,
      ...(rec.oldFile ? { oldFile: rec.oldFile } : {}),
      changeKind: rec.changeKind,
      format,
      ...(rec.isUntracked ? { isUntracked: true } : {}),
      ...(oldSizeBytes !== undefined ? { oldSizeBytes } : {}),
      ...(newSizeBytes !== undefined ? { newSizeBytes } : {}),
      texRefs: refsMap.get(rec.file) ?? [],
      status: shouldReopen ? 'pending' : (prev?.status ?? 'pending'),
      contentHash,
      ...(shouldReopen
        ? { reopenedAfterEdit: true }
        : !contentChanged && prev?.reopenedAfterEdit
          ? { reopenedAfterEdit: true }
          : {}),
      draftComment: prev?.draftComment ?? '',
      latestJobId: prev?.latestJobId
    })
  }

  otherFiles.sort((a, b) => a.file.localeCompare(b.file))
  return { rawHunks, imageChanges, otherFiles }
}

/**
 * Fast fingerprint over git refs + working-tree status + modified file mtimes/sizes,
 * used for live auto-sync detection and manual PDF staleness detection.
 */
export async function computeWorktreeFingerprint(opts: {
  cwd: string
  baseCommit: string
  targetRef: string
  isReadOnly: boolean
  mainTex?: string
}): Promise<string> {
  const { cwd, baseCommit, targetRef, isReadOnly, mainTex } = opts
  const pieces: string[] = [`base=${baseCommit}`, `target=${targetRef}`, `ro=${isReadOnly ? 1 : 0}`]
  try {
    const head = (await runGit(cwd, ['rev-parse', isReadOnly ? targetRef : 'HEAD'])).trim()
    pieces.push(`head=${head}`)
  } catch {
    // ignore
  }
  if (!isReadOnly) {
    try {
      const status = await runGit(cwd, ['status', '--porcelain=v1', '-uall'])
      const lines = status.split('\n').filter(Boolean).sort()
      for (const line of lines) {
        const filePart = line.slice(3).trim()
        const rel = (filePart.includes(' -> ') ? filePart.split(' -> ').pop()!.trim() : filePart).replace(
          /^"(.*)"$/,
          '$1'
        )
        if (isIgnoredArtifact(rel, mainTex)) continue
        const abs = path.join(cwd, rel)
        let statSig = 'missing'
        try {
          const st = fs.statSync(abs)
          statSig = `${st.size}:${Math.floor(st.mtimeMs)}`
        } catch {
          // deleted
        }
        pieces.push(`${line.slice(0, 2)}:${rel}:${statSig}`)
      }
    } catch {
      // ignore
    }
  }
  return crypto.createHash('sha1').update(pieces.join('\n')).digest('hex').slice(0, 16)
}

export async function createWorktreeForBranch(
  repoRoot: string,
  branchName: string
): Promise<{ worktreePath: string; alreadyExisted: boolean }> {
  const absRoot = path.resolve(repoRoot)
  const info = await inspectRepoBranches(absRoot)
  const existing = info.worktrees.find((w) => w.branch === branchName)
  if (existing) {
    return { worktreePath: existing.path, alreadyExisted: true }
  }

  const slug = path.basename(absRoot)
  const parent = path.dirname(absRoot)
  const safeBranch = branchName
    .replace(/^revise\//i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'branch'

  let candidate = path.join(parent, `${slug}-wt-${safeBranch}`)
  let suffix = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(parent, `${slug}-wt-${safeBranch}-${suffix}`)
    suffix += 1
  }

  await runGit(absRoot, ['worktree', 'add', candidate, branchName], 30_000)
  return { worktreePath: path.resolve(candidate), alreadyExisted: false }
}
