import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import type {
  LiveCloudDocSummary,
  LiveCloudState,
  LiveCollaboratorCursor,
  ProvenanceEntry
} from '../types'
import { resolvePythonBin } from './pdf-bridge'

const DAEMON_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'overleaf_live_daemon.py'
)

export type LiveDocSnapshot = LiveCloudDocSummary & {
  text: string
}

export type PushSingleHunkResult = {
  ok: boolean
  alreadySynced?: boolean
  conflict?: boolean
  version?: number
  opsCount?: number
  preservedCommentsCount?: number
  cloudText?: string
  error?: string
}

export type CloudDocUpdatedEvent = {
  file: string
  remotePath: string
  docId: string
  version: number
  text: string
  actorUserId: string
  actorName: string
  actorColor: string
  lineHint: number
  oldSnippet: string
  newSnippet: string
  timestamp: number
}

type ActiveDaemonEntry = {
  repoKey: string
  projectId: string
  projectUrl: string
  platformLabel: string
  proc: ChildProcessWithoutNullStreams
  connected: boolean
  connecting: boolean
  autoAbsorbEnabled: boolean
  error?: string
  lastEventAt: number
  collaborators: LiveCollaboratorCursor[]
  docsByFile: Map<string, LiveDocSnapshot>
  recentCloudEdits: ProvenanceEntry[]
  pendingReqs: Map<
    string,
    {
      resolve: (val: Record<string, unknown>) => void
      timer: ReturnType<typeof setTimeout>
    }
  >
}

export class LiveCollabManager {
  private daemons = new Map<string, ActiveDaemonEntry>()
  private reqCounter = 0
  private onStateChanged?: (repoKey: string, state: LiveCloudState) => void
  private onCloudDocUpdated?: (repoKey: string, ev: CloudDocUpdatedEvent) => void

  constructor(callbacks?: {
    onStateChanged?: (repoKey: string, state: LiveCloudState) => void
    onCloudDocUpdated?: (repoKey: string, ev: CloudDocUpdatedEvent) => void
  }) {
    this.onStateChanged = callbacks?.onStateChanged
    this.onCloudDocUpdated = callbacks?.onCloudDocUpdated
  }

  private normalizeKey(repoRoot: string): string {
    try {
      return fs.realpathSync(path.resolve(repoRoot))
    } catch {
      return path.resolve(repoRoot)
    }
  }

  public getState(repoRoot: string): LiveCloudState | null {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    if (!entry) return null
    return this.serializeState(entry)
  }

  public getCloudDocText(repoRoot: string, relFile: string): string | null {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    if (!entry) return null
    return entry.docsByFile.get(relFile)?.text ?? null
  }

  public getAllCloudDocs(repoRoot: string): Map<string, LiveDocSnapshot> | null {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    if (!entry || !entry.connected) return null
    return entry.docsByFile
  }

  public recordRecentCloudEdit(repoRoot: string, prov: ProvenanceEntry): void {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    if (!entry) return
    entry.recentCloudEdits = [prov, ...entry.recentCloudEdits].slice(0, 25)
  }

  public isAutoAbsorbEnabled(repoRoot: string): boolean {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    return Boolean(entry?.autoAbsorbEnabled)
  }

  public setAutoAbsorb(repoRoot: string, enabled: boolean): LiveCloudState | null {
    const entry = this.daemons.get(this.normalizeKey(repoRoot))
    if (!entry) return null
    entry.autoAbsorbEnabled = enabled
    const st = this.serializeState(entry)
    this.onStateChanged?.(entry.repoKey, st)
    return st
  }

  private serializeState(entry: ActiveDaemonEntry): LiveCloudState {
    const docs: LiveCloudDocSummary[] = [...entry.docsByFile.values()].map((d) => ({
      file: d.file,
      remotePath: d.remotePath,
      docId: d.docId,
      version: d.version,
      lineCount: d.lineCount,
      ...(d.lastEditedBy ? { lastEditedBy: d.lastEditedBy } : {}),
      ...(d.lastEditedColor ? { lastEditedColor: d.lastEditedColor } : {}),
      ...(d.lastEditedAt ? { lastEditedAt: d.lastEditedAt } : {})
    }))
    return {
      connected: entry.connected,
      connecting: entry.connecting,
      projectUrl: entry.projectUrl,
      platformLabel: entry.platformLabel,
      lastEventAt: entry.lastEventAt,
      autoAbsorbEnabled: entry.autoAbsorbEnabled,
      ...(entry.error ? { error: entry.error } : {}),
      collaborators: entry.collaborators,
      docs,
      recentCloudEdits: entry.recentCloudEdits
    }
  }

  public ensureStarted(opts: {
    repoRoot: string
    baseUrl: string
    projectId: string
    projectUrl: string
    platformLabel: string
    cookie: string
    expectedPaths?: string[]
    autoAbsorb?: boolean
  }): LiveCloudState {
    const repoKey = this.normalizeKey(opts.repoRoot)
    const existing = this.daemons.get(repoKey)
    if (existing && existing.projectId === opts.projectId && !existing.proc.killed) {
      if (typeof opts.autoAbsorb === 'boolean') {
        existing.autoAbsorbEnabled = opts.autoAbsorb
      }
      return this.serializeState(existing)
    }
    if (existing) {
      this.stopRepo(opts.repoRoot)
    }

    const py = resolvePythonBin()
    const hasSourceSubdir = fs.existsSync(path.join(opts.repoRoot, 'source'))
    const proc = spawn(py, ['-u', DAEMON_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const entry: ActiveDaemonEntry = {
      repoKey,
      projectId: opts.projectId,
      projectUrl: opts.projectUrl,
      platformLabel: opts.platformLabel,
      proc,
      connected: false,
      connecting: true,
      autoAbsorbEnabled:
        typeof opts.autoAbsorb === 'boolean'
          ? opts.autoAbsorb
          : process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_DEFAULT === '1',
      lastEventAt: Date.now(),
      collaborators: [],
      docsByFile: new Map(),
      recentCloudEdits: [],
      pendingReqs: new Map()
    }
    this.daemons.set(repoKey, entry)

    const rl = readline.createInterface({ input: proc.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        return
      }
      this.handleDaemonMessage(entry, msg)
    })

    proc.on('exit', () => {
      for (const [, req] of entry.pendingReqs) {
        clearTimeout(req.timer)
        req.resolve({ ok: false, error: '实时协同守护进程已退出' })
      }
      entry.pendingReqs.clear()
      entry.connected = false
      entry.connecting = false
      if (this.daemons.get(repoKey) === entry) {
        this.daemons.delete(repoKey)
        this.onStateChanged?.(repoKey, this.serializeState(entry))
      }
    })

    // Bootstrap configuration over stdin line 1 (never passed on argv so ps never leaks cookies!)
    try {
      proc.stdin.write(
        `${JSON.stringify({
          baseUrl: opts.baseUrl,
          projectId: opts.projectId,
          cookie: opts.cookie,
          hasSourceSubdir,
          expectedPaths: opts.expectedPaths ?? []
        })}\n`
      )
    } catch {
      // handled by exit listener
    }

    return this.serializeState(entry)
  }

  private handleDaemonMessage(entry: ActiveDaemonEntry, msg: Record<string, unknown>): void {
    const type = String(msg.type || '')
    entry.lastEventAt = Date.now()

    if (type === 'response') {
      const reqId = String(msg.reqId || '')
      const pending = entry.pendingReqs.get(reqId)
      if (pending) {
        clearTimeout(pending.timer)
        entry.pendingReqs.delete(reqId)
        pending.resolve(msg)
      }
      return
    }

    if (type === 'connected') {
      entry.connected = true
      entry.connecting = false
      entry.error = undefined
      entry.collaborators = Array.isArray(msg.collaborators)
        ? (msg.collaborators as LiveCollaboratorCursor[])
        : []
      entry.docsByFile.clear()
      const rawDocs = Array.isArray(msg.docs) ? (msg.docs as LiveDocSnapshot[]) : []
      for (const d of rawDocs) {
        entry.docsByFile.set(d.file, d)
      }
      this.onStateChanged?.(entry.repoKey, this.serializeState(entry))
      return
    }

    if (type === 'presence_updated') {
      entry.collaborators = Array.isArray(msg.collaborators)
        ? (msg.collaborators as LiveCollaboratorCursor[])
        : []
      this.onStateChanged?.(entry.repoKey, this.serializeState(entry))
      return
    }

    if (type === 'cloud_doc_updated') {
      const file = String(msg.file || '')
      const text = String(msg.text ?? '')
      const ev: CloudDocUpdatedEvent = {
        file,
        remotePath: String(msg.remotePath || file),
        docId: String(msg.docId || ''),
        version: Number(msg.version ?? 0),
        text,
        actorUserId: String(msg.actorUserId || ''),
        actorName: String(msg.actorName || '线上协作者'),
        actorColor: String(msg.actorColor || '#8b5cf6'),
        lineHint: Number(msg.lineHint ?? 1),
        oldSnippet: String(msg.oldSnippet || ''),
        newSnippet: String(msg.newSnippet || ''),
        timestamp: Number(msg.timestamp ?? Date.now())
      }
      entry.docsByFile.set(file, {
        file: ev.file,
        remotePath: ev.remotePath,
        docId: ev.docId,
        version: ev.version,
        lineCount: text.split('\n').length,
        text,
        lastEditedBy: ev.actorName,
        lastEditedColor: ev.actorColor,
        lastEditedAt: ev.timestamp
      })
      this.onCloudDocUpdated?.(entry.repoKey, ev)
      this.onStateChanged?.(entry.repoKey, this.serializeState(entry))
      return
    }

    if (type === 'disconnected') {
      entry.connected = false
      const fatal = Boolean(msg.fatal)
      entry.connecting = !fatal
      entry.error = String(msg.error || '实时连接中断')
      this.onStateChanged?.(entry.repoKey, this.serializeState(entry))
      if (fatal) {
        this.stopRepo(entry.repoKey)
      }
    }
  }

  private sendCommand(
    entry: ActiveDaemonEntry,
    payload: Record<string, unknown>,
    timeoutMs = 20_000
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const reqId = `req_${++this.reqCounter}_${Date.now()}`
      const timer = setTimeout(() => {
        entry.pendingReqs.delete(reqId)
        resolve({ ok: false, error: '云端实时操作响应超时' })
      }, timeoutMs)
      entry.pendingReqs.set(reqId, { resolve, timer })
      try {
        entry.proc.stdin.write(`${JSON.stringify({ ...payload, reqId })}\n`)
      } catch (err) {
        clearTimeout(timer)
        entry.pendingReqs.delete(reqId)
        resolve({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    })
  }

  public async pushSingleHunk(opts: {
    repoRoot: string
    file: string
    oldText: string
    newText: string
    contextBefore: string
    contextAfter: string
    oldStart: number
    oldLines?: number
    newLines?: number
  }): Promise<PushSingleHunkResult> {
    const entry = this.daemons.get(this.normalizeKey(opts.repoRoot))
    if (!entry || !entry.connected) {
      return { ok: false, error: '实时云端连接尚未建立，请先连接或检查网络与 Cookie。' }
    }
    const raw = await this.sendCommand(
      entry,
      {
        cmd: 'push_hunk',
        file: opts.file,
        oldText: opts.oldText,
        newText: opts.newText,
        contextBefore: opts.contextBefore,
        contextAfter: opts.contextAfter,
        oldStart: opts.oldStart,
        ...(opts.oldLines !== undefined ? { oldLines: opts.oldLines } : {}),
        ...(opts.newLines !== undefined ? { newLines: opts.newLines } : {})
      },
      25_000
    )
    const ok = Boolean(raw.ok)
    if (ok && typeof raw.cloudText === 'string') {
      const prev = entry.docsByFile.get(opts.file)
      if (prev) {
        prev.text = raw.cloudText
        prev.version = Number(raw.version ?? prev.version)
        prev.lineCount = raw.cloudText.split('\n').length
      }
    }
    return {
      ok,
      alreadySynced: Boolean(raw.alreadySynced),
      conflict: Boolean(raw.conflict),
      ...(raw.version !== undefined ? { version: Number(raw.version) } : {}),
      ...(raw.opsCount !== undefined ? { opsCount: Number(raw.opsCount) } : {}),
      ...(raw.preservedCommentsCount !== undefined
        ? { preservedCommentsCount: Number(raw.preservedCommentsCount) }
        : {}),
      ...(typeof raw.cloudText === 'string' ? { cloudText: raw.cloudText } : {}),
      ...(raw.error ? { error: String(raw.error) } : {})
    }
  }

  public updateLocalCursor(opts: {
    repoRoot: string
    file: string
    row: number
    column?: number
  }): void {
    const entry = this.daemons.get(this.normalizeKey(opts.repoRoot))
    if (!entry || !entry.connected) return
    try {
      entry.proc.stdin.write(
        `${JSON.stringify({
          cmd: 'update_cursor',
          file: opts.file,
          row: opts.row,
          column: opts.column ?? 0
        })}\n`
      )
    } catch {
      // ignore non-critical cursor broadcast error
    }
  }

  public stopRepo(repoRoot: string): void {
    const key = this.normalizeKey(repoRoot)
    const entry = this.daemons.get(key)
    if (!entry) return
    this.daemons.delete(key)
    try {
      entry.proc.stdin.write('{"cmd":"stop"}\n')
      entry.proc.stdin.end()
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!entry.proc.killed) entry.proc.kill('SIGTERM')
      } catch {
        // ignore
      }
    }, 800)
  }

  public stopAll(): void {
    for (const key of [...this.daemons.keys()]) {
      this.stopRepo(key)
    }
  }
}
