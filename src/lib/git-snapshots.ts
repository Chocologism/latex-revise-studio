import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { WorktreeSnapshot } from '../types'
import { isIgnoredArtifact } from './git-repo'

const execFileAsync = promisify(execFile)

const SNAPSHOT_REF_PREFIX = 'refs/revise-studio/snapshots/'
const MAX_SNAPSHOTS_PER_REPO = 25

async function gitWithEnv(
  cwd: string,
  args: string[],
  envExtra: Record<string, string> = {},
  timeoutMs = 20_000
): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: { ...process.env, ...envExtra },
    timeout: timeoutMs,
    maxBuffer: 24 * 1024 * 1024
  })
  return stdout
}

async function buildWorkingTreeObject(worktreePath: string): Promise<{ treeSha: string; headSha: string }> {
  const absWt = path.resolve(worktreePath)
  const headSha = (await gitWithEnv(absWt, ['rev-parse', 'HEAD'])).trim()
  const tmpIdx = path.join(
    os.tmpdir(),
    `lrs-snap-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  )
  try {
    // Seed temporary index from HEAD, then stage ALL tracked + untracked non-ignored files
    await gitWithEnv(absWt, ['read-tree', headSha], { GIT_INDEX_FILE: tmpIdx })
    await gitWithEnv(absWt, ['add', '-A'], { GIT_INDEX_FILE: tmpIdx })
    // Never capture review studio session JSON files inside snapshots
    await gitWithEnv(absWt, ['rm', '--cached', '--ignore-unmatch', '-q', '--', '*.revise-review.json'], {
      GIT_INDEX_FILE: tmpIdx
    }).catch(() => {})
    const treeSha = (await gitWithEnv(absWt, ['write-tree'], { GIT_INDEX_FILE: tmpIdx })).trim()
    return { treeSha, headSha }
  } finally {
    fs.rmSync(tmpIdx, { force: true })
  }
}

async function pruneOldSnapshots(worktreePath: string): Promise<void> {
  try {
    const out = await gitWithEnv(worktreePath, [
      'for-each-ref',
      '--sort=-creatordate',
      '--format=%(refname)',
      SNAPSHOT_REF_PREFIX
    ])
    const refs = out
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const stale of refs.slice(MAX_SNAPSHOTS_PER_REPO)) {
      await gitWithEnv(worktreePath, ['update-ref', '-d', stale]).catch(() => {})
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Capture an exact, zero-history-pollution snapshot of the entire worktree
 * (HEAD commit + staged + unstaged + untracked text & binary files) under a hidden ref.
 */
export async function createWorktreeSnapshot(
  worktreePath: string,
  label: string,
  jobId?: string
): Promise<WorktreeSnapshot> {
  const absWt = path.resolve(worktreePath)
  const { treeSha, headSha } = await buildWorkingTreeObject(absWt)
  const snapshotId = `snap_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
  const ref = `${SNAPSHOT_REF_PREFIX}${snapshotId}`
  const msg = `[revise-studio snapshot] ${label.slice(0, 140)}`
  const commitSha = (
    await gitWithEnv(absWt, ['commit-tree', treeSha, '-p', headSha, '-m', msg])
  ).trim()
  await gitWithEnv(absWt, ['update-ref', ref, commitSha])
  void pruneOldSnapshots(absWt)

  return {
    snapshotId,
    ref,
    createdAt: Date.now(),
    label: label.slice(0, 120),
    ...(jobId ? { jobId } : {})
  }
}

/**
 * Compute a concise human-readable delta between a hidden snapshot and the current working tree
 * (captures both committed and uncommitted/untracked changes produced by a Bot task).
 */
export async function summarizeSnapshotDelta(
  worktreePath: string,
  snapshotRef: string,
  mainTex?: string
): Promise<{
  summary: string
  added: string[]
  modified: string[]
  deleted: string[]
}> {
  const absWt = path.resolve(worktreePath)
  const { treeSha: curTree } = await buildWorkingTreeObject(absWt)
  const raw = await gitWithEnv(absWt, ['diff-tree', '-r', '--name-status', '-z', `${snapshotRef}^{tree}`, curTree])

  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  const parts = raw.split('\0')
  let i = 0
  while (i < parts.length) {
    const code = parts[i]
    if (!code) {
      i += 1
      continue
    }
    const file = parts[i + 1]
    i += 2
    if (!file || isIgnoredArtifact(file, mainTex)) continue
    if (code.startsWith('A')) added.push(file)
    else if (code.startsWith('D')) deleted.push(file)
    else modified.push(file)
  }

  const snippets: string[] = []
  const fmtList = (arr: string[]) =>
    arr.slice(0, 3).map((f) => path.posix.basename(f)).join('、') + (arr.length > 3 ? ` 等 ${arr.length} 个` : '')
  if (modified.length > 0) snippets.push(`修改 ${modified.length} 个（${fmtList(modified)}）`)
  if (added.length > 0) snippets.push(`新增 ${added.length} 个（${fmtList(added)}）`)
  if (deleted.length > 0) snippets.push(`删除 ${deleted.length} 个（${fmtList(deleted)}）`)

  return {
    summary: snippets.length > 0 ? snippets.join('；') : '工作树文件无实质变化',
    added,
    modified,
    deleted
  }
}

/**
 * Restore the worktree cleanly to the exact file state & HEAD commit recorded in a hidden snapshot,
 * without touching `*.revise-review.json` or ignored build artifacts.
 */
export async function restoreWorktreeSnapshot(
  worktreePath: string,
  snapshotRef: string
): Promise<{ ok: boolean; restoredFiles: number; removedFiles: number; error?: string }> {
  const absWt = path.resolve(worktreePath)

  // Verify snapshot ref exists and inspect its original parent HEAD commit
  let snapCommit = ''
  let parentHead = ''
  try {
    snapCommit = (await gitWithEnv(absWt, ['rev-parse', '--verify', `${snapshotRef}^{commit}`])).trim()
    parentHead = (await gitWithEnv(absWt, ['rev-parse', '--verify', `${snapCommit}^1`])).trim()
  } catch {
    return { ok: false, restoredFiles: 0, removedFiles: 0, error: '未找到对应的隐藏快照，可能已被 Git 清理' }
  }

  // Backup in-memory any review JSON files in the worktree root so we never wipe session state
  const reviewBackups = new Map<string, string>()
  try {
    for (const f of fs.readdirSync(absWt)) {
      if (f.endsWith('.revise-review.json')) {
        const full = path.join(absWt, f)
        reviewBackups.set(full, fs.readFileSync(full, 'utf8'))
      }
    }
  } catch {
    // ignore
  }

  try {
    // 0. Clear any in-progress merge state (e.g. conflict-marker online merge) before restoring files
    await gitWithEnv(absWt, ['merge', '--abort']).catch(() => {})

    // 1. List files present in snapshot tree vs current worktree (tracked + non-ignored untracked)
    const snapFilesRaw = await gitWithEnv(absWt, ['ls-tree', '-r', '-z', '--name-only', `${snapCommit}^{tree}`])
    const snapFiles = new Set(snapFilesRaw.split('\0').filter(Boolean))

    const curTrackedRaw = await gitWithEnv(absWt, ['ls-files', '-z'])
    const curUntrackedRaw = await gitWithEnv(absWt, ['ls-files', '--others', '--exclude-standard', '-z'])
    const curFiles = new Set([
      ...curTrackedRaw.split('\0').filter(Boolean),
      ...curUntrackedRaw.split('\0').filter(Boolean)
    ])

    // 2. If HEAD moved forward (e.g. Bot made commits on this branch), reset branch HEAD back to pre-job HEAD
    const curHead = (await gitWithEnv(absWt, ['rev-parse', 'HEAD'])).trim()
    if (parentHead && curHead !== parentHead) {
      await gitWithEnv(absWt, ['reset', '--mixed', '-q', parentHead])
    } else {
      await gitWithEnv(absWt, ['reset', '-q', 'HEAD'])
    }

    // 3. Remove any non-ignored files added after the snapshot
    let removedFiles = 0
    for (const f of curFiles) {
      if (f.endsWith('.revise-review.json')) continue
      if (!snapFiles.has(f)) {
        const abs = path.join(absWt, f)
        if (fs.existsSync(abs)) {
          fs.rmSync(abs, { force: true })
          removedFiles += 1
        }
      }
    }

    // 4. Materialize every file from the snapshot tree onto the working tree using a temp index
    const tmpIdx = path.join(
      os.tmpdir(),
      `lrs-restore-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    )
    try {
      await gitWithEnv(absWt, ['read-tree', `${snapCommit}^{tree}`], { GIT_INDEX_FILE: tmpIdx })
      await gitWithEnv(absWt, ['checkout-index', '-a', '-f'], { GIT_INDEX_FILE: tmpIdx })
    } finally {
      fs.rmSync(tmpIdx, { force: true })
    }

    // 5. Re-sync real index cleanly against parentHead so staged/unstaged state is tidy
    await gitWithEnv(absWt, ['reset', '--mixed', '-q', parentHead || 'HEAD'])

    return { ok: true, restoredFiles: snapFiles.size, removedFiles }
  } catch (err) {
    return {
      ok: false,
      restoredFiles: 0,
      removedFiles: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    for (const [full, text] of reviewBackups.entries()) {
      try {
        fs.writeFileSync(full, text, 'utf8')
      } catch {
        // ignore
      }
    }
  }
}
