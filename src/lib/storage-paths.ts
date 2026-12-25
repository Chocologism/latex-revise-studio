import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { CacheStats } from '../types'

const execFileAsync = promisify(execFile)
const APP_DIR_NAME = 'latex-revise-studio'

export function expandHome(p: string): string {
  if (!p) return ''
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

export function getCacheRoot(): string {
  const override = process.env.LATEX_REVISE_STUDIO_CACHE_DIR?.trim()
  if (override) return path.resolve(expandHome(override))

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', APP_DIR_NAME)
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(localAppData, APP_DIR_NAME, 'Cache')
  }
  const xdg = process.env.XDG_CACHE_HOME?.trim()
  return path.join(xdg ? path.resolve(expandHome(xdg)) : path.join(os.homedir(), '.cache'), APP_DIR_NAME)
}

export function getConfigRoot(): string {
  const override = process.env.LATEX_REVISE_STUDIO_CONFIG_DIR?.trim()
  if (override) return path.resolve(expandHome(override))

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, APP_DIR_NAME)
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  return path.join(xdg ? path.resolve(expandHome(xdg)) : path.join(os.homedir(), '.config'), APP_DIR_NAME)
}

export function sanitizePathSegment(raw: string, fallback = 'item'): string {
  const cleaned = raw
    .replace(/^revise\//i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || fallback
}

export function canonicalPath(p: string): string {
  const abs = path.resolve(expandHome(p))
  try {
    return fs.realpathSync(abs)
  } catch {
    return abs
  }
}

export function repoHash(repoRoot: string): string {
  return crypto.createHash('sha1').update(canonicalPath(repoRoot)).digest('hex').slice(0, 10)
}

export function repoCacheKey(repoRoot: string): string {
  const canon = canonicalPath(repoRoot)
  const slug = sanitizePathSegment(path.basename(canon), 'paper')
  return `${slug}-${repoHash(canon)}`
}

export function getSessionsDir(): string {
  return path.join(getCacheRoot(), 'sessions')
}

export function getDecisionLedgersDir(): string {
  return path.join(getCacheRoot(), 'ledgers')
}

export function getDecisionLedgerPath(sessionFilePath: string): string {
  const base = path
    .basename(sessionFilePath)
    .replace(/\.revise-review\.json$/i, '')
    .replace(/\.json$/i, '')
  const h8 = crypto.createHash('sha1').update(path.resolve(sessionFilePath)).digest('hex').slice(0, 8)
  return path.join(getDecisionLedgersDir(), `${base}__${h8}.ledger.json`)
}

export function getSessionFilePath(
  repoRoot: string,
  branch: string,
  opts?: { isReadOnly?: boolean }
): string {
  const slug = sanitizePathSegment(path.basename(path.resolve(repoRoot)), 'paper')
  const bTag = sanitizePathSegment(branch, 'main')
  const h8 = repoHash(repoRoot).slice(0, 8)
  const roSuffix = opts?.isReadOnly ? '__ro' : ''
  return path.join(getSessionsDir(), `${slug}__${bTag}${roSuffix}__${h8}.revise-review.json`)
}

export function getRepoCacheDir(repoRoot: string): string {
  return path.join(getCacheRoot(), 'repos', repoCacheKey(repoRoot))
}

export function touchRepoCacheMeta(repoRoot: string): void {
  try {
    const dir = getRepoCacheDir(repoRoot)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.meta.json'),
      JSON.stringify({ repoRoot: path.resolve(repoRoot), updatedAt: Date.now() }, null, 2),
      'utf8'
    )
  } catch {
    // Non-fatal metadata write
  }
}

export function getBranchOutputDir(repoRoot: string, branch: string): string {
  return path.join(getRepoCacheDir(repoRoot), sanitizePathSegment(branch, 'main'))
}

export function getBranchProposalsDir(repoRoot: string, branch: string): string {
  return path.join(getBranchOutputDir(repoRoot, branch), 'proposals')
}

export function getOriginalBuildTempDir(repoRoot: string, baseCommit: string): string {
  return path.join(getCacheRoot(), 'tmp-builds', `${repoCacheKey(repoRoot)}-${baseCommit.slice(0, 12)}`)
}

export function getOriginalPdfCachePath(repoRoot: string, branch: string): string {
  return path.join(getBranchOutputDir(repoRoot, branch), 'original.pdf')
}

export function getRepoCommentsCachePath(repoRoot: string): string {
  return path.join(getRepoCacheDir(repoRoot), 'remote-comments.json')
}

export function getRepoProvenancePath(repoRoot: string): string {
  return path.join(getRepoCacheDir(repoRoot), 'provenance-ledger.v1.json')
}

export function getRepoLiveAnchorDir(repoRoot: string): string {
  return path.join(getRepoCacheDir(repoRoot), 'live-anchors')
}

export function getRepoLiveSnapshotDir(repoRoot: string): string {
  return path.join(getRepoCacheDir(repoRoot), 'live-cloud-snapshots')
}

export function getImageCacheDir(): string {
  return path.join(getCacheRoot(), 'img-cache')
}

export function getImageUndoDir(): string {
  return path.join(getCacheRoot(), 'img-undo')
}

export function getRemotePdfCacheDir(): string {
  return path.join(getCacheRoot(), 'remote-pdfs')
}

export function getFallbackCredentialsDir(): string {
  return path.join(getConfigRoot(), 'credentials')
}

function measureDir(dirPath: string): { totalBytes: number; fileCount: number } {
  if (!fs.existsSync(dirPath)) return { totalBytes: 0, fileCount: 0 }
  let totalBytes = 0
  let fileCount = 0
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (ent.isFile()) {
        try {
          totalBytes += fs.statSync(full).size
          fileCount += 1
        } catch {
          // ignore
        }
      }
    }
  }
  walk(dirPath)
  return { totalBytes, fileCount }
}

export function getCacheStats(): CacheStats {
  const cacheDir = getCacheRoot()
  const { totalBytes, fileCount } = measureDir(cacheDir)
  let repoCount = 0
  const reposDir = path.join(cacheDir, 'repos')
  if (fs.existsSync(reposDir)) {
    try {
      repoCount = fs.readdirSync(reposDir, { withFileTypes: true }).filter((e) => e.isDirectory()).length
    } catch {
      repoCount = 0
    }
  }
  return { cacheDir, totalBytes, repoCount, fileCount }
}

/**
 * Remove cache entries whose source repo directory no longer exists on disk,
 * plus temporary image blobs older than 14 days.
 */
export function pruneStaleCache(maxTempAgeMs = 14 * 24 * 60 * 60 * 1000): number {
  let removed = 0
  const cacheDir = getCacheRoot()
  const reposDir = path.join(cacheDir, 'repos')
  const validHashes = new Set<string>()

  if (fs.existsSync(reposDir)) {
    try {
      for (const ent of fs.readdirSync(reposDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        const full = path.join(reposDir, ent.name)
        const metaPath = path.join(full, '.meta.json')
        let keep = true
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { repoRoot?: string }
            if (meta.repoRoot && !fs.existsSync(meta.repoRoot)) {
              keep = false
            } else if (meta.repoRoot) {
              validHashes.add(repoHash(meta.repoRoot).slice(0, 8))
            }
          } catch {
            // keep if unreadable
          }
        }
        if (!keep) {
          fs.rmSync(full, { recursive: true, force: true })
          removed += 1
        }
      }
    } catch {
      // ignore
    }
  }

  // Prune orphaned session files whose source worktreePath no longer exists
  const sessionsDir = getSessionsDir()
  if (fs.existsSync(sessionsDir)) {
    try {
      for (const fname of fs.readdirSync(sessionsDir)) {
        if (!fname.endsWith('.revise-review.json')) continue
        const full = path.join(sessionsDir, fname)
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as {
            repoRoot?: string
            worktreePath?: string
          }
          const target = parsed.repoRoot || parsed.worktreePath
          if (target && !fs.existsSync(target) && validHashes.size >= 0) {
            fs.rmSync(full, { force: true })
            fs.rmSync(getDecisionLedgerPath(full), { force: true })
            removed += 1
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  // Prune stale temp image blobs / temp build dirs
  const now = Date.now()
  for (const sub of ['img-cache', 'tmp-builds', 'remote-pdfs']) {
    const dir = path.join(cacheDir, sub)
    if (!fs.existsSync(dir)) continue
    try {
      for (const ent of fs.readdirSync(dir)) {
        const full = path.join(dir, ent)
        const st = fs.statSync(full)
        if (now - st.mtimeMs > maxTempAgeMs) {
          fs.rmSync(full, { recursive: true, force: true })
          removed += 1
        }
      }
    } catch {
      // ignore
    }
  }

  return removed
}

export function clearAllCache(): { freedBytes: number; stats: CacheStats } {
  const before = getCacheStats()
  const cacheDir = getCacheRoot()
  for (const sub of ['repos', 'sessions', 'ledgers', 'img-cache', 'img-undo', 'tmp-builds', 'remote-pdfs']) {
    const target = path.join(cacheDir, sub)
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
  const after = getCacheStats()
  return {
    freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    stats: after
  }
}

export async function openPathInOs(targetPath: string): Promise<{ ok: boolean; error?: string }> {
  if (!targetPath) return { ok: false, error: 'Path is empty' }
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('open', [targetPath], { timeout: 5_000 })
    } else if (process.platform === 'win32') {
      await execFileAsync('cmd', ['/c', 'start', '', targetPath], { timeout: 5_000 })
    } else {
      await execFileAsync('xdg-open', [targetPath], { timeout: 5_000 })
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function pickLocalFolderDialog(
  promptText = 'Select a LaTeX paper folder or scan root'
): Promise<{ path: string | null; cancelled: boolean; error?: string }> {
  try {
    if (process.platform === 'darwin') {
      const safePrompt = promptText.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', `POSIX path of (choose folder with prompt "${safePrompt}")`],
        { timeout: 120_000 }
      )
      const picked = stdout.trim().replace(/\/+$/, '')
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        `$d.Description = '${promptText.replace(/'/g, "''")}';`,
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }'
      ].join(' ')
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-STA', '-Command', ps], {
        timeout: 120_000
      })
      const picked = stdout.trim()
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
    }
    // Linux: try zenity, then kdialog
    for (const [bin, args] of [
      ['zenity', ['--file-selection', '--directory', `--title=${promptText}`]],
      ['kdialog', ['--getexistingdirectory', os.homedir(), '--title', promptText]]
    ] as const) {
      try {
        const { stdout } = await execFileAsync(bin, [...args], { timeout: 120_000 })
        const picked = stdout.trim().replace(/\/+$/, '')
        return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
      } catch (err) {
        const code = (err as { code?: number | string })?.code
        if (code === 1) return { path: null, cancelled: true }
      }
    }
    return { path: null, cancelled: false, error: 'Native folder picker is unavailable; paste the folder path instead.' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('User canceled') || msg.includes('-128')) {
      return { path: null, cancelled: true }
    }
    return { path: null, cancelled: false, error: msg }
  }
}

export async function pickLocalFileDialog(
  promptText = 'Select a Markdown changelog file (.md)'
): Promise<{ path: string | null; cancelled: boolean; error?: string }> {
  try {
    if (process.platform === 'darwin') {
      const safePrompt = promptText.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', `POSIX path of (choose file of type {"md", "markdown", "txt", "public.plain-text"} with prompt "${safePrompt}")`],
        { timeout: 120_000 }
      )
      const picked = stdout.trim()
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.OpenFileDialog;',
        `$d.Title = '${promptText.replace(/'/g, "''")}';`,
        "$d.Filter = 'Markdown files (*.md;*.markdown)|*.md;*.markdown|All files (*.*)|*.*';",
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }'
      ].join(' ')
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-STA', '-Command', ps], {
        timeout: 120_000
      })
      const picked = stdout.trim()
      return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
    }
    for (const [bin, args] of [
      ['zenity', ['--file-selection', `--title=${promptText}`, '--file-filter=Markdown files | *.md *.markdown']],
      ['kdialog', ['--getopenfilename', os.homedir(), '*.md *.markdown|Markdown files', '--title', promptText]]
    ] as const) {
      try {
        const { stdout } = await execFileAsync(bin, [...args], { timeout: 120_000 })
        const picked = stdout.trim()
        return picked ? { path: picked, cancelled: false } : { path: null, cancelled: true }
      } catch (err) {
        const code = (err as { code?: number | string })?.code
        if (code === 1) return { path: null, cancelled: true }
      }
    }
    return { path: null, cancelled: false, error: 'Native file picker is unavailable; paste the file path instead.' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('User canceled') || msg.includes('-128')) {
      return { path: null, cancelled: true }
    }
    return { path: null, cancelled: false, error: msg }
  }
}
