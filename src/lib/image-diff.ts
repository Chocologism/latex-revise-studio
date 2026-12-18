import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { ImageCompareAssets, ReviewImageChange } from '../types'
import { HELPER_SCRIPT, resolvePythonBin } from './pdf-bridge'

const execFileAsync = promisify(execFile)

const IMG_CACHE_DIR = path.join(os.tmpdir(), 'latex-revise-studio', 'img-cache')
const IMG_UNDO_DIR = path.join(os.tmpdir(), 'latex-revise-studio', 'img-undo')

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
  return path.join(IMG_CACHE_DIR, `${hash}${cleanExt}`)
}

function undoFilePath(worktreePath: string, relFile: string): string {
  const hash = crypto.createHash('sha1').update(`${path.resolve(worktreePath)}::${relFile}`).digest('hex').slice(0, 16)
  const ext = path.extname(relFile) || '.bin'
  return path.join(IMG_UNDO_DIR, `${hash}${ext}`)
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
}): Promise<ImageCompareAssets> {
  const { worktreePath, imageId, file, oldFile, changeKind, baseCommit, targetRef, isReadOnly } = opts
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
      error: '无法读取图片原稿或新版本文件'
    }
  }

  const payloadPath = path.join(os.tmpdir(), `lrs-imgcmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.json`)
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
  } catch (err) {
    return {
      ok: false,
      imageId,
      file,
      format,
      error: err instanceof Error ? err.message : String(err)
    }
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
    return { ok: false, error: `无法从基线 ${baseCommit.slice(0, 7)} 恢复原图 ${srcRel}` }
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
    return { ok: false, error: '未找到此前撤回的新图缓存，请在源码或快照中恢复' }
  }
  fs.mkdirSync(path.dirname(absNew), { recursive: true })
  fs.copyFileSync(backupPath, absNew)
  if (img.changeKind === 'renamed' && img.oldFile && img.oldFile !== img.file) {
    const absOld = path.join(worktreePath, img.oldFile)
    if (fs.existsSync(absOld)) fs.rmSync(absOld, { force: true })
  }
  return { ok: true }
}
