import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type {
  BaseRefMode,
  BranchCheckpoint,
  NonGitFolderHint,
  OtherFileChange,
  PaperBranchInfo,
  ReviewHunk,
  ReviewImageChange,
  TexImageRef
} from '../types'
import {
  buildUntrackedFileHunk,
  hashText,
  parseUnifiedDiff,
  type DiffProvenanceMap,
  type GitCommitMeta,
  type RawDiffHunk
} from './diff-engine'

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

  // Sort: active revision worktrees/branches (with commits ahead of default or dirty edits)
  // first, then idle 0-change worktrees/branches, then default branch last unless dirty.
  branches.sort((a, b) => {
    const hasChanges = (x: PaperBranchInfo) => (x.aheadCount ?? 0) > 0 || x.isDirty
    const score = (x: PaperBranchInfo) => {
      if (!x.isDefault && x.worktreePath && hasChanges(x)) return 0
      if (!x.isDefault && hasChanges(x)) return 1
      if (!x.isDefault && x.worktreePath) return 2
      if (!x.isDefault) return 3
      return x.isDirty ? 4 : 5
    }
    const diff = score(a) - score(b)
    if (diff !== 0) return diff
    const aheadDiff = (b.aheadCount ?? 0) - (a.aheadCount ?? 0)
    if (aheadDiff !== 0) return aheadDiff
    const dirtyDiff = (b.dirtyCount ?? 0) - (a.dirtyCount ?? 0)
    if (dirtyDiff !== 0) return dirtyDiff
    return a.name.localeCompare(b.name)
  })

  return { repoRoot, defaultBranch, worktrees, branches }
}

export function sanitizeCheckpointBranchSlug(branchName: string): string {
  const cleaned = branchName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return cleaned || 'branch'
}

export function suggestNextRoundBranchName(currentBranch: string): string {
  const trimmed = currentBranch.trim()
  if (!trimmed || trimmed === 'main' || trimmed === 'master' || trimmed === 'HEAD') {
    return 'revise/R1'
  }
  const m = /^(.*?)(\d+)$/.exec(trimmed)
  if (m) {
    return `${m[1]}${Number(m[2]) + 1}`
  }
  return `${trimmed}-r2`
}

export async function listBranchCheckpoints(
  cwd: string,
  branchName: string
): Promise<BranchCheckpoint[]> {
  const slug = sanitizeCheckpointBranchSlug(branchName)
  const prefix = `refs/tags/revise-pass/${slug}`
  try {
    const raw = await runGit(
      cwd,
      [
        'for-each-ref',
        '--format=%(refname:short)%09%(*objectname)%09%(objectname)%09%(creatordate:iso-strict)%09%(contents:subject)',
        prefix
      ],
      8_000
    )
    const checkpoints: BranchCheckpoint[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      const [tag, peeled, obj, createdAt = ''] = parts
      const subject = parts.slice(4).join('\t')
      const m = new RegExp(`^revise-pass/${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(\\d+)$`).exec(
        (tag || '').trim()
      )
      if (!m) continue
      const passNumber = Number(m[1])
      const commit = (peeled || obj || '').trim()
      if (!commit) continue
      const cleanSubject = subject.trim() || `Pass #${passNumber}`
      checkpoints.push({
        tag: tag.trim(),
        passNumber,
        commit,
        shortCommit: commit.slice(0, 7),
        label: cleanSubject,
        createdAt: createdAt.trim(),
        kind: /线上同步|Online sync|云端/i.test(cleanSubject) ? 'cloud-sync' : 'local'
      })
    }
    checkpoints.sort((a, b) => b.passNumber - a.passNumber)
    return checkpoints
  } catch {
    return []
  }
}

async function createAnnotatedTagSafe(
  cwd: string,
  tagName: string,
  targetRef: string,
  message: string
): Promise<void> {
  try {
    await runGit(cwd, ['tag', '-a', tagName, targetRef, '-m', message], 10_000)
  } catch {
    await runGit(
      cwd,
      [
        '-c',
        'user.name=LaTeX Revise Studio',
        '-c',
        'user.email=studio@local',
        'tag',
        '-a',
        tagName,
        targetRef,
        '-m',
        message
      ],
      10_000
    )
  }
}

export async function createPassCheckpointTag(
  cwd: string,
  branchName: string,
  targetRef = 'HEAD',
  label?: string
): Promise<BranchCheckpoint> {
  const existing = await listBranchCheckpoints(cwd, branchName)
  const slug = sanitizeCheckpointBranchSlug(branchName)
  const passNumber =
    existing.length > 0 ? Math.max(...existing.map((c) => c.passNumber)) + 1 : 1
  const tag = `revise-pass/${slug}/${passNumber}`
  const commit = (await runGit(cwd, ['rev-parse', '--verify', `${targetRef}^{commit}`])).trim()
  const cleanLabel = (label || '').replace(/[\r\n]+/g, ' ').trim() || `Pass #${passNumber}`
  await createAnnotatedTagSafe(cwd, tag, commit, cleanLabel)
  return {
    tag,
    passNumber,
    commit,
    shortCommit: commit.slice(0, 7),
    label: cleanLabel,
    createdAt: new Date().toISOString(),
    kind: /线上同步|Online sync|云端/i.test(cleanLabel) ? 'cloud-sync' : 'local'
  }
}

export async function createRoundArchiveTag(
  cwd: string,
  branchName: string,
  targetRef = 'HEAD',
  label?: string
): Promise<{ tag: string; commit: string }> {
  const slug = sanitizeCheckpointBranchSlug(branchName)
  const baseTag = `revise-round/${slug}-final`
  let tag = baseTag
  let suffix = 2
  while (true) {
    try {
      await runGit(cwd, ['show-ref', '--verify', '--quiet', `refs/tags/${tag}`])
      tag = `${baseTag}-${suffix}`
      suffix += 1
    } catch {
      break
    }
  }
  const commit = (await runGit(cwd, ['rev-parse', '--verify', `${targetRef}^{commit}`])).trim()
  const cleanLabel =
    (label || '').replace(/[\r\n]+/g, ' ').trim() || `Round archive: ${branchName}`
  await createAnnotatedTagSafe(cwd, tag, commit, cleanLabel)
  return { tag, commit }
}

export async function resolveBaseCommit(opts: {
  cwd: string
  defaultBranch: string
  targetRef: string
  baseMode: BaseRefMode
  customBaseRef?: string
  changelogBaseCommit?: string | null
  latestCheckpoint?: BranchCheckpoint | null
}): Promise<{ baseCommit: string; baseMode: BaseRefMode; baseLabel: string }> {
  const { cwd, defaultBranch, targetRef, customBaseRef, changelogBaseCommit, latestCheckpoint } = opts
  let mode: BaseRefMode = opts.baseMode || 'merge-base'

  const revParse = async (ref: string): Promise<string | null> => {
    try {
      const sha = (await runGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()
      return sha || null
    } catch {
      return null
    }
  }

  if (mode === 'last-pass') {
    const cpRef = latestCheckpoint?.commit || latestCheckpoint?.tag
    if (cpRef) {
      const sha = await revParse(cpRef)
      if (sha && latestCheckpoint) {
        const defaultLabel = `Pass #${latestCheckpoint.passNumber}`
        const customSuffix =
          latestCheckpoint.label && latestCheckpoint.label !== defaultLabel
            ? ` · ${latestCheckpoint.label}`
            : ''
        return {
          baseCommit: sha,
          baseMode: 'last-pass',
          baseLabel: `上次敲定 #${latestCheckpoint.passNumber}${customSuffix} (${sha.slice(0, 7)})`
        }
      }
    }
    mode = 'merge-base'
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
 * Resolve the active LaTeX compile tree starting from `mainTex` by recursively following
 * uncommented `\input`, `\include`, `\subfile`, and `\import`/`\subimport` statements.
 * Excludes orphan backup `.tex` drafts (e.g. `old_Main_v2.tex`) that are not part of the manuscript.
 */
function selectMainTexCompileTree(
  texSources: { relPath: string; content: string }[],
  mainTex?: string
): { relPath: string; content: string }[] {
  if (!mainTex?.trim() || texSources.length === 0) return texSources
  const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
  const mainNorm = normPath(mainTex.trim())
  const byLower = new Map<string, { relPath: string; content: string }>()
  for (const s of texSources) {
    byLower.set(normPath(s.relPath).toLowerCase(), s)
  }

  const root = byLower.get(mainNorm.toLowerCase())
  if (!root) return texSources

  const mainDir = path.posix.dirname(normPath(root.relPath))
  const ordered: { relPath: string; content: string }[] = []
  const visited = new Set<string>()
  const queue: { relPath: string; content: string }[] = [root]
  visited.add(normPath(root.relPath).toLowerCase())

  const inputRe = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g
  const importRe = /\\(?:sub)?import\*?\s*\{([^}]+)\}\s*\{([^}]+)\}/g

  const tryEnqueue = (candidate: string) => {
    const cleaned = normPath(candidate).replace(/^\/+/, '')
    if (!cleaned) return
    const variants = cleaned.toLowerCase().endsWith('.tex') ? [cleaned] : [`${cleaned}.tex`, cleaned]
    for (const v of variants) {
      const hit = byLower.get(v.toLowerCase())
      if (hit) {
        const key = normPath(hit.relPath).toLowerCase()
        if (!visited.has(key)) {
          visited.add(key)
          queue.push(hit)
        }
        return
      }
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!
    ordered.push(cur)
    const curDir = path.posix.dirname(normPath(cur.relPath))
    const lines = cur.content.replace(/\r\n/g, '\n').split('\n')
    for (const line of lines) {
      if (/^\s*%/.test(line)) continue
      const uncommented = line.replace(/(?<!\\)%.*$/, '')
      if (!uncommented.includes('\\')) continue

      inputRe.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = inputRe.exec(uncommented)) !== null) {
        const ref = m[1].trim()
        if (!ref) continue
        if (curDir !== '.') tryEnqueue(path.posix.join(curDir, ref))
        if (mainDir !== '.' && mainDir !== curDir) tryEnqueue(path.posix.join(mainDir, ref))
        tryEnqueue(ref)
      }

      importRe.lastIndex = 0
      while ((m = importRe.exec(uncommented)) !== null) {
        const dirPart = m[1].trim()
        const filePart = m[2].trim()
        if (!filePart) continue
        const joined = path.posix.join(dirPart, filePart)
        if (curDir !== '.') tryEnqueue(path.posix.join(curDir, joined))
        if (mainDir !== '.' && mainDir !== curDir) tryEnqueue(path.posix.join(mainDir, joined))
        tryEnqueue(joined)
      }
    }
  }

  return ordered
}

/**
 * Scan the active manuscript `.tex` tree (`mainTex` + its `\input`/`\include` subfiles)
 * in the worktree (or a read-only git branch) to find `\includegraphics` citations
 * pointing to each changed image file.
 */
export async function findTexImageReferences(
  cwd: string,
  imageFiles: string[],
  targetRef: string,
  isReadOnly: boolean,
  mainTex?: string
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

  const resolvedMainTex = mainTex || (!isReadOnly ? detectMainTexInDir(cwd) : undefined)
  const scanSources = selectMainTexCompileTree(texSources, resolvedMainTex)

  const normalizedTargets = imageFiles.map((file) => {
    const norm = file.replace(/\\/g, '/')
    const noExt = norm.replace(/\.[^/.]+$/, '')
    const base = path.posix.basename(norm)
    const baseNoExt = base.replace(/\.[^/.]+$/, '')
    return { file, norm: norm.toLowerCase(), noExt: noExt.toLowerCase(), base: base.toLowerCase(), baseNoExt: baseNoExt.toLowerCase() }
  })

  const includeRe = /\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g

  for (const src of scanSources) {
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
async function diffBaseCommitAgainstDiskFile(
  cwd: string,
  baseCommit: string,
  relFile: string
): Promise<RawDiffHunk[]> {
  const absDisk = path.join(cwd, relFile)
  if (!fs.existsSync(absDisk)) return []
  let baseContent = ''
  try {
    baseContent = await runGit(cwd, ['show', `${baseCommit}:${relFile}`])
  } catch {
    return []
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-shadow-diff-'))
  const tmpBase = path.join(tmpDir, 'base.txt')
  try {
    fs.writeFileSync(tmpBase, baseContent, 'utf8')
    let rawDiff = ''
    try {
      rawDiff = await runGit(cwd, ['diff', '--no-index', '--unified=3', '--', tmpBase, absDisk])
    } catch (err: unknown) {
      // `git diff --no-index` exits with code 1 when files differ and puts unified diff on stdout
      const e = err as { stdout?: string }
      rawDiff = typeof e?.stdout === 'string' ? e.stdout : ''
    }
    if (!rawDiff.trim()) return []
    const lines = rawDiff.split('\n')
    const rewritten = lines.map((ln) => {
      if (ln.startsWith('diff --git ')) return `diff --git a/${relFile} b/${relFile}`
      if (ln.startsWith('--- ')) return `--- a/${relFile}`
      if (ln.startsWith('+++ ')) return `+++ b/${relFile}`
      return ln
    })
    return parseUnifiedDiff(rewritten.join('\n'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function collectAllChanges(opts: {
  cwd: string
  baseCommit: string
  targetRef: string
  isReadOnly: boolean
  mainTex?: string
  previousImages?: Map<string, ReviewImageChange>
  sameBaseCommit?: boolean
}): Promise<CollectedChanges> {
  const { cwd, baseCommit, targetRef, isReadOnly, mainTex, previousImages, sameBaseCommit = true } = opts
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
  const shadowedTextFiles: string[] = []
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
    let changeKind: 'added' | 'modified' | 'deleted' | 'renamed' =
      entry.status === 'A'
        ? 'added'
        : entry.status === 'D'
          ? 'deleted'
          : entry.status === 'R'
            ? 'renamed'
            : 'modified'
    let isShadowedUntracked = false

    // CRITICAL: When comparing against a remote mirror or another commit that already has a file
    // while the local worktree has that file on disk as untracked (`??`), `git diff baseCommit`
    // reports `D` because the file is absent from the local Git index. Verify against disk + blob
    // SHA so identical untracked files are skipped and edited ones show as modified — NEVER deleted!
    if (!isReadOnly && changeKind === 'deleted') {
      const abs = path.join(cwd, entry.file)
      let existsOnDisk = false
      try {
        existsOnDisk = fs.statSync(abs).isFile()
      } catch {
        existsOnDisk = false
      }
      if (existsOnDisk) {
        const [baseHash, diskHash] = await Promise.all([
          gitBlobHash(cwd, baseCommit, entry.file),
          runGit(cwd, ['hash-object', abs])
            .then((s) => s.trim())
            .catch(() => '')
        ])
        if (baseHash && diskHash && baseHash === diskHash) {
          continue
        }
        changeKind = 'modified'
        isShadowedUntracked = true
      }
    }

    if (kind === 'text') {
      if (isShadowedUntracked) shadowedTextFiles.push(entry.file)
      else trackedTextFiles.push(entry.file)
    } else if (kind === 'image') {
      imageRecords.push({
        file: entry.file,
        oldFile: entry.oldFile,
        changeKind,
        isUntracked: isShadowedUntracked
      })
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
        ...(isShadowedUntracked ? { isUntracked: true } : {}),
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

  for (const sf of shadowedTextFiles.sort()) {
    try {
      rawHunks.push(...(await diffBaseCommitAgainstDiskFile(cwd, baseCommit, sf)))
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
    isReadOnly,
    mainTex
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

    const prev = sameBaseCommit
      ? (previousImages?.get(rec.file) ?? previousImages?.get(imageId))
      : previousImages?.get(rec.file)
    // Compare worktree file hash (`newFileHash`) rather than base-dependent `contentHash` so
    // switching comparison baselines never falsely reopens an unchanged accepted figure.
    const contentChanged = Boolean(
      prev &&
        (prev.newFileHash !== undefined
          ? prev.newFileHash !== newSig
          : sameBaseCommit && prev.contentHash && prev.contentHash !== contentHash)
    )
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
      newFileHash: newSig,
      ...(shouldReopen
        ? { reopenedAfterEdit: true }
        : !contentChanged && prev?.reopenedAfterEdit
          ? { reopenedAfterEdit: true }
          : {}),
      draftComment: prev?.draftComment ?? '',
      latestJobId: prev?.latestJobId,
      ...(prev?.botChatId ? { botChatId: prev.botChatId } : {}),
      ...(prev?.botChatBotId ? { botChatBotId: prev.botChatBotId } : {})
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
  branchName: string,
  opts?: { createBranchFrom?: string }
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

  let branchExists = false
  try {
    await runGit(absRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`])
    branchExists = true
  } catch {
    branchExists = false
  }

  if (!branchExists && opts?.createBranchFrom) {
    await runGit(
      absRoot,
      ['worktree', 'add', '-b', branchName, candidate, opts.createBranchFrom],
      30_000
    )
  } else {
    await runGit(absRoot, ['worktree', 'add', candidate, branchName], 30_000)
  }
  return { worktreePath: path.resolve(candidate), alreadyExisted: false }
}

const ZERO_SHA = '0000000000000000000000000000000000000000'

function parseBlamePorcelainLineMap(stdout: string): Map<number, string> {
  const lineToSha = new Map<number, string>()
  let expectingHeader = true
  for (const line of stdout.split('\n')) {
    if (expectingHeader) {
      const m = /^([0-9a-f]{40})\s+\d+\s+(\d+)(?:\s+\d+)?$/.exec(line)
      if (m) {
        lineToSha.set(Number(m[2]), m[1])
        expectingHeader = false
      }
    } else if (line.startsWith('\t')) {
      expectingHeader = true
    }
  }
  return lineToSha
}

function reconstructPriorHunkText(
  h: { newStart: number; newLines: number; newText?: string },
  deltaHunks: RawDiffHunk[]
): string | null {
  if (!h.newText || h.newLines <= 0 || deltaHunks.length === 0) return null
  const hStart = h.newStart
  const hEnd = h.newStart + h.newLines - 1
  const overlapping = deltaHunks
    .filter((dh) => {
      const dStart = dh.newStart
      const dEnd = dh.newStart + Math.max(0, dh.newLines - 1)
      if (dh.newLines === 0) return dStart >= hStart - 1 && dStart <= hEnd
      return dStart >= hStart && dEnd <= hEnd
    })
    .sort((a, b) => b.newStart - a.newStart)
  if (overlapping.length === 0) return null
  const lines = h.newText.split('\n')
  for (const dh of overlapping) {
    const relIdx = dh.newLines === 0 ? Math.max(0, dh.newStart - hStart + 1) : dh.newStart - hStart
    if (relIdx < 0 || relIdx > lines.length) continue
    const oldLinesArr = dh.oldLines > 0 ? dh.oldText.split('\n') : []
    lines.splice(relIdx, dh.newLines, ...oldLinesArr)
  }
  return lines.join('\n')
}

/**
 * Collect per-hunk & per-image Git commit provenance and working-tree uncommitted status
 * over `baseCommit..targetRef` (and working tree when writable).
 */
export async function collectProvenanceForDiff(opts: {
  cwd: string
  baseCommit: string
  targetRef: string
  isReadOnly: boolean
  hunks: Pick<
    ReviewHunk,
    | 'file'
    | 'newStart'
    | 'newLines'
    | 'newText'
    | 'isDeletedFile'
    | 'sourceKind'
    | 'reopenedAfterEdit'
    | 'acceptedText'
  >[]
  images: Pick<ReviewImageChange, 'file' | 'changeKind' | 'isUntracked'>[]
  changelogDraftCommit?: string | null
}): Promise<DiffProvenanceMap> {
  const { cwd, baseCommit, targetRef, isReadOnly, hunks, images, changelogDraftCommit } = opts
  const commitsByHunkKey = new Map<string, GitCommitMeta[]>()
  const uncommittedHunkKeys = new Set<string>()
  const commitsByImageFile = new Map<string, GitCommitMeta[]>()
  const uncommittedImageFiles = new Set<string>()
  const priorRevisionByHunkKey = new Map<string, { text: string; label: string }>()
  let latestChangelogTimestamp: number | null = null

  const headRef = isReadOnly ? targetRef : 'HEAD'
  const commitMap = new Map<string, GitCommitMeta>()

  // 1. Load commits in baseCommit..headRef in a single git log invocation
  try {
    const rawLog = await runGit(
      cwd,
      [
        'log',
        '--no-merges',
        '-n',
        '150',
        '--date=short',
        '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%at%x1f%s%x1f%b%x1e',
        `${baseCommit}..${headRef}`
      ],
      10_000
    )
    for (const rec of rawLog.split('\x1e')) {
      const trimmed = rec.trim()
      if (!trimmed) continue
      const parts = trimmed.split('\x1f')
      if (parts.length < 6) continue
      const [sha, shortSha, author, date, tsRaw, subject, body = ''] = parts
      const meta: GitCommitMeta = {
        sha: sha.trim(),
        shortSha: shortSha.trim(),
        author: author.trim(),
        date: date.trim(),
        timestamp: Number(tsRaw) || 0,
        subject: subject.trim(),
        body: body.trim()
      }
      if (meta.sha) commitMap.set(meta.sha, meta)
    }
  } catch {
    // ignore if baseCommit..headRef is empty or detached
  }

  // Resolve latest changelog draft commit timestamp for post-changelog supplement detection
  if (changelogDraftCommit) {
    const cleanDraft = changelogDraftCommit.trim()
    for (const c of commitMap.values()) {
      if (c.sha.startsWith(cleanDraft) || c.shortSha === cleanDraft) {
        latestChangelogTimestamp = c.timestamp
        break
      }
    }
    if (latestChangelogTimestamp === null) {
      try {
        const tsStr = (await runGit(cwd, ['show', '-s', '--format=%at', cleanDraft], 5_000)).trim()
        const ts = Number(tsStr)
        if (!Number.isNaN(ts) && ts > 0) latestChangelogTimestamp = ts
      } catch {
        // ignore unknown commit
      }
    }
  }

  // 2. Detect uncommitted edits against HEAD (only in writable worktree mode)
  const uncommittedRangesByFile = new Map<string, { start: number; end: number }[]>()
  const wtDiffHunksByFile = new Map<string, RawDiffHunk[]>()
  if (!isReadOnly) {
    const trackedTextFiles = Array.from(
      new Set(
        hunks
          .filter((h) => h.sourceKind !== 'untracked' && !h.isDeletedFile)
          .map((h) => h.file)
      )
    )
    if (trackedTextFiles.length > 0) {
      try {
        const wtDiff = await runGit(cwd, ['diff', '-U0', 'HEAD', '--', ...trackedTextFiles], 10_000)
        const wtHunks = parseUnifiedDiff(wtDiff)
        for (const wh of wtHunks) {
          const list = uncommittedRangesByFile.get(wh.file) ?? []
          const start = wh.newStart
          const end = wh.newStart + Math.max(0, wh.newLines - 1)
          list.push({ start, end })
          uncommittedRangesByFile.set(wh.file, list)
          const hList = wtDiffHunksByFile.get(wh.file) ?? []
          hList.push(wh)
          wtDiffHunksByFile.set(wh.file, hList)
        }
      } catch {
        // ignore
      }
    }
    try {
      const statusOut = await runGit(cwd, ['status', '--porcelain=v1', '-uall'], 8_000)
      const dirtyTracked = new Set<string>()
      for (const line of statusOut.split('\n')) {
        if (!line || line.length < 4) continue
        const xy = line.slice(0, 2)
        if (xy === '??') continue
        const filePart = line.slice(3).trim()
        const rel = (filePart.includes(' -> ') ? filePart.split(' -> ').pop()!.trim() : filePart).replace(
          /^"(.*)"$/,
          '$1'
        )
        dirtyTracked.add(rel)
      }
      for (const im of images) {
        if (!im.isUntracked && dirtyTracked.has(im.file)) {
          uncommittedImageFiles.add(im.file)
        }
      }
      for (const h of hunks) {
        if (h.isDeletedFile && dirtyTracked.has(h.file)) {
          uncommittedHunkKeys.add(`${h.file}::${h.newStart}::${h.newLines}`)
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. Map each hunk to its commits via per-file git blame + multi-commit git log -L history
  const hunksByFile = new Map<
    string,
    Pick<
      ReviewHunk,
      | 'file'
      | 'newStart'
      | 'newLines'
      | 'newText'
      | 'isDeletedFile'
      | 'sourceKind'
      | 'reopenedAfterEdit'
      | 'acceptedText'
    >[]
  >()
  for (const h of hunks) {
    if (h.sourceKind === 'untracked') continue
    const list = hunksByFile.get(h.file) ?? []
    list.push(h)
    hunksByFile.set(h.file, list)
  }

  const parentDiffCache = new Map<string, RawDiffHunk[]>()
  const getParentDiffHunks = async (parentRef: string, file: string): Promise<RawDiffHunk[]> => {
    const cacheKey = `${parentRef}::${file}`
    const cached = parentDiffCache.get(cacheKey)
    if (cached) return cached
    try {
      const diffOut = await runGit(cwd, ['diff', '-U0', parentRef, headRef, '--', file], 8_000)
      const parsed = parseUnifiedDiff(diffOut)
      parentDiffCache.set(cacheKey, parsed)
      return parsed
    } catch {
      parentDiffCache.set(cacheKey, [])
      return []
    }
  }

  for (const [file, fileHunks] of hunksByFile.entries()) {
    const wtRanges = uncommittedRangesByFile.get(file) ?? []
    const wtFileHunks = wtDiffHunksByFile.get(file) ?? []
    let blameMap: Map<number, string> | null = null

    if (commitMap.size > 0 && fileHunks.some((h) => !h.isDeletedFile && h.newLines > 0)) {
      try {
        const blameArgs = isReadOnly
          ? ['blame', '--porcelain', targetRef, '--', file]
          : ['blame', '--porcelain', '--', file]
        const blameOut = await runGit(cwd, blameArgs, 12_000)
        blameMap = parseBlamePorcelainLineMap(blameOut)
      } catch {
        blameMap = null
      }
    }

    let fileFallbackCommits: GitCommitMeta[] | null = null
    const getFileFallbackCommits = async (): Promise<GitCommitMeta[]> => {
      if (fileFallbackCommits !== null) return fileFallbackCommits
      if (commitMap.size === 0) {
        fileFallbackCommits = []
        return fileFallbackCommits
      }
      try {
        const shas = (
          await runGit(cwd, ['log', '--no-merges', '-n', '2', '--format=%H', `${baseCommit}..${headRef}`, '--', file], 6_000)
        )
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
        fileFallbackCommits = shas
          .map((sha) => commitMap.get(sha))
          .filter((c): c is GitCommitMeta => Boolean(c))
      } catch {
        fileFallbackCommits = []
      }
      return fileFallbackCommits
    }

    // Helper: shift working-tree line number back to HEAD line coordinates for git log -L
    const toHeadLine = (wtLine: number): number => {
      let delta = 0
      for (const wh of wtFileHunks) {
        const whEnd = wh.newStart + Math.max(0, wh.newLines - 1)
        if (whEnd < wtLine) {
          delta += wh.newLines - wh.oldLines
        }
      }
      return Math.max(1, wtLine - delta)
    }

    // Batch git log -L lookups when multiple commits exist in base..head so multi-pass edits on
    // the same paragraph show their full chronological timeline (not just the last blame commit).
    const logLMap = new Map<string, string[]>()
    if (commitMap.size > 1) {
      const candidates = fileHunks
        .filter((h) => !h.isDeletedFile && h.newLines > 0)
        .slice(0, 60)
      const BATCH = 6
      for (let i = 0; i < candidates.length; i += BATCH) {
        const chunk = candidates.slice(i, i + BATCH)
        await Promise.all(
          chunk.map(async (h) => {
            const key = `${h.file}::${h.newStart}::${h.newLines}`
            const start = toHeadLine(h.newStart)
            const end = Math.max(start, toHeadLine(h.newStart + Math.max(0, h.newLines - 1)))
            try {
              const out = await runGit(
                cwd,
                [
                  'log',
                  '-s',
                  '--no-merges',
                  '--format=%H',
                  '-L',
                  `${start},${end}:${file}`,
                  `${baseCommit}..${headRef}`
                ],
                5_000
              )
              const shas = out
                .split('\n')
                .map((s) => s.trim())
                .filter((s) => /^[0-9a-f]{40}$/.test(s))
              if (shas.length > 0) logLMap.set(key, shas)
            } catch {
              // ignore (e.g. brand-new uncommitted lines outside HEAD range)
            }
          })
        )
      }
    }

    for (const h of fileHunks) {
      const key = `${h.file}::${h.newStart}::${h.newLines}`
      const hStart = h.newStart
      const hEnd = h.newStart + Math.max(0, h.newLines - 1)

      // Check uncommitted overlap via git diff HEAD
      if (
        wtRanges.some((r) =>
          h.newLines === 0
            ? r.start <= hStart + 1 && r.end >= Math.max(0, hStart - 1)
            : r.start <= hEnd && r.end >= hStart
        )
      ) {
        uncommittedHunkKeys.add(key)
      }

      const foundCommits: GitCommitMeta[] = []
      const seenSha = new Set<string>()
      const addSha = (sha: string) => {
        if (seenSha.has(sha)) return
        const meta = commitMap.get(sha)
        if (meta) {
          seenSha.add(sha)
          foundCommits.push(meta)
        }
      }

      if (blameMap && h.newLines > 0 && !h.isDeletedFile) {
        for (let ln = hStart; ln <= hEnd; ln += 1) {
          const sha = blameMap.get(ln)
          if (!sha) continue
          if (sha === ZERO_SHA) {
            uncommittedHunkKeys.add(key)
            continue
          }
          addSha(sha)
        }
      }

      for (const sha of logLMap.get(key) ?? []) {
        addSha(sha)
      }

      // Pure deletions or deleted files aren't in blame output; fall back to file-level commits in range
      if (foundCommits.length === 0 && (h.newLines === 0 || h.isDeletedFile)) {
        const fallback = await getFileFallbackCommits()
        for (const c of fallback) addSha(c.sha)
      }

      if (foundCommits.length > 0) {
        foundCommits.sort((a, b) => a.timestamp - b.timestamp)
        commitsByHunkKey.set(key, foundCommits)
      }

      // Legacy fallback for reopened hunks that predate acceptedText capture:
      // reconstruct the exact text immediately prior to the latest edit/commit.
      if (h.reopenedAfterEdit && !h.acceptedText && !h.isDeletedFile && h.newLines > 0) {
        if (uncommittedHunkKeys.has(key) && wtFileHunks.length > 0) {
          const prior = reconstructPriorHunkText(h, wtFileHunks)
          if (prior && prior !== h.newText) {
            priorRevisionByHunkKey.set(key, { text: prior, label: 'HEAD' })
          }
        } else if (foundCommits.length >= 2) {
          const latest = foundCommits[foundCommits.length - 1]
          try {
            const parentShort = (
              await runGit(cwd, ['rev-parse', '--short', `${latest.sha}^`], 4_000)
            ).trim()
            if (parentShort) {
              const parentHunks = await getParentDiffHunks(parentShort, file)
              const prior = reconstructPriorHunkText(h, parentHunks)
              if (prior && prior !== h.newText) {
                priorRevisionByHunkKey.set(key, { text: prior, label: parentShort })
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // 4. Map each tracked image change to its recent commits in baseCommit..headRef
  if (commitMap.size > 0) {
    for (const im of images) {
      if (im.isUntracked) continue
      try {
        const shas = (
          await runGit(
            cwd,
            ['log', '--no-merges', '-n', '3', '--format=%H', `${baseCommit}..${headRef}`, '--', im.file],
            6_000
          )
        )
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
        const list = shas
          .map((sha) => commitMap.get(sha))
          .filter((c): c is GitCommitMeta => Boolean(c))
          .sort((a, b) => a.timestamp - b.timestamp)
        if (list.length > 0) {
          commitsByImageFile.set(im.file, list)
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    commitsByHunkKey,
    uncommittedHunkKeys,
    commitsByImageFile,
    uncommittedImageFiles,
    latestChangelogTimestamp,
    priorRevisionByHunkKey
  }
}
