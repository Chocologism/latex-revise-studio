import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  MergeOnlineUpdatesResult,
  PlatformCredentialConfig,
  PlatformKind,
  RemoteMirrorStatus,
  RemoteProjectBinding,
  RemoteSyncFileAction,
  RemoteSyncPreflightResult,
  RemoteSyncPushResult,
  ReviewDocument
} from '../types'
import { collectAllChanges, createPassCheckpointTag, isIgnoredArtifact, runGit } from './git-repo'
import { createWorktreeSnapshot, restoreWorktreeSnapshot } from './git-snapshots'
import { resolvePythonBin } from './pdf-bridge'
import {
  expandHome,
  getFallbackCredentialsDir,
  getRepoCommentsCachePath,
  sanitizePathSegment
} from './storage-paths'

const BRIDGE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'overleaf_sync_bridge.py')
const PLATFORMS_STORAGE_KEY = 'reviseStudio.platforms.v2'
const BINDINGS_STORAGE_KEY = 'reviseStudio.projectBindings.v1'
const LAST_PUSH_STORAGE_KEY = 'reviseStudio.lastPushedBlobs.v1'
const SECRET_KEY_PREFIX = 'reviseStudio.cookie.'

export const REMOTE_MIRROR_REF = 'refs/revise-studio/remote-sync'
const ALT_MIRROR_BRANCH_REF = 'refs/heads/overleaf/live'

export function defaultPlatforms(): PlatformCredentialConfig[] {
  return [
    {
      id: 'overleaf',
      kind: 'overleaf',
      label: 'Overleaf',
      baseUrl: 'https://www.overleaf.com',
      cookieMode: 'inline'
    }
  ]
}

export function platformIdForBaseUrl(baseUrl: string): string {
  try {
    const u = new URL(baseUrl)
    const host = u.hostname.toLowerCase()
    if (host === 'overleaf.com' || host.endsWith('.overleaf.com')) return 'overleaf'
    return `custom-${sanitizePathSegment(host, 'host')}`
  } catch {
    return `custom-${sanitizePathSegment(baseUrl, 'host')}`
  }
}

export function parseLatexProjectUrl(rawUrl: string): {
  projectUrl: string
  baseUrl: string
  projectId: string
  platformKind: PlatformKind
  platformLabel: string
  platformId: string
} | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    const m = /\/project\/([A-Za-z0-9_-]{8,64})/.exec(u.pathname)
    if (!m) return null
    const baseUrl = `${u.protocol}//${u.host}`.replace(/\/$/, '')
    const host = u.hostname.toLowerCase()
    const isOverleaf = host === 'overleaf.com' || host.endsWith('.overleaf.com')
    const platformKind: PlatformKind = isOverleaf ? 'overleaf' : 'custom'
    const platformLabel = isOverleaf ? 'Overleaf' : u.host
    const platformId = platformIdForBaseUrl(baseUrl)
    return {
      projectUrl: `${baseUrl}/project/${m[1]}`,
      baseUrl,
      projectId: m[1],
      platformKind,
      platformLabel,
      platformId
    }
  } catch {
    return null
  }
}

function fallbackCookieFile(platformId: string): string {
  const safe = platformId.replace(/[^A-Za-z0-9._-]+/g, '_')
  return path.join(getFallbackCredentialsDir(), `${safe}.cookie`)
}

async function readSecretCookie(orca: OrcaWorkerApi, platformId: string): Promise<string | null> {
  try {
    const val = await orca.secrets.get(`${SECRET_KEY_PREFIX}${platformId}`)
    if (val && val.trim()) return val.trim()
  } catch {
    // Secrets API may be unavailable in test/mock or Linux headless environments
  }
  const fb = fallbackCookieFile(platformId)
  if (fs.existsSync(fb)) {
    try {
      const st = fs.lstatSync(fb)
      if (!st.isSymbolicLink() && (st.mode & 0o077) === 0) {
        const txt = fs.readFileSync(fb, 'utf8').trim()
        if (txt) return txt
      }
    } catch {
      // ignore
    }
  }
  return null
}

async function writeSecretCookie(orca: OrcaWorkerApi, platformId: string, value: string | null): Promise<void> {
  const key = `${SECRET_KEY_PREFIX}${platformId}`
  if (!value || !value.trim()) {
    await orca.secrets.delete(key).catch(() => {})
    fs.rmSync(fallbackCookieFile(platformId), { force: true })
    return
  }
  try {
    await orca.secrets.set(key, value.trim())
    fs.rmSync(fallbackCookieFile(platformId), { force: true })
    return
  } catch {
    // Fallback to chmod 0600 file inside standard config dir (never inside any paper repo)
    const dir = getFallbackCredentialsDir()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = fallbackCookieFile(platformId)
    fs.writeFileSync(target, `${value.trim()}\n`, { mode: 0o600 })
    fs.chmodSync(target, 0o600)
  }
}

function readCookieFromFilePath(filePath: string): { cookie: string | null; error?: string } {
  const abs = expandHome(filePath)
  if (!abs || !fs.existsSync(abs)) {
    return { cookie: null, error: `Cookie file not found: ${filePath}` }
  }
  const st = fs.lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) {
    return { cookie: null, error: `Cookie path is not a regular file: ${filePath}` }
  }
  if ((st.mode & 0o077) !== 0) {
    return { cookie: null, error: `Cookie file permissions are too open; run: chmod 600 ${filePath}` }
  }
  const raw = fs.readFileSync(abs, 'utf8').trim()
  if (!raw || !raw.includes('=')) {
    return { cookie: null, error: `Cookie file is empty or malformed: ${filePath}` }
  }
  return { cookie: raw }
}

export async function loadPlatformConfigs(orca: OrcaWorkerApi): Promise<PlatformCredentialConfig[]> {
  const defaults = defaultPlatforms()
  let stored: PlatformCredentialConfig[] = []
  try {
    const raw = await orca.storage.get(PLATFORMS_STORAGE_KEY)
    if (Array.isArray(raw)) stored = raw as unknown as PlatformCredentialConfig[]
  } catch {
    // ignore
  }

  const byId = new Map<string, PlatformCredentialConfig>()
  for (const d of defaults) byId.set(d.id, { ...d })
  for (const s of stored) {
    if (s && s.id) {
      byId.set(s.id, {
        ...(byId.get(s.id) ?? {}),
        ...s,
        kind: s.kind === 'overleaf' ? 'overleaf' : 'custom',
        hasInlineCookie: false
      })
    }
  }

  const out: PlatformCredentialConfig[] = []
  for (const item of byId.values()) {
    const inlineVal = await readSecretCookie(orca, item.id)
    out.push({
      ...item,
      hasInlineCookie: Boolean(inlineVal)
    })
  }
  return out
}

export async function savePlatformConfig(
  orca: OrcaWorkerApi,
  update: {
    id: string
    kind: PlatformKind
    label: string
    baseUrl: string
    cookieMode: 'file' | 'inline'
    cookieFilePath?: string
    inlineCookie?: string
    clearInlineCookie?: boolean
  }
): Promise<PlatformCredentialConfig[]> {
  const list = await loadPlatformConfigs(orca)
  const cleanBase = update.baseUrl.trim().replace(/\/$/, '')
  const nextItem: PlatformCredentialConfig = {
    id: update.id,
    kind: update.kind === 'overleaf' ? 'overleaf' : 'custom',
    label: update.label.trim() || update.id,
    baseUrl: cleanBase,
    cookieMode: update.cookieMode,
    ...(update.cookieFilePath?.trim() ? { cookieFilePath: update.cookieFilePath.trim() } : {})
  }
  const idx = list.findIndex((p) => p.id === update.id)
  if (idx >= 0) list[idx] = nextItem
  else list.push(nextItem)

  // Never persist raw cookies into orca.storage — strip hasInlineCookie before writing metadata
  const metadataOnly = list.map(({ hasInlineCookie: _drop, ...rest }) => rest)
  await orca.storage.set(PLATFORMS_STORAGE_KEY, metadataOnly as unknown as never)

  if (update.clearInlineCookie) {
    await writeSecretCookie(orca, update.id, null)
  } else if (update.inlineCookie && update.inlineCookie.trim()) {
    await writeSecretCookie(orca, update.id, update.inlineCookie)
  }

  return await loadPlatformConfigs(orca)
}

async function ensurePlatformForParsedUrl(
  orca: OrcaWorkerApi,
  parsed: NonNullable<ReturnType<typeof parseLatexProjectUrl>>
): Promise<PlatformCredentialConfig> {
  const existing = await loadPlatformConfigs(orca)
  const found =
    existing.find((p) => p.baseUrl.replace(/\/$/, '').toLowerCase() === parsed.baseUrl.toLowerCase()) ??
    existing.find((p) => p.id === parsed.platformId)
  if (found) return found

  const updated = await savePlatformConfig(orca, {
    id: parsed.platformId,
    kind: parsed.platformKind,
    label: parsed.platformLabel,
    baseUrl: parsed.baseUrl,
    cookieMode: 'inline'
  })
  return updated.find((p) => p.id === parsed.platformId) ?? updated[0]
}

async function loadProjectBindingsMap(orca: OrcaWorkerApi): Promise<Record<string, string>> {
  try {
    const raw = await orca.storage.get(BINDINGS_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return { ...(raw as Record<string, string>) }
    }
  } catch {
    // ignore
  }
  return {}
}

export async function saveProjectBindingUrl(
  orca: OrcaWorkerApi,
  repoRoot: string,
  projectUrl: string
): Promise<void> {
  const map = await loadProjectBindingsMap(orca)
  const key = path.resolve(repoRoot)
  const trimmed = projectUrl.trim()
  if (!trimmed) {
    delete map[key]
  } else {
    map[key] = trimmed
    const parsed = parseLatexProjectUrl(trimmed)
    if (parsed) {
      // Auto-register any self-hosted Overleaf CE / ShareLaTeX host so zero manual preset is needed
      await ensurePlatformForParsedUrl(orca, parsed)
    }
  }
  await orca.storage.set(BINDINGS_STORAGE_KEY, map as unknown as never)
}

export async function resolveProjectBinding(
  orca: OrcaWorkerApi,
  repoRoot: string,
  paperSlug: string
): Promise<{
  binding: RemoteProjectBinding | null
  platform: PlatformCredentialConfig | null
}> {
  const bindingsMap = await loadProjectBindingsMap(orca)
  const absRoot = path.resolve(repoRoot)

  const projectUrl = bindingsMap[absRoot] || ''
  const parsed = parseLatexProjectUrl(projectUrl)
  if (!parsed) {
    return { binding: null, platform: null }
  }
  const platforms = await loadPlatformConfigs(orca)

  const matchedPlatform =
    platforms.find((p) => p.baseUrl.replace(/\/$/, '').toLowerCase() === parsed.baseUrl.toLowerCase()) ??
    platforms.find((p) => p.id === parsed.platformId) ??
    (parsed.platformKind === 'overleaf' ? platforms.find((p) => p.kind === 'overleaf') ?? null : null)

  let cookieConfigured = false
  let cookieSourceLabel = 'Credentials not configured'
  if (matchedPlatform) {
    if (matchedPlatform.cookieMode === 'inline') {
      cookieConfigured = Boolean(matchedPlatform.hasInlineCookie)
      cookieSourceLabel = cookieConfigured
        ? 'Encrypted Keyring (OS Keychain / 0600)'
        : 'Inline cookie not set'
    } else if (matchedPlatform.cookieFilePath) {
      const absFile = expandHome(matchedPlatform.cookieFilePath)
      cookieConfigured = fs.existsSync(absFile)
      cookieSourceLabel = cookieConfigured
        ? `File ${matchedPlatform.cookieFilePath}`
        : `Missing file ${matchedPlatform.cookieFilePath}`
    }
  }

  return {
    binding: {
      repoRoot: absRoot,
      paperSlug,
      projectUrl: parsed.projectUrl,
      projectId: parsed.projectId,
      baseUrl: parsed.baseUrl,
      platformLabel: matchedPlatform?.label || parsed.platformLabel,
      source: 'plugin',
      cookieConfigured,
      cookieSourceLabel
    },
    platform: matchedPlatform
  }
}

export async function resolveActiveCookie(
  orca: OrcaWorkerApi,
  platform: PlatformCredentialConfig | null
): Promise<{ cookie: string | null; error?: string }> {
  if (!platform) {
    return { cookie: null, error: 'No matching platform profile found. Configure credentials in Sync settings first.' }
  }
  if (platform.cookieMode === 'inline') {
    const val = await readSecretCookie(orca, platform.id)
    if (!val) return { cookie: null, error: `Please save your Cookie for "${platform.label}" in Sync settings.` }
    return { cookie: val }
  }
  if (!platform.cookieFilePath) {
    return { cookie: null, error: `Set a local Cookie file path for "${platform.label}" or switch to Encrypted Keyring.` }
  }
  return readCookieFromFilePath(platform.cookieFilePath)
}

function invokeBridge(payload: Record<string, unknown>, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const proc = spawn(resolvePythonBin(), [BRIDGE_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      proc.kill('SIGTERM')
      reject(new Error('Online LaTeX sync bridge timed out'))
    }, timeoutMs)

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    proc.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(stdout.trim()) as Record<string, unknown>)
      } catch {
        reject(new Error(stderr.trim() || stdout.trim() || 'Sync bridge returned non-JSON output'))
      }
    })
    proc.stdin.write(JSON.stringify(payload))
    proc.stdin.end()
  })
}

function readOpenCommentSignatureMap(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>()
  const candidates = [
    getRepoCommentsCachePath(repoRoot),
    path.join(repoRoot, 'review_history', 'comments.json')
  ]
  const p = candidates.find((c) => fs.existsSync(c))
  if (!p) return map
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<
      string,
      { resolved?: boolean; messages?: { timestamp?: number; content?: string }[] }
    >
    for (const [id, th] of Object.entries(raw)) {
      if (!th || th.resolved) continue
      const msgs = th.messages ?? []
      const last = msgs[msgs.length - 1]
      map.set(id, `${msgs.length}:${last?.timestamp ?? 0}:${(last?.content ?? '').slice(0, 60)}`)
    }
  } catch {
    // ignore
  }
  return map
}

function mapLocalToRemotePath(localRel: string, hasSourceSubdir: boolean): string {
  const norm = localRel.replace(/\\/g, '/').replace(/^\.\//, '')
  if (hasSourceSubdir && norm.startsWith('source/')) {
    return norm.slice('source/'.length)
  }
  return norm
}

type LastPushedRecord = {
  pushedAt: number
  fileBlobHashes: Record<string, string>
  /** Raw file SHA-1 (`im.newFileHash`) or `'__DELETED__'` for binary/image files already synced to Overleaf Cloud */
  syncedRawFileStates?: Record<string, string>
}

export async function readLastSyncedRawFileStates(
  storage: OrcaWorkerApi['storage'] | undefined | null,
  repoRoot: string
): Promise<Record<string, string>> {
  if (!storage) return {}
  try {
    const raw = (await storage.get(LAST_PUSH_STORAGE_KEY)) as Record<string, LastPushedRecord> | undefined
    const absKey = path.resolve(repoRoot)
    let realKey = absKey
    try {
      realKey = fs.realpathSync(absKey)
    } catch {
      // ignore
    }
    return raw?.[realKey]?.syncedRawFileStates ?? raw?.[absKey]?.syncedRawFileStates ?? {}
  } catch {
    return {}
  }
}

async function readLastPushedBlobs(
  storage: OrcaWorkerApi['storage'] | undefined | null,
  repoRoot: string
): Promise<Record<string, string>> {
  if (!storage) return {}
  try {
    const raw = (await storage.get(LAST_PUSH_STORAGE_KEY)) as Record<string, LastPushedRecord> | undefined
    const key = path.resolve(repoRoot)
    return raw?.[key]?.fileBlobHashes ?? {}
  } catch {
    return {}
  }
}

async function recordLastPushedBlobs(
  orca: OrcaWorkerApi | undefined,
  repoRoot: string,
  worktreePath: string,
  files: string[]
): Promise<void> {
  if (!orca || files.length === 0) return
  try {
    const key = path.resolve(repoRoot)
    const raw = ((await orca.storage.get(LAST_PUSH_STORAGE_KEY)) as Record<string, LastPushedRecord> | undefined) ?? {}
    const existing = raw[key]?.fileBlobHashes ?? {}
    const existingRawStates = raw[key]?.syncedRawFileStates ?? {}
    const nextHashes: Record<string, string> = { ...existing }
    const nextRawStates: Record<string, string> = { ...existingRawStates }
    for (const rel of files) {
      const abs = path.join(worktreePath, rel)
      if (!fs.existsSync(abs)) {
        delete nextHashes[rel]
        nextRawStates[rel] = '__DELETED__'
        continue
      }
      try {
        nextRawStates[rel] = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex')
      } catch {
        // ignore raw sha1 failure
      }
      try {
        const blob = (await runGit(worktreePath, ['hash-object', abs])).trim()
        if (blob) nextHashes[rel] = blob
      } catch {
        // ignore single file failure
      }
    }
    raw[key] = {
      pushedAt: Date.now(),
      fileBlobHashes: nextHashes,
      syncedRawFileStates: nextRawStates
    }
    await orca.storage.set(LAST_PUSH_STORAGE_KEY, raw)
  } catch {
    // non-fatal storage failure
  }
}

export async function resolveRemoteMirrorRef(repoRoot: string): Promise<{
  ref: string
  commit: string
  syncedAt?: string
  summary?: string
} | null> {
  const candidates: Array<{ ref: string; commit: string; ct: number; syncedAt?: string; summary?: string }> = []
  for (const ref of [REMOTE_MIRROR_REF, ALT_MIRROR_BRANCH_REF]) {
    try {
      const out = (
        await runGit(repoRoot, ['log', '-1', '--format=%ct%x09%H%x09%cI%x09%s', ref], 8_000)
      ).trim()
      if (!out) continue
      const parts = out.split('\t')
      const ct = Number(parts[0] || 0)
      const commit = (parts[1] || '').trim()
      if (!commit) continue
      candidates.push({
        ref,
        commit,
        ct: Number.isFinite(ct) ? ct : 0,
        syncedAt: (parts[2] || '').trim() || undefined,
        summary: parts.slice(3).join('\t').trim() || undefined
      })
    } catch {
      // ref does not exist
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    if (b.ct !== a.ct) return b.ct - a.ct
    return a.ref === REMOTE_MIRROR_REF ? -1 : 1
  })
  const best = candidates[0]
  return { ref: best.ref, commit: best.commit, syncedAt: best.syncedAt, summary: best.summary }
}

async function filterUnmatchedMirrorFiles(opts: {
  repoRoot: string
  worktreePath: string
  mirrorCommit: string
  rawFiles: string[]
  isReadOnly: boolean
  lastPushedBlobs?: Record<string, string>
}): Promise<string[]> {
  const { repoRoot, worktreePath, mirrorCommit, rawFiles, isReadOnly, lastPushedBlobs } = opts
  if (rawFiles.length === 0) return []
  const unmatched: string[] = []
  for (const rel of rawFiles) {
    let mirrorBlob = ''
    try {
      mirrorBlob = (await runGit(repoRoot, ['rev-parse', '--verify', `${mirrorCommit}:${rel}`])).trim()
    } catch {
      mirrorBlob = ''
    }
    // If this exact blob was just pushed by us, do not flag our own push as an external upstream edit
    if (mirrorBlob && lastPushedBlobs?.[rel] && lastPushedBlobs[rel] === mirrorBlob) {
      continue
    }
    if (!isReadOnly) {
      const abs = path.join(worktreePath, rel)
      if (!mirrorBlob && !fs.existsSync(abs)) {
        continue
      }
      if (mirrorBlob && fs.existsSync(abs)) {
        try {
          const wtBlob = (await runGit(worktreePath, ['hash-object', abs])).trim()
          if (wtBlob && wtBlob === mirrorBlob) continue
        } catch {
          // fall through to treat as changed
        }
      }
    }
    unmatched.push(rel)
  }
  return unmatched
}

export async function detectRemoteMirrorStatus(opts: {
  orca?: OrcaWorkerApi
  storage?: OrcaWorkerApi['storage'] | null
  repoRoot: string
  worktreePath: string
  targetRef: string
  mainTex?: string
  isReadOnly?: boolean
}): Promise<RemoteMirrorStatus | null> {
  const { orca, storage, repoRoot, worktreePath, targetRef, mainTex, isReadOnly = false } = opts
  const mirror = await resolveRemoteMirrorRef(repoRoot)
  if (!mirror) return null

  let baseCommit = ''
  try {
    baseCommit = (await runGit(worktreePath, ['merge-base', mirror.commit, targetRef])).trim()
  } catch {
    baseCommit = ''
  }
  if (!baseCommit) {
    try {
      baseCommit = (await runGit(repoRoot, ['rev-parse', '--verify', `${mirror.commit}~1`])).trim()
    } catch {
      baseCommit = mirror.commit
    }
  }

  let rawFiles: string[] = []
  if (baseCommit && baseCommit !== mirror.commit) {
    try {
      const out = await runGit(repoRoot, ['diff', '--name-only', baseCommit, mirror.commit])
      rawFiles = out
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !isIgnoredArtifact(s, mainTex))
    } catch {
      rawFiles = []
    }
  }

  const lastPushed = await readLastPushedBlobs(storage ?? orca?.storage, repoRoot)
  const changedFiles = await filterUnmatchedMirrorFiles({
    repoRoot,
    worktreePath,
    mirrorCommit: mirror.commit,
    rawFiles,
    isReadOnly,
    lastPushedBlobs: lastPushed
  })

  return {
    ref: mirror.ref,
    commit: mirror.commit,
    shortCommit: mirror.commit.slice(0, 7),
    baseCommit,
    syncedAt: mirror.syncedAt,
    summary: mirror.summary,
    hasUpdates: changedFiles.length > 0,
    changedFiles
  }
}

/**
 * Resolve the true Git baselines for Online Sync independently of the UI's visual
 * baseline mode (`last-pass`, historical checkpoint tag, etc.):
 * - Prefers the read-only online mirror (`refs/revise-studio/remote-sync` or
 *   `refs/heads/overleaf/live`) over `defaultBranch`, so online pulls NEVER mutate `main`.
 * - `upstreamCheckBase`: `merge-base(remoteRef, HEAD)` on revision branches (or `doc.baseCommit`
 *   only when the user explicitly switched to `default-branch` / mirror ref).
 * - `pushDiffBase`: `remoteRef`'s commit, ensuring every file changed across all passes
 *   relative to the latest online state is included in the push list.
 */
export async function resolveSyncBaselines(opts: {
  repoRoot: string
  doc: ReviewDocument
  defaultBranch: string
}): Promise<{
  upstreamCheckBase: string
  upstreamTargetRef: string
  pushDiffBase: string
  mirrorRef?: string
}> {
  const { repoRoot, doc, defaultBranch } = opts
  const mirror = await resolveRemoteMirrorRef(repoRoot)

  let defaultSha: string | null = null
  try {
    const out = (await runGit(repoRoot, ['rev-parse', '--verify', `${defaultBranch}^{commit}`])).trim()
    if (out) defaultSha = out
  } catch {
    defaultSha = null
  }

  const remoteTargetSha = mirror?.commit || defaultSha
  if (remoteTargetSha && (mirror || doc.branch !== defaultBranch)) {
    let mergeBase: string | null = null
    try {
      const mb = (await runGit(doc.worktreePath, ['merge-base', remoteTargetSha, 'HEAD'])).trim()
      if (mb) mergeBase = mb
    } catch {
      mergeBase = null
    }
    const viewingRemoteBase =
      (doc.baseMode === 'default-branch' && !mirror) ||
      (doc.baseMode === 'custom' &&
        Boolean(doc.customBaseRef) &&
        (doc.customBaseRef === mirror?.ref || doc.baseCommit === remoteTargetSha))
    const upstreamCheckBase =
      viewingRemoteBase && doc.baseCommit ? doc.baseCommit : mergeBase || doc.baseCommit
    return {
      upstreamCheckBase,
      upstreamTargetRef: remoteTargetSha,
      pushDiffBase: remoteTargetSha,
      ...(mirror ? { mirrorRef: mirror.ref } : {})
    }
  }

  return {
    upstreamCheckBase: doc.baseCommit,
    upstreamTargetRef: defaultSha || doc.baseCommit,
    pushDiffBase: doc.baseCommit
  }
}

export async function runRemoteSyncPreflight(opts: {
  orca: OrcaWorkerApi
  doc: ReviewDocument
}): Promise<RemoteSyncPreflightResult> {
  const { orca, doc } = opts
  const repoRoot = doc.repoRoot || doc.worktreePath
  const defaultBranch = doc.defaultBranch || 'main'

  const { binding, platform } = await resolveProjectBinding(orca, repoRoot, doc.paperSlug)

  const pendingHunksCount = doc.hunks.filter((h) => h.status === 'pending').length
  const pendingImagesCount = (doc.imageChanges ?? []).filter((im) => im.status === 'pending').length

  if (!binding) {
    return {
      ok: false,
      blocked: true,
      blockReason: 'No Overleaf / self-hosted LaTeX project URL bound yet. Paste a project URL below to enable sync.',
      binding: null,
      pulledFresh: false,
      upstreamChangedFiles: [],
      newCommentsCount: 0,
      pendingHunksCount,
      pendingImagesCount,
      actions: []
    }
  }

  const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
  if (!cookie) {
    return {
      ok: false,
      blocked: true,
      blockReason: cookieErr || 'Credentials are not configured',
      binding,
      pulledFresh: false,
      upstreamChangedFiles: [],
      newCommentsCount: 0,
      pendingHunksCount,
      pendingImagesCount,
      actions: []
    }
  }

  const commentsBefore = readOpenCommentSignatureMap(repoRoot)
  const commentsCachePath = getRepoCommentsCachePath(repoRoot)
  let pulledFresh = false

  // Mandatory built-in pull check before pushing to prevent overwriting collaborator edits
  try {
    const pullRes = await invokeBridge({
      cmd: 'pull_check',
      baseUrl: binding.baseUrl,
      projectId: binding.projectId,
      cookie,
      repoRoot,
      defaultBranch,
      commentsCachePath
    })
    if (!pullRes.ok) {
      return {
        ok: false,
        blocked: true,
        blockReason: `Pre-push pull check failed (aborted safely): ${String(pullRes.error || 'Unknown error')}`,
        binding,
        pulledFresh: false,
        upstreamChangedFiles: [],
        newCommentsCount: 0,
        pendingHunksCount,
        pendingImagesCount,
        actions: [],
        error: String(pullRes.error || '')
      }
    }
    pulledFresh = true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      blocked: true,
      blockReason: `Pre-push pull check error (aborted safely): ${msg}`,
      binding,
      pulledFresh: false,
      upstreamChangedFiles: [],
      newCommentsCount: 0,
      pendingHunksCount,
      pendingImagesCount,
      actions: [],
      error: msg
    }
  }

  const { upstreamCheckBase, upstreamTargetRef, pushDiffBase, mirrorRef } = await resolveSyncBaselines({
    repoRoot,
    doc,
    defaultBranch
  })

  // Detect upstream manuscript changes on read-only online mirror ahead of the true fork/reconciled baseline
  let rawUpstreamFiles: string[] = []
  try {
    const out = await runGit(repoRoot, ['diff', '--name-only', upstreamCheckBase, upstreamTargetRef])
    rawUpstreamFiles = out
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isIgnoredArtifact(s, doc.mainTex))
  } catch {
    rawUpstreamFiles = []
  }

  const lastPushed = await readLastPushedBlobs(orca.storage, repoRoot)
  const upstreamChangedFiles = await filterUnmatchedMirrorFiles({
    repoRoot,
    worktreePath: doc.worktreePath,
    mirrorCommit: upstreamTargetRef,
    rawFiles: rawUpstreamFiles,
    isReadOnly: Boolean(doc.isReadOnly),
    lastPushedBlobs: lastPushed
  })

  // Detect newly arrived/updated collaborator comments
  const commentsAfter = readOpenCommentSignatureMap(repoRoot)
  let newCommentsCount = 0
  for (const [tid, sig] of commentsAfter.entries()) {
    if (commentsBefore.get(tid) !== sig) newCommentsCount += 1
  }

  // Build exact incremental action list across the whole round (current worktree vs defaultBranch)
  const hasSourceSubdir = fs.existsSync(path.join(repoRoot, 'source'))
  const collected = await collectAllChanges({
    cwd: doc.worktreePath,
    baseCommit: pushDiffBase,
    targetRef: 'HEAD',
    isReadOnly: false,
    mainTex: doc.mainTex
  })

  // Count pending hunks/images across ALL changes about to be pushed (using both current view
  // and durable branch ledger so `last-pass` view still flags un-accepted items from earlier passes).
  const currentHunkStatus = new Map<string, string>()
  for (const h of doc.hunks) currentHunkStatus.set(`${h.file}::${h.newText}`, h.status)
  const effectivePendingHunksCount =
    pushDiffBase === doc.baseCommit
      ? pendingHunksCount
      : collected.rawHunks.filter((h) => {
          const k = `${h.file}::${h.newText}`
          const status = currentHunkStatus.get(k) ?? doc.savedHunkStates?.[k]?.status ?? 'pending'
          return status === 'pending'
        }).length

  const currentImgByFile = new Map((doc.imageChanges ?? []).map((im) => [im.file, im]))
  const effectivePendingImagesCount =
    pushDiffBase === doc.baseCommit
      ? pendingImagesCount
      : collected.imageChanges.filter((im) => {
          const cur = currentImgByFile.get(im.file)
          if (cur && (!im.newFileHash || !cur.newFileHash || cur.newFileHash === im.newFileHash)) {
            return cur.status === 'pending'
          }
          const saved = doc.savedImageStates?.[im.file]
          if (saved && (!im.newFileHash || !saved.newFileHash || saved.newFileHash === im.newFileHash)) {
            return saved.status === 'pending'
          }
          return true
        }).length

  const actionsMap = new Map<string, RemoteSyncFileAction>()
  for (const h of collected.rawHunks) {
    if (actionsMap.has(h.file)) continue
    const abs = path.join(doc.worktreePath, h.file)
    const sizeBytes = !h.isDeletedFile && fs.existsSync(abs) ? fs.statSync(abs).size : undefined
    actionsMap.set(h.file, {
      file: h.file,
      remotePath: mapLocalToRemotePath(h.file, hasSourceSubdir),
      action: h.isDeletedFile ? 'delete' : h.isNewFile ? 'add' : 'update',
      kind: 'text',
      sizeBytes
    })
  }
  for (const im of collected.imageChanges) {
    actionsMap.set(im.file, {
      file: im.file,
      remotePath: mapLocalToRemotePath(im.file, hasSourceSubdir),
      action: im.changeKind === 'deleted' ? 'delete' : im.changeKind === 'added' ? 'add' : 'update',
      kind: 'binary',
      sizeBytes: im.newSizeBytes
    })
  }
  for (const ofile of collected.otherFiles) {
    actionsMap.set(ofile.file, {
      file: ofile.file,
      remotePath: mapLocalToRemotePath(ofile.file, hasSourceSubdir),
      action: ofile.changeKind === 'deleted' ? 'delete' : ofile.changeKind === 'added' ? 'add' : 'update',
      kind: 'binary',
      sizeBytes: ofile.sizeBytes
    })
  }

  const actions = [...actionsMap.values()].sort((a, b) => a.file.localeCompare(b.file))

  const blocked = upstreamChangedFiles.length > 0 || newCommentsCount > 0
  let blockReason: string | undefined
  if (upstreamChangedFiles.length > 0 && newCommentsCount > 0) {
    blockReason = `Detected ${upstreamChangedFiles.length} online file edit(s) and ${newCommentsCount} new/updated comment(s). Push paused to prevent overwrites — review the online changes or safely merge them into this branch first.`
  } else if (upstreamChangedFiles.length > 0) {
    blockReason = `Detected online edits (${upstreamChangedFiles.slice(0, 4).join(', ')}${upstreamChangedFiles.length > 4 ? '…' : ''}). Push paused to prevent overwrites — review the online changes or safely merge them into this branch first.`
  } else if (newCommentsCount > 0) {
    blockReason = `Pulled ${newCommentsCount} new/updated online comment(s). Push paused so you can review them first.`
  }

  return {
    ok: true,
    blocked,
    blockReason,
    binding,
    pulledFresh,
    upstreamChangedFiles,
    newCommentsCount,
    pendingHunksCount: effectivePendingHunksCount,
    pendingImagesCount: effectivePendingImagesCount,
    actions,
    mirrorCommit: upstreamTargetRef,
    mirrorRef: mirrorRef || REMOTE_MIRROR_REF,
    mirrorBaseCommit: upstreamCheckBase
  }
}

export async function checkOnlineUpdates(opts: {
  orca: OrcaWorkerApi
  doc: ReviewDocument
}): Promise<{
  ok: boolean
  pulledFresh: boolean
  remoteMirror: RemoteMirrorStatus | null
  newCommentsCount: number
  summary?: string
  error?: string
}> {
  const { orca, doc } = opts
  const repoRoot = doc.repoRoot || doc.worktreePath
  const defaultBranch = doc.defaultBranch || 'main'
  const { binding, platform } = await resolveProjectBinding(orca, repoRoot, doc.paperSlug)

  if (!binding) {
    const existingMirror = await detectRemoteMirrorStatus({
      orca,
      repoRoot,
      worktreePath: doc.worktreePath,
      targetRef: doc.isReadOnly ? doc.targetRef || doc.branch : 'HEAD',
      mainTex: doc.mainTex,
      isReadOnly: Boolean(doc.isReadOnly)
    })
    return {
      ok: Boolean(existingMirror),
      pulledFresh: false,
      remoteMirror: existingMirror,
      newCommentsCount: 0,
      ...(existingMirror
        ? { summary: existingMirror.hasUpdates ? `检测到本地线上镜像有 ${existingMirror.changedFiles.length} 个文件更新` : '本地线上镜像已是最新' }
        : { error: '尚未绑定线上 LaTeX 项目链接，请先在「线上同步」中配置项目链接与凭据。' })
    }
  }

  const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
  if (!cookie) {
    return {
      ok: false,
      pulledFresh: false,
      remoteMirror: null,
      newCommentsCount: 0,
      error: cookieErr || '平台凭据未配置'
    }
  }

  const commentsBefore = readOpenCommentSignatureMap(repoRoot)
  const commentsCachePath = getRepoCommentsCachePath(repoRoot)
  const pullRes = await invokeBridge({
    cmd: 'pull_check',
    baseUrl: binding.baseUrl,
    projectId: binding.projectId,
    cookie,
    repoRoot,
    defaultBranch,
    commentsCachePath
  })
  if (!pullRes.ok) {
    return {
      ok: false,
      pulledFresh: false,
      remoteMirror: null,
      newCommentsCount: 0,
      error: String(pullRes.error || '线上只读检查失败')
    }
  }

  const commentsAfter = readOpenCommentSignatureMap(repoRoot)
  let newCommentsCount = 0
  for (const [tid, sig] of commentsAfter.entries()) {
    if (commentsBefore.get(tid) !== sig) newCommentsCount += 1
  }

  const remoteMirror = await detectRemoteMirrorStatus({
    orca,
    repoRoot,
    worktreePath: doc.worktreePath,
    targetRef: doc.isReadOnly ? doc.targetRef || doc.branch : 'HEAD',
    mainTex: doc.mainTex,
    isReadOnly: Boolean(doc.isReadOnly)
  })
  const summary = remoteMirror?.hasUpdates
    ? `检测到线上新改动（${remoteMirror.changedFiles.length} 个文件）`
    : newCommentsCount > 0
      ? `线上源码无新变动，拉取到 ${newCommentsCount} 条新增/更新批注`
      : '线上版本与当前分支已对齐，无新改动'
  return {
    ok: true,
    pulledFresh: true,
    remoteMirror,
    newCommentsCount,
    summary
  }
}

function formatMirrorStamp(iso?: string): string {
  const d = iso ? new Date(iso) : new Date()
  const safe = Number.isNaN(d.getTime()) ? new Date() : d
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(safe.getMonth() + 1)}-${pad(safe.getDate())} ${pad(safe.getHours())}:${pad(safe.getMinutes())}`
}

/**
 * Safely merge read-only online mirror updates into the current revision worktree
 * WITHOUT touching `main` or forcing a new major round.
 */
export async function mergeOnlineUpdatesIntoWorktree(opts: {
  orca?: OrcaWorkerApi
  repoRoot: string
  worktreePath: string
  branch: string
  mainTex?: string
  allowConflictMarkers?: boolean
}): Promise<MergeOnlineUpdatesResult> {
  const { orca, repoRoot, worktreePath, branch, mainTex, allowConflictMarkers = false } = opts
  const absWt = path.resolve(worktreePath)
  const mirror = await resolveRemoteMirrorRef(repoRoot)
  if (!mirror) {
    return { ok: false, error: '尚未拉取到线上镜像，请先点击「检查线上更新」。' }
  }

  let alreadyAncestor = false
  try {
    await runGit(absWt, ['merge-base', '--is-ancestor', mirror.commit, 'HEAD'])
    alreadyAncestor = true
  } catch {
    alreadyAncestor = false
  }
  if (alreadyAncestor) {
    return {
      ok: true,
      alreadyUpToDate: true,
      summary: '当前分支已包含最新线上版本，无需重复合入。'
    }
  }

  const stamp = formatMirrorStamp(mirror.syncedAt)
  const snapshot = await createWorktreeSnapshot(absWt, `合入线上同步 (${stamp}) 之前`)

  // Resolve git identity up front so both `git stash` and `git merge` work even without global user.name/email
  let identityPrefix: string[] = []
  try {
    const uName = (await runGit(absWt, ['config', 'user.name'])).trim()
    const uEmail = (await runGit(absWt, ['config', 'user.email'])).trim()
    if (!uName || !uEmail) {
      identityPrefix = ['-c', 'user.name=LaTeX Revise Studio', '-c', 'user.email=author@local']
    }
  } catch {
    identityPrefix = ['-c', 'user.name=LaTeX Revise Studio', '-c', 'user.email=author@local']
  }

  // Auto-clear stale unmerged (`UU`) index entries if the user already resolved all conflict markers on disk
  try {
    const unmergedRaw = await runGit(absWt, ['diff', '--name-only', '--diff-filter=U'])
    const unmergedFiles = unmergedRaw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    if (unmergedFiles.length > 0) {
      const stillMarked: string[] = []
      for (const rel of unmergedFiles) {
        const absFile = path.join(absWt, rel)
        try {
          if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
            const text = fs.readFileSync(absFile, 'utf8')
            if (/^(<{7}|={7}|>{7})/m.test(text)) {
              stillMarked.push(rel)
            }
          }
        } catch {
          // ignore binary/unreadable file check
        }
      }
      if (stillMarked.length > 0) {
        return {
          ok: false,
          hasConflicts: true,
          conflictedFiles: stillMarked,
          snapshotId: snapshot.snapshotId,
          error: `以下文件仍包含未解决的冲突标记（<<<<<<< / ======= / >>>>>>>）：${stillMarked.join(', ')}。请先解决冲突后再合入。`
        }
      }
      // Safe: all conflict markers are gone, so resetting index clears stale UU without modifying disk files
      await runGit(absWt, ['reset', '-q', 'HEAD'])
    }
  } catch {
    // non-fatal check
  }

  const dirtyLines = (await runGit(absWt, ['status', '--porcelain=v1', '-uall']))
    .split('\n')
    .filter((l) => l.trim() && !l.includes('.revise-review.json'))
  const wasDirty = dirtyLines.length > 0

  let stashed = false
  let stashRef = ''
  if (wasDirty) {
    try {
      const beforeTop = await runGit(absWt, ['rev-parse', '--verify', 'refs/stash']).catch(() => '')
      await runGit(absWt, [
        ...identityPrefix,
        'stash',
        'push',
        '--include-untracked',
        '-m',
        `lrs-online-merge-${Date.now()}`
      ])
      const afterTop = await runGit(absWt, ['rev-parse', '--verify', 'refs/stash']).catch(() => '')
      if (afterTop && afterTop.trim() !== beforeTop.trim()) {
        stashed = true
        stashRef = 'stash@{0}'
      }
    } catch (err) {
      return {
        ok: false,
        snapshotId: snapshot.snapshotId,
        error: `暂存本地未提交修改失败，已中止合入（零改动）：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  const dropTempStash = async () => {
    if (stashed && stashRef) {
      await runGit(absWt, ['stash', 'drop', '-q', stashRef]).catch(() => {})
      stashed = false
    }
  }

  const rollbackViaSnapshot = async (tagToDelete?: string) => {
    await runGit(absWt, ['merge', '--abort']).catch(() => {})
    if (tagToDelete) {
      await runGit(absWt, ['tag', '-d', tagToDelete]).catch(() => {})
    }
    await restoreWorktreeSnapshot(absWt, snapshot.ref)
    await dropTempStash()
  }

  try {
    await runGit(
      absWt,
      [
        ...identityPrefix,
        'merge',
        '--no-ff',
        '--no-edit',
        '-m',
        `Online sync merge (${stamp})`,
        mirror.commit
      ],
      30_000
    )
  } catch {
    let conflictedFiles: string[] = []
    try {
      const uOut = await runGit(absWt, ['diff', '--name-only', '--diff-filter=U'])
      conflictedFiles = uOut
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !isIgnoredArtifact(s, mainTex))
    } catch {
      conflictedFiles = []
    }
    if (!allowConflictMarkers || stashed) {
      const blockedByDirtyWorktree = stashed
      await rollbackViaSnapshot()
      const fileHint = conflictedFiles.length > 0 ? `（冲突文件：${conflictedFiles.join(', ')}）` : ''
      return {
        ok: false,
        hasConflicts: true,
        conflictedFiles,
        requiresCleanWorktree: blockedByDirtyWorktree,
        snapshotId: snapshot.snapshotId,
        error: blockedByDirtyWorktree
          ? `已提交历史与线上版本存在冲突${fileHint}，且当前工作树还有未提交修改，已安全回滚未改动任何文件。请先在「轮次敲定」里提交本地改动，再合入或选择「保留冲突标记合入」。`
          : `本地已提交改动与线上版本存在重叠冲突${fileHint}，已安全回滚未修改任何文件。可先点「查看线上改动」核对，再选择「保留冲突标记合入」手动或交由 Bot 解决。`
      }
    }
    return {
      ok: true,
      hasConflicts: true,
      conflictedFiles,
      snapshotId: snapshot.snapshotId,
      snapshot,
      summary: `已带冲突标记合入线上版本（${conflictedFiles.length} 个文件待解决冲突），可随时一键回退快照。`
    }
  }

  const mergedCommit = (await runGit(absWt, ['rev-parse', 'HEAD'])).trim()
  const checkpoint = await createPassCheckpointTag(absWt, branch, mergedCommit, `线上同步 (${stamp})`)

  if (stashed) {
    try {
      await runGit(absWt, ['stash', 'pop', '-q', stashRef], 30_000)
      stashed = false
    } catch {
      let conflictedFiles: string[] = []
      try {
        const uOut = await runGit(absWt, ['diff', '--name-only', '--diff-filter=U'])
        conflictedFiles = uOut
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => Boolean(s) && !isIgnoredArtifact(s, mainTex))
      } catch {
        conflictedFiles = []
      }
      if (!allowConflictMarkers) {
        await rollbackViaSnapshot(checkpoint.tag)
        const fileHint = conflictedFiles.length > 0 ? `（冲突文件：${conflictedFiles.join(', ')}）` : ''
        return {
          ok: false,
          hasConflicts: true,
          conflictedFiles,
          snapshotId: snapshot.snapshotId,
          error: `当前工作树未提交修改与线上新版在同一段落存在冲突${fileHint}，已安全回滚未改动任何文件。可先点「查看线上改动」比对，或点「保留冲突标记合入」后手动/让 Bot 融合。`
        }
      }
      await dropTempStash()
      return {
        ok: true,
        mergedCommit,
        checkpoint,
        snapshotId: snapshot.snapshotId,
        snapshot,
        hasConflicts: true,
        conflictedFiles,
        summary: `已合入线上版本并记为 #${checkpoint.passNumber}「${checkpoint.label}」，本地未提交改动有 ${conflictedFiles.length} 个文件需解决冲突标记（已存安全快照可一键回退）。`
      }
    }
  }

  if (orca) {
    await detectRemoteMirrorStatus({
      orca,
      repoRoot,
      worktreePath: absWt,
      targetRef: 'HEAD',
      mainTex,
      isReadOnly: false
    }).catch(() => null)
  }

  return {
    ok: true,
    mergedCommit,
    checkpoint,
    snapshotId: snapshot.snapshotId,
    snapshot,
    summary: `已无冲突合入线上版本并记为小轮里程碑 #${checkpoint.passNumber}「${checkpoint.label}」（${mergedCommit.slice(0, 7)}），本地修改完整保留。`
  }
}

export async function executeRemoteSyncPush(opts: {
  orca: OrcaWorkerApi
  doc: ReviewDocument
  selectedFiles: string[]
  allowDelete?: boolean
}): Promise<RemoteSyncPushResult> {
  const { orca, doc, selectedFiles, allowDelete = false } = opts
  const repoRoot = doc.repoRoot || doc.worktreePath
  const { binding, platform } = await resolveProjectBinding(orca, repoRoot, doc.paperSlug)
  if (!binding) {
    return {
      ok: false,
      pushedCount: 0,
      deletedCount: 0,
      failedFiles: [],
      summary: 'No remote project URL bound',
      error: 'No remote project URL bound'
    }
  }
  const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
  if (!cookie) {
    return {
      ok: false,
      pushedCount: 0,
      deletedCount: 0,
      failedFiles: [],
      summary: 'Platform credentials missing',
      error: cookieErr
    }
  }

  const defaultBranch = doc.defaultBranch || 'main'
  const { pushDiffBase } = await resolveSyncBaselines({
    repoRoot,
    doc,
    defaultBranch
  })
  const hasSourceSubdir = fs.existsSync(path.join(repoRoot, 'source'))
  const selSet = new Set(selectedFiles)
  const collected = await collectAllChanges({
    cwd: doc.worktreePath,
    baseCommit: pushDiffBase,
    targetRef: 'HEAD',
    isReadOnly: false,
    mainTex: doc.mainTex
  })

  const actions: RemoteSyncFileAction[] = []
  const added = new Set<string>()
  const pushAct = (file: string, action: 'update' | 'add' | 'delete', kind: 'text' | 'binary') => {
    if (!selSet.has(file) || added.has(file)) return
    added.add(file)
    actions.push({
      file,
      remotePath: mapLocalToRemotePath(file, hasSourceSubdir),
      action,
      kind
    })
  }
  for (const h of collected.rawHunks) {
    pushAct(h.file, h.isDeletedFile ? 'delete' : h.isNewFile ? 'add' : 'update', 'text')
  }
  for (const im of collected.imageChanges) {
    pushAct(im.file, im.changeKind === 'deleted' ? 'delete' : im.changeKind === 'added' ? 'add' : 'update', 'binary')
  }
  for (const ofile of collected.otherFiles) {
    pushAct(ofile.file, ofile.changeKind === 'deleted' ? 'delete' : ofile.changeKind === 'added' ? 'add' : 'update', 'binary')
  }

  if (actions.length === 0) {
    return { ok: true, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: 'No selected files to sync' }
  }

  const res = await invokeBridge({
    cmd: 'push',
    baseUrl: binding.baseUrl,
    projectId: binding.projectId,
    cookie,
    worktreePath: doc.worktreePath,
    actions,
    allowDelete
  })

  if (res.ok) {
    const failedSet = new Set(
      Array.isArray(res.failedFiles) ? (res.failedFiles as { file: string }[]).map((f) => f.file) : []
    )
    const pushedFiles = actions.map((a) => a.file).filter((f) => !failedSet.has(f))
    await recordLastPushedBlobs(orca, repoRoot, doc.worktreePath, pushedFiles)
  }

  return {
    ok: Boolean(res.ok),
    pushedCount: Number(res.pushedCount ?? 0),
    deletedCount: Number(res.deletedCount ?? 0),
    ...(res.otDocsCount !== undefined ? { otDocsCount: Number(res.otDocsCount) } : {}),
    ...(res.otOpsCount !== undefined ? { otOpsCount: Number(res.otOpsCount) } : {}),
    ...(res.preservedCommentsCount !== undefined
      ? { preservedCommentsCount: Number(res.preservedCommentsCount) }
      : {}),
    ...(res.uploadedCount !== undefined ? { uploadedCount: Number(res.uploadedCount) } : {}),
    failedFiles: Array.isArray(res.failedFiles)
      ? (res.failedFiles as { file: string; error: string }[])
      : [],
    summary: String(res.summary || (res.ok ? 'Sync completed' : 'Sync failed')),
    ...(res.error ? { error: String(res.error) } : {})
  }
}

/* ------------------------------------------------------ Local Git closeout */

export async function commitWorktreeChanges(
  worktreePath: string,
  message: string
): Promise<{ ok: boolean; commit?: string; summary?: string; error?: string }> {
  const absWt = path.resolve(worktreePath)
  const msg = message.trim()
  if (!msg) return { ok: false, error: 'Commit message cannot be empty' }

  try {
    await runGit(absWt, ['add', '-A'])
    await runGit(absWt, ['reset', '-q', '--', '*.revise-review.json']).catch(() => {})
    try {
      await runGit(absWt, ['diff', '--cached', '--quiet'])
      return { ok: false, error: 'No uncommitted changes in this worktree' }
    } catch {
      // Exit code 1 means there ARE staged changes to commit
    }
    try {
      await runGit(absWt, ['commit', '-q', '-m', msg])
    } catch {
      await runGit(absWt, [
        '-c',
        'user.name=LaTeX Revise Studio',
        '-c',
        'user.email=author@local',
        'commit',
        '-q',
        '-m',
        msg
      ])
    }
    const sha = (await runGit(absWt, ['rev-parse', '--short', 'HEAD'])).trim()
    return { ok: true, commit: sha, summary: `Committed to branch (${sha})` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function mergeBranchIntoDefault(opts: {
  repoRoot: string
  worktreePath: string
  sourceBranch: string
  defaultBranch: string
  commitDirtyFirst?: boolean
  commitMessage?: string
}): Promise<{ ok: boolean; summary?: string; error?: string }> {
  const { repoRoot, worktreePath, sourceBranch, defaultBranch, commitDirtyFirst, commitMessage } = opts
  const absRoot = path.resolve(repoRoot)
  const absWt = path.resolve(worktreePath)

  if (sourceBranch === defaultBranch) {
    return { ok: false, error: `Already on default branch ${defaultBranch}; nothing to merge` }
  }

  const wtStatus = (await runGit(absWt, ['status', '--porcelain=v1', '-uall']))
    .split('\n')
    .filter((l) => l.trim() && !l.includes('.revise-review.json'))
  if (wtStatus.length > 0) {
    if (!commitDirtyFirst) {
      return {
        ok: false,
        error: `Worktree has ${wtStatus.length} uncommitted change(s). Commit first or enable auto-commit before merge.`
      }
    }
    const cRes = await commitWorktreeChanges(absWt, commitMessage || `Revise studio closeout (${sourceBranch})`)
    if (!cRes.ok) return { ok: false, error: cRes.error }
  }

  const mainStatus = (await runGit(absRoot, ['status', '--porcelain=v1', '-uall']))
    .split('\n')
    .filter((l) => l.trim() && !l.includes('.revise-review.json'))
  if (mainStatus.length > 0) {
    return {
      ok: false,
      error: `Main checkout (${defaultBranch}) has uncommitted edits; merge aborted to protect your work.`
    }
  }
  const mainCur = (await runGit(absRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  if (mainCur !== defaultBranch) {
    return {
      ok: false,
      error: `Main repo is currently on ${mainCur} instead of ${defaultBranch}. Switch back to ${defaultBranch} first.`
    }
  }

  let identityPrefix: string[] = []
  try {
    const userName = (await runGit(absRoot, ['config', 'user.name'])).trim()
    const userEmail = (await runGit(absRoot, ['config', 'user.email'])).trim()
    if (!userName || !userEmail) {
      identityPrefix = ['-c', 'user.name=LaTeX Revise Studio', '-c', 'user.email=author@local']
    }
  } catch {
    identityPrefix = ['-c', 'user.name=LaTeX Revise Studio', '-c', 'user.email=author@local']
  }

  try {
    await runGit(
      absRoot,
      [...identityPrefix, 'merge', '--no-ff', '-m', `Merge branch '${sourceBranch}' into ${defaultBranch}`, sourceBranch],
      30_000
    )
    const newSha = (await runGit(absRoot, ['rev-parse', '--short', 'HEAD'])).trim()
    return { ok: true, summary: `Merged ${sourceBranch} into ${defaultBranch} (${newSha})` }
  } catch (err) {
    await runGit(absRoot, ['merge', '--abort']).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: `Merge into ${defaultBranch} conflicted and was safely aborted: ${msg.slice(0, 200)}`
    }
  }
}
