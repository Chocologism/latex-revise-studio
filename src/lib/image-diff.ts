import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { ImageCompareAssets, ReviewImageChange } from '../types'
import { hasPymupdfInstalled, HELPER_SCRIPT, resolvePythonBin } from './pdf-bridge'
import { getImageCacheDir, getImageUndoDir } from './storage-paths'

const execFileAsync = promisify(execFile)

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
}

// Keep individual inline image payloads under 6 MiB so Orca IPC stays snappy
const MAX_INLINE_BYTES = 6 * 1024 * 1024

async function extractGitBlobToFile(
  cwd: string,
  ref: string,
  relFile: string,
  outPath: string
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'show', `${ref}:${relFile}`], {
      encoding: 'buffer',
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024
    })
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, stdout)
    return true
  } catch {
    return false
  }
}

function cacheFilePath(key: string, ext: string): string {
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)
  const cleanExt = ext.startsWith('.') ? ext : `.${ext || 'bin'}`
  return path.join(getImageCacheDir(), `${hash}${cleanExt}`)
}

function undoFilePath(worktreePath: string, relFile: string): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${path.resolve(worktreePath)}::${relFile}`)
    .digest('hex')
    .slice(0, 16)
  const ext = path.extname(relFile) || '.bin'
  return path.join(getImageUndoDir(), `${hash}${ext}`)
}

function readAsDataUrl(filePath: string | null): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null
  const ext = path.extname(filePath).toLowerCase()
  const mime = MIME_BY_EXT[ext]
  if (!mime) return null
  const st = fs.statSync(filePath)
  if (st.size > MAX_INLINE_BYTES) return null
  const b64 = fs.readFileSync(filePath).toString('base64')
  return `data:${mime};base64,${b64}`
}

function readPdfAsBase64(filePath: string | null): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null
  const st = fs.statSync(filePath)
  if (st.size > MAX_INLINE_BYTES) return null
  return fs.readFileSync(filePath).toString('base64')
}

function buildNativeClientFallback(opts: {
  imageId: string
  file: string
  format: string
  oldPath: string | null
  newPath: string | null
}): ImageCompareAssets {
  const { imageId, file, format, oldPath, newPath } = opts
  const ext = `.${format.toLowerCase()}`

  if (format === 'pdf') {
    const oldPdfBase64 = readPdfAsBase64(oldPath)
    const newPdfBase64 = readPdfAsBase64(newPath)
    if (!oldPdfBase64 && !newPdfBase64) {
      return {
        ok: false,
        imageId,
        file,
        format,
        error: 'PDF figure is too large or unreadable for client-side preview (install PyMuPDF for server-side rasterization).'
      }
    }
    return {
      ok: true,
      imageId,
      file,
      format,
      oldPdfBase64,
      newPdfBase64,
      clientDiffRequired: true
    }
  }

  if (MIME_BY_EXT[ext]) {
    const oldDataUrl = readAsDataUrl(oldPath)
    const newDataUrl = readAsDataUrl(newPath)
    if (!oldDataUrl && !newDataUrl) {
      return {
        ok: false,
        imageId,
        file,
        format,
        error: 'Image file exceeds inline preview size limit or could not be read.'
      }
    }
    return {
      ok: true,
      imageId,
      file,
      format,
      oldDataUrl,
      newDataUrl,
      clientDiffRequired: Boolean(oldDataUrl && newDataUrl)
    }
  }

  return {
    ok: false,
    imageId,
    file,
    format,
    error: `Preview for .${format} figures requires optional PyMuPDF (pip install pymupdf).`
  }
}

export async function buildImageCompareAssets(opts: {
  worktreePath: string
  imageId: string
  file: string
  oldFile?: string
  changeKind: 'added' | 'modified' | 'deleted' | 'renamed'
  baseCommit: string
  targetRef?: string
  isReadOnly?: boolean
  /** Test/fallback hook: skip PyMuPDF even if installed and use pure Node + browser Canvas/PDF.js */
  forceClientFallback?: boolean
}): Promise<ImageCompareAssets> {
  const { worktreePath, imageId, file, oldFile, changeKind, baseCommit, targetRef, isReadOnly, forceClientFallback } = opts
  const ext = path.posix.extname(file).toLowerCase() || '.png'
  const format = ext.replace(/^\./, '') === 'jpeg' ? 'jpg' : ext.replace(/^\./, '')

  let oldPath: string | null = null
  let newPath: string | null = null

  if (changeKind !== 'added') {
    const srcRel = oldFile || file
    const oldExt = path.posix.extname(srcRel).toLowerCase() || ext
    const targetCache = cacheFilePath(`blob:${path.resolve(worktreePath)}:${baseCommit}:${srcRel}`, oldExt)
    if (!fs.existsSync(targetCache)) {
      const ok = await extractGitBlobToFile(worktreePath, baseCommit, srcRel, targetCache)
      if (ok) oldPath = targetCache
    } else {
      oldPath = targetCache
    }
  }

  if (changeKind !== 'deleted') {
    if (isReadOnly && targetRef) {
      const targetCache = cacheFilePath(`blob:${path.resolve(worktreePath)}:${targetRef}:${file}`, ext)
      if (!fs.existsSync(targetCache)) {
        const ok = await extractGitBlobToFile(worktreePath, targetRef, file, targetCache)
        if (ok) newPath = targetCache
      } else {
        newPath = targetCache
      }
    } else {
      const diskPath = path.join(worktreePath, file)
      if (fs.existsSync(diskPath)) newPath = diskPath
    }
  }

  if (!oldPath && !newPath) {
    return {
      ok: false,
      imageId,
      file,
      format,
      error: 'Unable to read baseline or updated figure file.'
    }
  }

  // Zero-PyMuPDF path: work seamlessly with pure Node + browser PDF.js/Canvas
  if (forceClientFallback || !hasPymupdfInstalled()) {
    return buildNativeClientFallback({ imageId, file, format, oldPath, newPath })
  }

  const payloadPath = path.join(
    os.tmpdir(),
    `lrs-imgcmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.json`
  )
  fs.writeFileSync(payloadPath, JSON.stringify({ oldPath, newPath, dpi: 150 }), 'utf8')
  try {
    const { stdout } = await execFileAsync(resolvePythonBin(), [HELPER_SCRIPT, 'image_compare', payloadPath], {
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout) as {
      ok: boolean
      oldDataUrl?: string | null
      newDataUrl?: string | null
      diffDataUrl?: string | null
      oldWidth?: number
      oldHeight?: number
      newWidth?: number
      newHeight?: number
      oldPages?: number
      newPages?: number
      diffPercent?: number
      error?: string
    }
    if (!parsed.ok) {
      return buildNativeClientFallback({ imageId, file, format, oldPath, newPath })
    }
    return {
      ok: parsed.ok,
      imageId,
      file,
      format,
      oldDataUrl: parsed.oldDataUrl ?? null,
      newDataUrl: parsed.newDataUrl ?? null,
      diffDataUrl: parsed.diffDataUrl ?? null,
      oldWidth: parsed.oldWidth,
      oldHeight: parsed.oldHeight,
      newWidth: parsed.newWidth,
      newHeight: parsed.newHeight,
      oldPages: parsed.oldPages,
      newPages: parsed.newPages,
      diffPercent: parsed.diffPercent,
      error: parsed.error
    }
  } catch {
    return buildNativeClientFallback({ imageId, file, format, oldPath, newPath })
  } finally {
    fs.rmSync(payloadPath, { force: true })
  }
}

export async function revertImageInWorktree(
  worktreePath: string,
  baseCommit: string,
  img: ReviewImageChange
): Promise<{ ok: boolean; error?: string }> {
  const absNew = path.join(worktreePath, img.file)
  const backupPath = undoFilePath(worktreePath, img.file)

  // Save current version before reverting so un-revert can restore it losslessly
  if (fs.existsSync(absNew)) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true })
    fs.copyFileSync(absNew, backupPath)
  }

  if (img.changeKind === 'added') {
    if (fs.existsSync(absNew)) {
      fs.rmSync(absNew, { force: true })
    }
    return { ok: true }
  }

  const srcRel = img.oldFile || img.file
  const restoreTarget = path.join(worktreePath, srcRel)
  const ok = await extractGitBlobToFile(worktreePath, baseCommit, srcRel, restoreTarget)
  if (!ok) {
    return { ok: false, error: `Failed to restore ${srcRel} from baseline ${baseCommit.slice(0, 7)}` }
  }
  if (img.changeKind === 'renamed' && img.oldFile && img.oldFile !== img.file && fs.existsSync(absNew)) {
    fs.rmSync(absNew, { force: true })
  }
  return { ok: true }
}

export async function unrevertImageInWorktree(
  worktreePath: string,
  img: ReviewImageChange
): Promise<{ ok: boolean; error?: string }> {
  const absNew = path.join(worktreePath, img.file)
  const backupPath = undoFilePath(worktreePath, img.file)

  if (img.changeKind === 'deleted') {
    if (fs.existsSync(absNew)) fs.rmSync(absNew, { force: true })
    return { ok: true }
  }

  if (!fs.existsSync(backupPath)) {
    return { ok: false, error: 'Cached undo copy not found; restore from source or a rollback snapshot.' }
  }
  fs.mkdirSync(path.dirname(absNew), { recursive: true })
  fs.copyFileSync(backupPath, absNew)
  if (img.changeKind === 'renamed' && img.oldFile && img.oldFile !== img.file) {
    const absOld = path.join(worktreePath, img.oldFile)
    if (fs.existsSync(absOld)) fs.rmSync(absOld, { force: true })
  }
  return { ok: true }
}
