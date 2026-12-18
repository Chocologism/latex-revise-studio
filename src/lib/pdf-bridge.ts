import { execFile, execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { PdfChunkResult, PdfInfoResult, PdfPageResult, PdfSearchResult } from '../types'

const execFileAsync = promisify(execFile)
export const HELPER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'pdf_helper.py')

let cachedPythonBin: string | null = null
let cachedHasPymupdf: boolean | null = null

export function resolvePythonBin(): string {
  if (cachedPythonBin) return cachedPythonBin
  const home = os.homedir()
  const candidates = [
    '/opt/homebrew/anaconda3/bin/python3',
    '/opt/anaconda3/bin/python3',
    path.join(home, 'anaconda3/bin/python3'),
    path.join(home, 'miniconda3/bin/python3'),
    path.join(home, 'miniforge3/bin/python3'),
    path.join(home, 'mambaforge/bin/python3'),
    '/opt/homebrew/Caskroom/miniconda/base/bin/python3',
    '/opt/homebrew/Caskroom/miniforge/base/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    'python3'
  ]

  let firstExisting: string | null = null
  for (const c of candidates) {
    if (c !== 'python3' && !fs.existsSync(c)) continue
    if (!firstExisting) firstExisting = c
    try {
      execFileSync(c, ['-c', 'import pymupdf'], { timeout: 4_000, stdio: 'ignore' })
      cachedPythonBin = c
      cachedHasPymupdf = true
      return c
    } catch {
      // Try next Python interpreter
    }
  }
  cachedPythonBin = firstExisting ?? 'python3'
  cachedHasPymupdf = false
  return cachedPythonBin
}

export function hasPymupdfInstalled(): boolean {
  if (cachedHasPymupdf === null) {
    resolvePythonBin()
  }
  return Boolean(cachedHasPymupdf)
}

type CacheEntry = {
  mtimeMs: number
  result: PdfPageResult
}

export class PdfBridge {
  private readonly pageCache = new Map<string, CacheEntry>()
  private readonly maxCache = 24

  async getInfo(pdfPath: string): Promise<PdfInfoResult> {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return { exists: false, path: pdfPath, pageCount: 0, byteLength: 0, mtimeMs: 0, error: 'PDF file not found' }
    }
    const st = fs.statSync(pdfPath)
    const fallbackInfo: PdfInfoResult = {
      exists: true,
      path: pdfPath,
      pageCount: 0,
      byteLength: st.size,
      mtimeMs: Math.floor(st.mtimeMs)
    }
    if (!hasPymupdfInstalled()) {
      // Zero-PyMuPDF path: bundled PDF.js determines exact page count upon chunk load
      return fallbackInfo
    }
    try {
      const { stdout } = await execFileAsync(resolvePythonBin(), [HELPER_SCRIPT, 'info', pdfPath], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024
      })
      return JSON.parse(stdout) as PdfInfoResult
    } catch {
      return fallbackInfo
    }
  }

  readChunk(pdfPath: string, offset: number, length = 524_288): PdfChunkResult {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return {
        ok: false,
        offset,
        byteLength: 0,
        totalBytes: 0,
        dataBase64: '',
        done: true,
        error: 'PDF file not found'
      }
    }
    const safeOffset = Math.max(0, Math.floor(offset))
    // Cap at 512 KiB binary (~699 KiB base64 JSON) to stay strictly under Orca's 1 MiB IPC cap
    const safeLen = Math.max(1024, Math.min(524_288, Math.floor(length)))
    const stat = fs.statSync(pdfPath)
    const totalBytes = stat.size
    if (safeOffset >= totalBytes) {
      return {
        ok: true,
        offset: safeOffset,
        byteLength: 0,
        totalBytes,
        dataBase64: '',
        done: true
      }
    }
    const toRead = Math.min(safeLen, totalBytes - safeOffset)
    const buf = Buffer.allocUnsafe(toRead)
    const fd = fs.openSync(pdfPath, 'r')
    try {
      const bytesRead = fs.readSync(fd, buf, 0, toRead, safeOffset)
      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead)
      return {
        ok: true,
        offset: safeOffset,
        byteLength: bytesRead,
        totalBytes,
        dataBase64: slice.toString('base64'),
        done: safeOffset + bytesRead >= totalBytes
      }
    } finally {
      fs.closeSync(fd)
    }
  }

  async renderPage(pdfPath: string, page: number, dpi = 132): Promise<PdfPageResult> {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return { ok: false, page, pageCount: 0, width: 0, height: 0, error: 'PDF file not found' }
    }
    if (!hasPymupdfInstalled()) {
      return {
        ok: false,
        page,
        pageCount: 0,
        width: 0,
        height: 0,
        error: 'PyMuPDF not installed; use bundled PDF.js viewer'
      }
    }
    const stat = fs.statSync(pdfPath)
    const key = `${pdfPath}::${page}::${dpi}`
    const cached = this.pageCache.get(key)
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.result
    }
    try {
      const { stdout } = await execFileAsync(
        resolvePythonBin(),
        [HELPER_SCRIPT, 'render', pdfPath, String(page), String(dpi)],
        { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }
      )
      const parsed = JSON.parse(stdout) as PdfPageResult
      if (parsed.ok) {
        if (this.pageCache.size >= this.maxCache) {
          const oldest = this.pageCache.keys().next().value
          if (oldest) this.pageCache.delete(oldest)
        }
        this.pageCache.set(key, { mtimeMs: stat.mtimeMs, result: parsed })
      }
      return parsed
    } catch (err) {
      return {
        ok: false,
        page,
        pageCount: 0,
        width: 0,
        height: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async findTextPage(pdfPath: string, snippets: string[]): Promise<PdfSearchResult> {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return { ok: false, page: null, error: 'PDF file not found' }
    }
    if (!hasPymupdfInstalled()) {
      // Signals frontend PDF.js viewer to fall back to client-side text search
      return { ok: false, page: null }
    }
    try {
      const { stdout } = await execFileAsync(
        resolvePythonBin(),
        [HELPER_SCRIPT, 'search', pdfPath, JSON.stringify(snippets.slice(0, 10))],
        { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
      )
      return JSON.parse(stdout) as PdfSearchResult
    } catch (err) {
      return {
        ok: false,
        page: null,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  clear(): void {
    this.pageCache.clear()
  }
}
