import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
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

const execFileAsync = promisify(execFile)

const BRIDGE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'overleaf_sync_bridge.py')
const PLATFORMS_STORAGE_KEY = 'reviseStudio.platforms.v1'
const BINDINGS_STORAGE_KEY = 'reviseStudio.projectBindings.v1'
const SECRET_KEY_PREFIX = 'reviseStudio.cookie.'
const FALLBACK_COOKIE_DIR = path.join(os.homedir(), '.config', 'researchos', 'lrs_cookies')

function expandHome(p: string): string {
  if (!p) return ''
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

export function defaultPlatforms(): PlatformCredentialConfig[] {
  return [
    {
      id: 'cstcloud',
      kind: 'cstcloud',
      label: '科技云 LaTeX',
      baseUrl: 'https://latex.cstcloud.cn',
      cookieMode: 'file',
      cookieFilePath: '~/.config/researchos/cstcloud_latex.cookie'
    },
    {
      id: 'ustc',
      kind: 'ustc',
      label: '中国科大 LaTeX',
      baseUrl: 'https://latex.ustc.edu.cn',
      cookieMode: 'file',
      cookieFilePath: '~/.config/researchos/ustc_latex.cookie'
    },
    {
      id: 'overleaf',
      kind: 'overleaf',
      label: 'Overleaf',
      baseUrl: 'https://www.overleaf.com',
      cookieMode: 'file',
      cookieFilePath: '~/.config/researchos/overleaf.cookie'
    }
  ]
}

export function parseLatexProjectUrl(rawUrl: string): {
  projectUrl: string
  baseUrl: string
  projectId: string
  platformKind: PlatformKind
  platformLabel: string
} | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    const m = /\/project\/([A-Za-z0-9_-]{8,64})/.exec(u.pathname)
    if (!m) return null
    const baseUrl = `${u.protocol}//${u.host}`.replace(/\/$/, '')
    const host = u.hostname.toLowerCase()
    let platformKind: PlatformKind = 'custom'
    let platformLabel = u.host
    if (host.includes('cstcloud.cn')) {
      platformKind = 'cstcloud'
      platformLabel = '科技云 LaTeX'
    } else if (host.includes('ustc.edu.cn')) {
      platformKind = 'ustc'
      platformLabel = '中国科大 LaTeX'
    } else if (host.includes('overleaf.com')) {
      platformKind = 'overleaf'
      platformLabel = 'Overleaf'
    }
    return {
      projectUrl: `${baseUrl}/project/${m[1]}`,
      baseUrl,
      projectId: m[1],
      platformKind,
      platformLabel
    }
  } catch {
    return null
  }
}

type CstCloudConfigEntry = {
  baseUrl: string
  cookieFile: string
  projects: { local_name?: string; project_id?: string; enabled?: boolean }[]
}

function readCstCloudConfig(customPath?: string): CstCloudConfigEntry | null {
  const p = expandHome(customPath || '') || path.join(os.homedir(), '.config', 'researchos', 'cstcloud_papers.json')
  if (!fs.existsSync(p)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as {
      base_url?: string
      cookie_file?: string
      projects?: { local_name?: string; project_id?: string; enabled?: boolean }[]
    }
    return {
      baseUrl: (raw.base_url || 'https://latex.cstcloud.cn').replace(/\/$/, ''),
      cookieFile: raw.cookie_file || '~/.config/researchos/cstcloud_latex.cookie',
      projects: Array.isArray(raw.projects) ? raw.projects : []
    }
  } catch {
    return null
  }
}

function fallbackCookieFile(platformId: string): string {
  const safe = platformId.replace(/[^A-Za-z0-9._-]+/g, '_')
  return path.join(FALLBACK_COOKIE_DIR, `${safe}.cookie`)
}

async function readSecretCookie(orca: OrcaWorkerApi, platformId: string): Promise<string | null> {
  try {
    const val = await orca.secrets.get(`${SECRET_KEY_PREFIX}${platformId}`)
    if (val && val.trim()) return val.trim()
  } catch {
    // Secrets API may be unavailable in test/mock environments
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
    // Fallback to chmod 0600 file outside any repo
    fs.mkdirSync(FALLBACK_COOKIE_DIR, { recursive: true, mode: 0o700 })
    const target = fallbackCookieFile(platformId)
    fs.writeFileSync(target, `${value.trim()}\n`, { mode: 0o600 })
    fs.chmodSync(target, 0o600)
  }
}

function readCookieFromFilePath(filePath: string): { cookie: string | null; error?: string } {
  const abs = expandHome(filePath)
  if (!abs || !fs.existsSync(abs)) {
    return { cookie: null, error: `Cookie 文件不存在：${filePath}` }
  }
  const st = fs.lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) {
    return { cookie: null, error: `Cookie 路径不是普通文件：${filePath}` }
  }
  if ((st.mode & 0o077) !== 0) {
    return { cookie: null, error: `Cookie 文件权限过宽，请先执行 chmod 600 ${filePath}` }
  }
  const raw = fs.readFileSync(abs, 'utf8').trim()
  if (!raw || !raw.includes('=')) {
    return { cookie: null, error: `Cookie 文件内容为空或格式无效：${filePath}` }
  }
  return { cookie: raw }
}

export async function loadPlatformConfigs(
  orca: OrcaWorkerApi,
  cstcloudConfigPath?: string
): Promise<PlatformCredentialConfig[]> {
  const defaults = defaultPlatforms()
  const cstCfg = readCstCloudConfig(cstcloudConfigPath)
  if (cstCfg) {
    const cst = defaults.find((p) => p.id === 'cstcloud')
    if (cst) {
      cst.baseUrl = cstCfg.baseUrl
      cst.cookieFilePath = cstCfg.cookieFile
    }
  }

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
  },
  cstcloudConfigPath?: string
): Promise<PlatformCredentialConfig[]> {
  const list = await loadPlatformConfigs(orca, cstcloudConfigPath)
  const cleanBase = update.baseUrl.trim().replace(/\/$/, '')
  const nextItem: PlatformCredentialConfig = {
    id: update.id,
    kind: update.kind,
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

  return await loadPlatformConfigs(orca, cstcloudConfigPath)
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
  }
  await orca.storage.set(BINDINGS_STORAGE_KEY, map as unknown as never)
}

export async function resolveProjectBinding(
  orca: OrcaWorkerApi,
  repoRoot: string,
  paperSlug: string,
  cstcloudConfigPath?: string
): Promise<{
  binding: RemoteProjectBinding | null
  platform: PlatformCredentialConfig | null
  registeredInCstCloudScript: boolean
}> {
  const platforms = await loadPlatformConfigs(orca, cstcloudConfigPath)
  const bindingsMap = await loadProjectBindingsMap(orca)
  const absRoot = path.resolve(repoRoot)

  let projectUrl = bindingsMap[absRoot] || ''
  let source: 'plugin' | 'cstcloud-config' = 'plugin'
  let registeredInCstCloudScript = false

  const cstCfg = readCstCloudConfig(cstcloudConfigPath)
  const cstMatch = cstCfg?.projects.find((p) => p.local_name === paperSlug && p.project_id)
  if (cstMatch) {
    registeredInCstCloudScript = true
    if (!projectUrl) {
      projectUrl = `${cstCfg!.baseUrl}/project/${cstMatch.project_id}`
      source = 'cstcloud-config'
    }
  }

  const parsed = parseLatexProjectUrl(projectUrl)
  if (!parsed) {
    return { binding: null, platform: null, registeredInCstCloudScript }
  }

  const matchedPlatform =
    platforms.find((p) => p.baseUrl.replace(/\/$/, '').toLowerCase() === parsed.baseUrl.toLowerCase()) ??
    platforms.find((p) => p.kind === parsed.platformKind) ??
    null

  let cookieConfigured = false
  let cookieSourceLabel = '未配置 Cookie'
  if (matchedPlatform) {
    if (matchedPlatform.cookieMode === 'inline') {
      cookieConfigured = Boolean(matchedPlatform.hasInlineCookie)
      cookieSourceLabel = cookieConfigured ? '插件加密存储（OS Keyring / 0600）' : '未填入内联 Cookie'
    } else if (matchedPlatform.cookieFilePath) {
      const absFile = expandHome(matchedPlatform.cookieFilePath)
      cookieConfigured = fs.existsSync(absFile)
      cookieSourceLabel = cookieConfigured
        ? `本地文件 ${matchedPlatform.cookieFilePath}`
        : `缺少文件 ${matchedPlatform.cookieFilePath}`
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
      source,
      cookieConfigured,
      cookieSourceLabel
    },
    platform: matchedPlatform,
    registeredInCstCloudScript:
      registeredInCstCloudScript && Boolean(cstMatch && parsed.projectId === cstMatch.project_id)
  }
}

async function resolveActiveCookie(
  orca: OrcaWorkerApi,
  platform: PlatformCredentialConfig | null
): Promise<{ cookie: string | null; error?: string }> {
  if (!platform) {
    return { cookie: null, error: '未匹配到该平台配置，请先在同步设置中配置对应平台 Cookie' }
  }
  if (platform.cookieMode === 'inline') {
    const val = await readSecretCookie(orca, platform.id)
    if (!val) return { cookie: null, error: `请先在同步设置中填写「${platform.label}」的 Cookie` }
    return { cookie: val }
  }
  if (!platform.cookieFilePath) {
    return { cookie: null, error: `请为「${platform.label}」指定本地 Cookie 文件路径或改用加密内联存储` }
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
      reject(new Error('线上同步桥接脚本执行超时'))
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
        reject(new Error(stderr.trim() || stdout.trim() || '桥接脚本返回非 JSON 输出'))
      }
    })
    proc.stdin.write(JSON.stringify(payload))
    proc.stdin.end()
  })
}

function readOpenCommentSignatureMap(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>()
  const p = path.join(repoRoot, 'review_history', 'comments.json')
  if (!fs.existsSync(p)) return map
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

export async function runRemoteSyncPreflight(opts: {
  orca: OrcaWorkerApi
  doc: ReviewDocument
  syncPullScript?: string
  cstcloudConfigPath?: string
}): Promise<RemoteSyncPreflightResult> {
  const { orca, doc, syncPullScript, cstcloudConfigPath } = opts
  const repoRoot = doc.repoRoot || doc.worktreePath
  const defaultBranch = doc.defaultBranch || 'main'

  const { binding, platform, registeredInCstCloudScript } = await resolveProjectBinding(
    orca,
    repoRoot,
    doc.paperSlug,
    cstcloudConfigPath
  )

  const pendingHunksCount = doc.hunks.filter((h) => h.status === 'pending').length
  const pendingImagesCount = (doc.imageChanges ?? []).filter((im) => im.status === 'pending').length

  if (!binding) {
    return {
      ok: false,
      blocked: true,
      blockReason: '尚未为此论文绑定 Overleaf / 科技云 / 中科大 LaTeX 项目链接，请先在下方填写项目 URL。',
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
      blockReason: cookieErr || '未配置有效 Cookie',
      binding,
      pulledFresh: false,
      upstreamChangedFiles: [],
      newCommentsCount: 0,
      pendingHunksCount,
      pendingImagesCount,
      actions: []
    }
  }

  // Record pre-pull comments & main HEAD
  const commentsBefore = readOpenCommentSignatureMap(repoRoot)
  let pulledFresh = false

  // Step 1: Mandatory single-paper read-only pull before pushing to prevent overwriting collaborator edits!
  const pullScriptCandidate =
    expandHome(syncPullScript || '') ||
    path.join(os.homedir(), 'ResearchOS', '01_Vault', '90_Meta', 'Scripts', 'cstcloud_paper_sync.py')

  if (registeredInCstCloudScript && fs.existsSync(pullScriptCandidate)) {
    try {
      const args = [pullScriptCandidate, '--project', doc.paperSlug, '--no-push', '--no-notify']
      if (cstcloudConfigPath?.trim()) {
        args.push('--config', expandHome(cstcloudConfigPath))
      }
      await execFileAsync(resolvePythonBin(), args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
      pulledFresh = true
    } catch (err) {
      const code = (err as { code?: number })?.code
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        blocked: true,
        blockReason:
          code === 2
            ? '推送前只读拉取检测到 Cookie 已过期，请刷新平台 Cookie 后重试。'
            : `推送前只读拉取失败，已安全中止（${msg.slice(0, 220)}）`,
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
  } else {
    try {
      const pullRes = await invokeBridge({
        cmd: 'pull_check',
        baseUrl: binding.baseUrl,
        projectId: binding.projectId,
        cookie,
        repoRoot,
        defaultBranch
      })
      if (!pullRes.ok) {
        return {
          ok: false,
          blocked: true,
          blockReason: `推送前线上检查失败，已安全中止：${String(pullRes.error || '未知错误')}`,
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
        blockReason: `推送前线上检查异常，已安全中止：${msg}`,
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
  }

  // Step 2: Check whether main moved ahead of baseCommit with real manuscript changes (collaborator edits!)
  let upstreamChangedFiles: string[] = []
  try {
    const out = await runGit(repoRoot, ['diff', '--name-only', doc.baseCommit, defaultBranch])
    upstreamChangedFiles = out
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isIgnoredArtifact(s, doc.mainTex))
  } catch {
    upstreamChangedFiles = []
  }

  // Also detect newly arrived/updated open collaborator comments
  const commentsAfter = readOpenCommentSignatureMap(repoRoot)
  let newCommentsCount = 0
  for (const [tid, sig] of commentsAfter.entries()) {
    if (commentsBefore.get(tid) !== sig) newCommentsCount += 1
  }

  // Step 3: Build exact incremental action list (current worktree vs baseCommit)
  const hasSourceSubdir = fs.existsSync(path.join(repoRoot, 'source'))
  const collected = await collectAllChanges({
    cwd: doc.worktreePath,
    baseCommit: doc.baseCommit,
    targetRef: 'HEAD',
    isReadOnly: false,
    mainTex: doc.mainTex
  })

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
    blockReason = `检测到线上有合作者新修改（${upstreamChangedFiles.length} 个文件）且有 ${newCommentsCount} 条新增/更新批注！已拦截推送以防覆盖。请先在顶栏把基线切到「最新 ${defaultBranch}」对照处理。`
  } else if (upstreamChangedFiles.length > 0) {
    blockReason = `检测到线上有合作者直接修改（${upstreamChangedFiles.slice(0, 4).join('、')}${upstreamChangedFiles.length > 4 ? ' 等' : ''}）！已拦截推送以防覆盖。请先在顶栏把基线切到「最新 ${defaultBranch}」对照合并。`
  } else if (newCommentsCount > 0) {
    blockReason = `刚刚拉取到 ${newCommentsCount} 条新增/更新的线上批注！已暂停推送，建议先点顶栏批注图标查看后再决定是否同步。`
  }

  return {
    ok: true,
    blocked,
    blockReason,
    binding,
    pulledFresh,
    upstreamChangedFiles,
    newCommentsCount,
    pendingHunksCount,
    pendingImagesCount,
    actions
  }
}

export async function executeRemoteSyncPush(opts: {
  orca: OrcaWorkerApi
  doc: ReviewDocument
  selectedFiles: string[]
  allowDelete?: boolean
  cstcloudConfigPath?: string
}): Promise<RemoteSyncPushResult> {
  const { orca, doc, selectedFiles, allowDelete = false, cstcloudConfigPath } = opts
  const repoRoot = doc.repoRoot || doc.worktreePath
  const { binding, platform } = await resolveProjectBinding(orca, repoRoot, doc.paperSlug, cstcloudConfigPath)
  if (!binding) {
    return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: '未绑定线上项目链接', error: '未绑定线上项目链接' }
  }
  const { cookie, error: cookieErr } = await resolveActiveCookie(orca, platform)
  if (!cookie) {
    return { ok: false, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: '缺少平台 Cookie', error: cookieErr }
  }

  const hasSourceSubdir = fs.existsSync(path.join(repoRoot, 'source'))
  const selSet = new Set(selectedFiles)
  const collected = await collectAllChanges({
    cwd: doc.worktreePath,
    baseCommit: doc.baseCommit,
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
    return { ok: true, pushedCount: 0, deletedCount: 0, failedFiles: [], summary: '没有选中的可同步变更文件' }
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
    failedFiles: Array.isArray(res.failedFiles)
      ? (res.failedFiles as { file: string; error: string }[])
      : [],
    summary: String(res.summary || (res.ok ? '同步完成' : '同步失败')),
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
  if (!msg) return { ok: false, error: '提交说明不能为空' }

  try {
    await runGit(absWt, ['add', '-A'])
    await runGit(absWt, ['reset', '-q', '--', '*.revise-review.json']).catch(() => {})
    try {
      await runGit(absWt, ['diff', '--cached', '--quiet'])
      return { ok: false, error: '工作树当前没有需要提交的新改动' }
    } catch {
      // Exit code 1 means there ARE staged changes to commit
    }
    await runGit(absWt, ['commit', '-q', '-m', msg])
    const sha = (await runGit(absWt, ['rev-parse', '--short', 'HEAD'])).trim()
    return { ok: true, commit: sha, summary: `已提交到本地分支（${sha}）` }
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
    return { ok: false, error: `当前已在主分支 ${defaultBranch} 上，无需合并` }
  }

  // 1. Check worktree dirty state
  const wtStatus = (await runGit(absWt, ['status', '--porcelain=v1', '-uall']))
    .split('\n')
    .filter((l) => l.trim() && !l.includes('.revise-review.json'))
  if (wtStatus.length > 0) {
    if (!commitDirtyFirst) {
      return {
        ok: false,
        error: `当前工作树有 ${wtStatus.length} 处未提交改动，请先提交（或勾选「合并前自动提交当前工作树改动」）。`
      }
    }
    const cRes = await commitWorktreeChanges(absWt, commitMessage || `Revise studio closeout (${sourceBranch})`)
    if (!cRes.ok) return { ok: false, error: cRes.error }
  }

  // 2. Verify main repo checkout is clean and on defaultBranch
  const mainStatus = (await runGit(absRoot, ['status', '--porcelain=v1', '-uall']))
    .split('\n')
    .filter((l) => l.trim() && !l.includes('.revise-review.json'))
  if (mainStatus.length > 0) {
    return {
      ok: false,
      error: `主仓（${defaultBranch}）存在未提交改动，已中止合并以免覆盖主仓内容。`
    }
  }
  const mainCur = (await runGit(absRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  if (mainCur !== defaultBranch) {
    return {
      ok: false,
      error: `主仓当前检出在 ${mainCur} 而非 ${defaultBranch}，请先将主仓切回 ${defaultBranch}。`
    }
  }

  // 3. Perform safe --no-ff merge; abort cleanly on conflict
  try {
    await runGit(absRoot, ['merge', '--no-ff', '-m', `Merge branch '${sourceBranch}' into ${defaultBranch}`, sourceBranch], 30_000)
    const newSha = (await runGit(absRoot, ['rev-parse', '--short', 'HEAD'])).trim()
    return { ok: true, summary: `已成功将 ${sourceBranch} 合并到本地 ${defaultBranch}（${newSha}）` }
  } catch (err) {
    await runGit(absRoot, ['merge', '--abort']).catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: `合并到 ${defaultBranch} 发生冲突，已自动中止保护现场。请先将基线切到「最新 ${defaultBranch}」解决冲突：${msg.slice(0, 200)}`
    }
  }
}
