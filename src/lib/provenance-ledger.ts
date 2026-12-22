import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ProvenanceActorKind, ProvenanceEntry } from '../types'
import { getRepoProvenancePath } from './storage-paths'

const MAX_PROVENANCE_ENTRIES = 800

type ProvenanceStoreFile = {
  schemaVersion: 1
  entries: ProvenanceEntry[]
}

function normalizeSnippet(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim()
}

export function readProvenanceLedger(repoRoot: string): ProvenanceEntry[] {
  const filePath = getRepoProvenancePath(repoRoot)
  if (!fs.existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ProvenanceStoreFile
    return Array.isArray(parsed?.entries) ? parsed.entries : []
  } catch {
    return []
  }
}

export function writeProvenanceLedger(repoRoot: string, entries: ProvenanceEntry[]): void {
  const filePath = getRepoProvenancePath(repoRoot)
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const trimmed = entries.slice(0, MAX_PROVENANCE_ENTRIES)
    const tmp = `${filePath}.tmp.${process.pid}`
    fs.writeFileSync(
      tmp,
      JSON.stringify({ schemaVersion: 1, entries: trimmed } satisfies ProvenanceStoreFile, null, 2),
      'utf8'
    )
    fs.renameSync(tmp, filePath)
  } catch {
    // non-fatal cache write
  }
}

export function appendProvenanceEntry(
  repoRoot: string,
  input: Omit<ProvenanceEntry, 'entryId' | 'timestamp'> & { timestamp?: number }
): ProvenanceEntry {
  const entries = readProvenanceLedger(repoRoot)
  const ts = input.timestamp ?? Date.now()
  const normNew = normalizeSnippet(input.newSnippet).slice(0, 360)
  const normOld = input.oldSnippet ? normalizeSnippet(input.oldSnippet).slice(0, 360) : undefined

  // Coalesce rapid consecutive keystrokes by the same actor on the same file & line within 25s
  const head = entries[0]
  if (
    head &&
    !head.milestoneTag &&
    head.file === input.file &&
    head.actorKind === input.actorKind &&
    head.actorName === input.actorName &&
    Math.abs(ts - head.timestamp) < 25_000 &&
    (head.lineHint === undefined ||
      input.lineHint === undefined ||
      Math.abs(head.lineHint - input.lineHint) <= 6)
  ) {
    head.newSnippet = normNew || head.newSnippet
    head.timestamp = ts
    if (input.summary) head.summary = input.summary
    if (input.autoAbsorbed !== undefined) head.autoAbsorbed = input.autoAbsorbed
    writeProvenanceLedger(repoRoot, entries)
    return head
  }

  const entry: ProvenanceEntry = {
    entryId: `prov_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    file: input.file,
    actorKind: input.actorKind,
    actorName: input.actorName,
    ...(input.actorColor ? { actorColor: input.actorColor } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
    ...(normOld ? { oldSnippet: normOld } : {}),
    newSnippet: normNew,
    ...(input.lineHint !== undefined ? { lineHint: input.lineHint } : {}),
    timestamp: ts,
    ...(input.milestoneTag ? { milestoneTag: input.milestoneTag } : {}),
    ...(input.autoAbsorbed ? { autoAbsorbed: true } : {})
  }
  entries.unshift(entry)
  writeProvenanceLedger(repoRoot, entries)
  return entry
}

export function stampPendingProvenanceToMilestone(
  repoRoot: string,
  milestoneTag: string
): number {
  const entries = readProvenanceLedger(repoRoot)
  let stamped = 0
  for (const e of entries) {
    if (!e.milestoneTag) {
      e.milestoneTag = milestoneTag
      stamped += 1
    }
  }
  if (stamped > 0) {
    writeProvenanceLedger(repoRoot, entries)
  }
  return stamped
}

export function summarizeActorsForMilestone(
  entries: ProvenanceEntry[],
  milestoneTag: string
): Array<{ actorKind: ProvenanceActorKind; actorName: string; count: number }> {
  const map = new Map<string, { actorKind: ProvenanceActorKind; actorName: string; count: number }>()
  for (const e of entries) {
    if (e.milestoneTag !== milestoneTag) continue
    const key = `${e.actorKind}::${e.actorName}`
    const prev = map.get(key)
    if (prev) prev.count += 1
    else map.set(key, { actorKind: e.actorKind, actorName: e.actorName, count: 1 })
  }
  return [...map.values()].sort((a, b) => b.count - a.count)
}

export function matchProvenanceForHunk(opts: {
  entries: ProvenanceEntry[]
  file: string
  newText: string
  oldText: string
  newStart?: number
  milestoneTag?: string
}): ProvenanceEntry | null {
  const { entries, file, newText, oldText, newStart, milestoneTag } = opts
  if (entries.length === 0) return null
  const normNew = normalizeSnippet(newText)
  const normOld = normalizeSnippet(oldText)

  const scoped = milestoneTag
    ? entries.filter((e) => e.file === file && e.milestoneTag === milestoneTag)
    : entries.filter((e) => e.file === file)
  const pool = scoped.length > 0 ? scoped : entries.filter((e) => e.file === file)

  for (const e of pool) {
    if (e.newSnippet && normNew) {
      const probe = e.newSnippet.slice(0, 120)
      if (probe.length >= 8 && (normNew.includes(probe) || probe.includes(normNew.slice(0, 120)))) {
        return e
      }
    }
    if (!normNew && e.oldSnippet && normOld) {
      const probeOld = e.oldSnippet.slice(0, 120)
      if (probeOld.length >= 8 && (normOld.includes(probeOld) || probeOld.includes(normOld.slice(0, 120)))) {
        return e
      }
    }
  }

  // Fallback line-proximity match for short single-word/punctuation cloud edits
  if (newStart !== undefined) {
    const byLine = pool.find(
      (e) => e.lineHint !== undefined && Math.abs(e.lineHint - newStart) <= 3
    )
    if (byLine) return byLine
  }
  return null
}
