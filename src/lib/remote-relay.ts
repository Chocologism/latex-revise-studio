import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { PdfChunkResult, PdfInfoResult } from '../types'
import { resolveOrcaBin } from './refinement-runner'
import { getRemotePdfCacheDir } from './storage-paths'

const execFileAsync = promisify(execFile)
const MANIFEST_ID = 'latex-revise-studio'

export type PairedEnvironment = {
  id: string
  name: string
}

export type RelayCommandRunner = (
  cmd: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number }
) => Promise<{ stdout: string; stderr?: string }>

export type RemotePluginResolution = {
  pluginKey: string | null
  nonDevKey?: string
  unavailableReason?: string
}

/**
 * Discovers paired remote Orca servers configured on this machine and relays
 * `studio.*` worker requests to them whenever a worktree or PDF lives on a
 * remote server instead of local disk.
 */
export class PairedServerRelay {
  private envsCache: { at: number; envs: PairedEnvironment[] } | null = null
  private readonly remotePluginCache = new Map<string, { at: number; res: RemotePluginResolution }>()
  private readonly pathToEnv = new Map<string, string>()
  private readonly runCmd: RelayCommandRunner
  private readonly getOrcaBin: () => string

  constructor(opts?: { runCmd?: RelayCommandRunner; getOrcaBin?: () => string }) {
    this.runCmd = opts?.runCmd ?? ((cmd, args, o) => execFileAsync(cmd, args, o))
    this.getOrcaBin = opts?.getOrcaBin ?? resolveOrcaBin
  }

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
   * Discover which pluginKey is registered on a specific paired remote server.
   * Crucially, this inspects the REMOTE host via `orca plugin list --json --environment <env>`,
   * never reusing the local client's pluginKey (e.g. a GitHub-installed client
   * `chocologism.latex-revise-studio` talking to a server running `local.latex-revise-studio`).
   */
  async resolveRemotePluginKey(envName: string, forceRefresh = false): Promise<RemotePluginResolution> {
    const now = Date.now()
    const cached = this.remotePluginCache.get(envName)
    if (!forceRefresh && cached && now - cached.at < 30_000) {
      return cached.res
    }

    try {
      const orcaBin = this.getOrcaBin()
      const { stdout } = await this.runCmd(
        orcaBin,
        ['plugin', 'list', '--json', '--environment', envName],
        {
          timeout: 8_000,
          maxBuffer: 2 * 1024 * 1024
        }
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          plugins?: {
            pluginKey?: string
            status?: string
            isDev?: boolean
          }[]
        }
      }
      const matches = (parsed.result?.plugins ?? []).filter((p) => {
        const k = p.pluginKey ?? ''
        return k === MANIFEST_ID || k.endsWith(`.${MANIFEST_ID}`)
      })
      const devMatches = matches.filter((p) => p.isDev)
      const devPreferred =
        devMatches.find((p) => p.status === 'running') ??
        devMatches.find((p) => p.status === 'idle') ??
        devMatches[0]

      let res: RemotePluginResolution
      if (devPreferred?.pluginKey) {
        res = { pluginKey: devPreferred.pluginKey }
      } else {
        const nonDevPreferred =
          matches.find((p) => p.status === 'running') ??
          matches.find((p) => p.status === 'idle') ??
          matches[0]
        res = nonDevPreferred?.pluginKey
          ? { pluginKey: null, nonDevKey: nonDevPreferred.pluginKey }
          : { pluginKey: null }
      }
      this.remotePluginCache.set(envName, { at: now, res })
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const res: RemotePluginResolution = {
        pluginKey: null,
        unavailableReason: msg.trim().split(/\r?\n/).pop() || msg
      }
      this.remotePluginCache.set(envName, { at: now, res })
      return res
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
    if (envs.length === 0) return null
    if (envs.length === 1) return envs[0].name

    // Multi-host setup: prefer an environment that actually exposes a callable dev plugin
    // instead of blindly routing to a headless compute node with no Orca plugin service.
    let fallbackWithPlugin: string | null = null
    for (const env of envs) {
      const resolved = await this.resolveRemotePluginKey(env.name)
      if (resolved.pluginKey) return env.name
      if (!fallbackWithPlugin && resolved.nonDevKey) fallbackWithPlugin = env.name
    }
    return fallbackWithPlugin ?? envs[0].name
  }

  async listPairedEnvironments(forceRefresh = false): Promise<PairedEnvironment[]> {
    const now = Date.now()
    if (!forceRefresh && this.envsCache && now - this.envsCache.at < 20_000) {
      return this.envsCache.envs
    }
    try {
      const orcaBin = this.getOrcaBin()
      const { stdout } = await this.runCmd(orcaBin, ['host', 'list', '--json'], {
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
    const orcaBin = this.getOrcaBin()
    const resolved = await this.resolveRemotePluginKey(envName)
    if (!resolved.pluginKey) {
      if (resolved.nonDevKey) {
        throw new Error(
          `远程主机 ${envName} 上仅检测到发行版插件（${resolved.nonDevKey}），但 Orca 当前跨机 RPC（orca plugin dev request）要求远程端以开发模式挂载。请在 ${envName} 执行 \`orca plugin dev load <插件目录>\` 后刷新重试，或直接在该主机打开审阅台。`
        )
      }
      if (resolved.unavailableReason) {
        throw new Error(`无法连接远程主机 ${envName} 的插件服务：${resolved.unavailableReason}`)
      }
      throw new Error(
        `远程主机 ${envName} 上未检测到 ${MANIFEST_ID} 插件，请先在 ${envName} 加载该插件（\`orca plugin dev load <插件目录>\`）。`
      )
    }

    const cliTimeout = Math.min(120_000, Math.max(10_000, timeoutMs))
    try {
      const { stdout } = await this.runCmd(
        orcaBin,
        [
          'plugin',
          'dev',
          'request',
          resolved.pluginKey,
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/not a loaded development plugin|unknown_method|unavailable/i.test(msg)) {
        this.remotePluginCache.delete(envName)
      }
      throw err
    }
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
