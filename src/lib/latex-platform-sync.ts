import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  PlatformCredentialConfig,
  PlatformKind,
  RemoteProjectBinding,
  RemoteSyncFileAction,
  RemoteSyncPreflightResult,
  RemoteSyncPushResult,
  ReviewDocument
} from '../types'
import { collectAllChanges, isIgnoredArtifact, runGit } from './git-repo'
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
const SECRET_KEY_PREFIX = 'reviseStudio.cookie.'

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
  const platforms = await loadPlatformConfigs(orca)
  const bindingsMap = await loadProjectBindingsMap(orca)
  const absRoot = path.resolve(repoRoot)

  const projectUrl = bindingsMap[absRoot] || ''
  const parsed = parseLatexProjectUrl(projectUrl)
  if (!parsed) {
    return { binding: null, platform: null }
  }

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

async function resolveActiveCookie(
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

/**
 * Resolve the true Git baselines for Online Sync independently of the UI's visual
 * baseline mode (`last-pass`, historical checkpoint tag, etc.):
 * - `upstreamCheckBase`: `doc.baseCommit` only when the author explicitly switched
 *   to `default-branch` to reconcile upstream changes; otherwise `merge-base(defaultBranch, HEAD)`.
 *   This guarantees viewing `last-pass` NEVER triggers false upstream collaborator blocks!
 * - `pushDiffBase`: `defaultBranch`'s commit (on revision branches), ensuring EVERY
 *   file changed across all passes of the round relative to online `defaultBranch` is
 *   included in the push list — never omitting earlier-pass edits.
 */
export async function resolveSyncBaselines(opts: {
  repoRoot: string
  doc: ReviewDocument
  defaultBranch: string
}): Promise<{ upstreamCheckBase: string; pushDiffBase: string }> {
  const { repoRoot, doc, defaultBranch } = opts
  let defaultSha: string | null = null
  try {
    const out = (await runGit(repoRoot, ['rev-parse', '--verify', `${defaultBranch}^{commit}`])).trim()
    if (out) defaultSha = out
  } catch {
    defaultSha = null
  }

  if (doc.branch !== defaultBranch && defaultSha) {
    let mergeBase: string | null = null
    try {
      const mb = (await runGit(doc.worktreePath, ['merge-base', defaultBranch, 'HEAD'])).trim()
      if (mb) mergeBase = mb
    } catch {
      mergeBase = null
    }
    const upstreamCheckBase =
      doc.baseMode === 'default-branch' && doc.baseCommit
        ? doc.baseCommit
        : mergeBase || doc.baseCommit
    return {
      upstreamCheckBase,
      pushDiffBase: defaultSha
    }
  }

  return {
    upstreamCheckBase: doc.baseCommit,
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

  const { upstreamCheckBase, pushDiffBase } = await resolveSyncBaselines({
    repoRoot,
    doc,
    defaultBranch
  })

  // Detect upstream manuscript changes on defaultBranch ahead of the true fork/reconciled baseline
  let upstreamChangedFiles: string[] = []
  try {
    const out = await runGit(repoRoot, ['diff', '--name-only', upstreamCheckBase, defaultBranch])
    upstreamChangedFiles = out
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isIgnoredArtifact(s, doc.mainTex))
  } catch {
    upstreamChangedFiles = []
  }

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
    blockReason = `Detected ${upstreamChangedFiles.length} upstream collaborator file edit(s) and ${newCommentsCount} new/updated comment(s). Push blocked to prevent overwrites — switch Base to "${defaultBranch} HEAD" to reconcile first.`
  } else if (upstreamChangedFiles.length > 0) {
    blockReason = `Detected upstream collaborator edits (${upstreamChangedFiles.slice(0, 4).join(', ')}${upstreamChangedFiles.length > 4 ? '…' : ''}). Push blocked to prevent overwrites — switch Base to "${defaultBranch} HEAD" to reconcile first.`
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
    actions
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
