import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { PdfChunkResult, PdfInfoResult } from '../types'
import { resolvePluginKey } from './plugin-identity'
import { resolveOrcaBin } from './refinement-runner'
import { getRemotePdfCacheDir } from './storage-paths'

const execFileAsync = promisify(execFile)

export type PairedEnvironment = {
  id: string
  name: string
}

/**
 * Discovers paired remote Orca servers configured on this machine and relays
 * `studio.*` worker requests to them whenever a worktree or PDF lives on a
 * remote server instead of local disk.
 */
export class PairedServerRelay {
  private envsCache: { at: number; envs: PairedEnvironment[] } | null = null
  private readonly pathToEnv = new Map<string, string>()
  private get pdfCacheDir(): string {
    return getRemotePdfCacheDir()
  }

  rememberWorktree(worktreePath: string, envName: string, extraPaths: (string | null | undefined)[] = []): void {
    if (!envName) return
    if (worktreePath) this.pathToEnv.set(worktreePath, envName)
    for (const p of extraPaths) {
      if (p) this.pathToEnv.set(p, envName)
    }
  }

  /**
   * Return the paired server name owning `targetPath` if the path does not exist
   * locally. Returns `null` whenever `targetPath` exists on this machine's disk.
   */
  async resolveRemoteEnvForPath(targetPath: string | null | undefined): Promise<string | null> {
    if (!targetPath) return null
    if (fs.existsSync(targetPath)) return null

    const exact = this.pathToEnv.get(targetPath)
    if (exact) return exact

    for (const [knownPath, env] of this.pathToEnv.entries()) {
      if (targetPath.startsWith(knownPath) || knownPath.startsWith(path.dirname(targetPath))) {
        return env
      }
    }

    const envs = await this.listPairedEnvironments()
    if (envs.length === 1) {
      return envs[0].name
    }
    return envs[0]?.name ?? null
  }

  async listPairedEnvironments(forceRefresh = false): Promise<PairedEnvironment[]> {
    const now = Date.now()
    if (!forceRefresh && this.envsCache && now - this.envsCache.at < 20_000) {
      return this.envsCache.envs
    }
    try {
      const orcaBin = resolveOrcaBin()
      const { stdout } = await execFileAsync(orcaBin, ['host', 'list', '--json'], {
        timeout: 8_000,
        maxBuffer: 2 * 1024 * 1024
      })
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: { hosts?: { kind?: string; id?: string; name?: string }[] }
      }
      const envs: PairedEnvironment[] = []
      for (const h of parsed.result?.hosts ?? []) {
        if (h.kind === 'environment' && h.name) {
          envs.push({ id: h.id || h.name, name: h.name })
        }
      }
      this.envsCache = { at: now, envs }
      return envs
    } catch {
      this.envsCache = { at: now, envs: [] }
      return []
    }
  }

  async request<T>(envName: string, method: string, input: unknown, timeoutMs = 45_000): Promise<T> {
    const orcaBin = resolveOrcaBin()
    const pluginKey = await resolvePluginKey()
    const cliTimeout = Math.min(120_000, Math.max(10_000, timeoutMs))
    const { stdout } = await execFileAsync(
      orcaBin,
      [
        'plugin',
        'dev',
        'request',
        pluginKey,
        method,
        '--environment',
        envName,
        '--timeout-ms',
        String(cliTimeout),
        '--data',
        JSON.stringify(input ?? {})
      ],
      {
        timeout: cliTimeout + 8_000,
        maxBuffer: 16 * 1024 * 1024
      }
    )
    return JSON.parse(stdout) as T
  }

  /**
   * Cache a remote PDF locally in the standard cache dir keyed by `(env, path, size, mtimeMs)`
   * so switching tabs / PDF versions or opening externally is instant.
   */
  private cachedPdfFile(envName: string, pdfPath: string, byteLength: number, mtimeMs: number): string {
    const hash = crypto
      .createHash('sha1')
      .update(`${envName}|${pdfPath}|${byteLength}|${mtimeMs}`)
      .digest('hex')
      .slice(0, 16)
    const base = path.basename(pdfPath).replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(this.pdfCacheDir, `${hash}_${base}`)
  }

  async ensureRemotePdfCached(envName: string, pdfPath: string): Promise<{ info: PdfInfoResult; localPath: string | null }> {
    const info = await this.request<PdfInfoResult>(envName, 'studio.pdfInfo', { pdfPath }, 20_000)
    if (!info.exists || info.byteLength <= 0) {
      return { info, localPath: null }
    }
    const target = this.cachedPdfFile(envName, pdfPath, info.byteLength, info.mtimeMs)
    if (fs.existsSync(target) && fs.statSync(target).size === info.byteLength) {
      return { info, localPath: target }
    }

    fs.mkdirSync(this.pdfCacheDir, { recursive: true })
    const chunkSize = 524_288
    const offsets: number[] = []
    for (let off = 0; off < info.byteLength; off += chunkSize) {
      offsets.push(off)
    }

    // Fetch up to 4 chunks concurrently for snappy remote PDF loads
    const buffers = new Array<Buffer>(offsets.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < offsets.length) {
        const idx = cursor++
        const offset = offsets[idx]
        const res = await this.request<PdfChunkResult>(
          envName,
          'studio.pdfReadChunk',
          { pdfPath, offset, length: chunkSize },
          30_000
        )
        if (!res.ok) throw new Error(res.error || '远程读取 PDF 分块失败')
        buffers[idx] = Buffer.from(res.dataBase64, 'base64')
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, offsets.length) }, () => worker()))

    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, Buffer.concat(buffers))
    fs.renameSync(tmp, target)
    return { info, localPath: target }
  }

  /**
   * Serve a chunk from the local remote-PDF cache if already downloaded,
   * otherwise relay the chunk request directly to the paired server.
   */
  async readRemotePdfChunk(
    envName: string,
    pdfPath: string,
    offset: number,
    length = 524_288
  ): Promise<PdfChunkResult> {
    const cached = this.findExistingCachedPdf(envName, pdfPath)
    if (cached && fs.existsSync(cached)) {
      const stat = fs.statSync(cached)
      const totalBytes = stat.size
      const safeOffset = Math.max(0, Math.floor(offset))
      const safeLen = Math.max(1024, Math.min(524_288, Math.floor(length)))
      if (safeOffset >= totalBytes) {
        return { ok: true, offset: safeOffset, byteLength: 0, totalBytes, dataBase64: '', done: true }
      }
      const toRead = Math.min(safeLen, totalBytes - safeOffset)
      const buf = Buffer.allocUnsafe(toRead)
      const fd = fs.openSync(cached, 'r')
      try {
        const bytesRead = fs.readSync(fd, buf, 0, toRead, safeOffset)
        return {
          ok: true,
          offset: safeOffset,
          byteLength: bytesRead,
          totalBytes,
          dataBase64: (bytesRead === toRead ? buf : buf.subarray(0, bytesRead)).toString('base64'),
          done: safeOffset + bytesRead >= totalBytes
        }
      } finally {
        fs.closeSync(fd)
      }
    }
    return this.request<PdfChunkResult>(envName, 'studio.pdfReadChunk', { pdfPath, offset, length }, 30_000)
  }

  private readonly cachedPdfByKey = new Map<string, string>()

  registerCachedPdf(envName: string, pdfPath: string, localPath: string): void {
    this.cachedPdfByKey.set(`${envName}|${pdfPath}`, localPath)
  }

  findExistingCachedPdf(envName: string, pdfPath: string): string | null {
    const p = this.cachedPdfByKey.get(`${envName}|${pdfPath}`)
    return p && fs.existsSync(p) ? p : null
  }
}
