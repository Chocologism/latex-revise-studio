import type { EditorSession } from 'orca/frame'
import type { ReviewDocument, ReviewHunk, ReviewImageChange } from '../types'

const EMPTY_DOC: ReviewDocument = {
  schemaVersion: 1,
  worktreePath: '',
  revisionsDir: '',
  paperSlug: '',
  round: 'R1',
  iterationTag: 'R1.1',
  branch: '',
  baseCommit: '',
  headCommit: '',
  mainTex: '',
  cleanPdfPath: null,
  diffPdfPath: null,
  changelogPath: null,
  generatedAt: 0,
  hunks: [],
  imageChanges: [],
  otherFiles: [],
  unmatchedDecisions: [],
  verifyWithAdvisor: []
}

/**
 * Conflict-safe 3-way merge for `.revise-review.json`.
 * Preserves local draft comments and review status changes typed by the user
 * while absorbing incoming worker updates (newly completed parallel proposals,
 * external auto-synced changes, refreshed PDF paths, updated compile summaries).
 * If a hunk or image was externally modified and reopened by the worker, the
 * worker's reopened `pending` status wins so no new edit goes unreviewed.
 */
function hunkIdentitySig(h: ReviewHunk): string {
  if (h.contentHash) return `${h.file}\0#${h.contentHash}`
  if (h.newText.trim().length > 0) return `${h.file}\0N\0${h.newText}`
  return `${h.file}\0E\0${h.oldText}\0${h.contextBefore.trim().slice(-80)}`
}

function buildHunkLookup(list: ReviewHunk[]): (target: ReviewHunk) => ReviewHunk | undefined {
  const bySig = new Map<string, ReviewHunk[]>()
  const byId = new Map<string, ReviewHunk>()
  for (const h of list) {
    byId.set(h.hunkId, h)
    const sig = hunkIdentitySig(h)
    const bucket = bySig.get(sig)
    if (bucket) bucket.push(h)
    else bySig.set(sig, [h])
  }
  const claimed = new Set<ReviewHunk>()
  return (target: ReviewHunk): ReviewHunk | undefined => {
    const sig = hunkIdentitySig(target)
    const bucket = bySig.get(sig)?.filter((cand) => !claimed.has(cand))
    if (bucket && bucket.length > 0) {
      let best = bucket[0]
      let bestDist = Math.abs(best.newStart - target.newStart)
      for (const cand of bucket.slice(1)) {
        const d = Math.abs(cand.newStart - target.newStart)
        if (d < bestDist) {
          bestDist = d
          best = cand
        }
      }
      claimed.add(best)
      return best
    }
    const sameId = byId.get(target.hunkId)
    if (
      sameId &&
      !claimed.has(sameId) &&
      sameId.file === target.file &&
      Math.abs(sameId.newStart - target.newStart) <= 5
    ) {
      claimed.add(sameId)
      return sameId
    }
    return undefined
  }
}

export function mergeReviewDocuments(
  base: ReviewDocument,
  outside: ReviewDocument,
  mine: ReviewDocument
): ReviewDocument {
  const findBase = buildHunkLookup(base.hunks)
  const findMine = buildHunkLookup(mine.hunks)

  const mergedHunks: ReviewHunk[] = outside.hunks.map((outHunk) => {
    const baseHunk = findBase(outHunk)
    const myHunk = findMine(outHunk)
    if (!myHunk) return outHunk

    const externallyEdited = Boolean(
      outHunk.reopenedAfterEdit || (baseHunk && outHunk.newText !== baseHunk.newText)
    )
    const statusChangedByMe = baseHunk ? myHunk.status !== baseHunk.status : myHunk.status !== 'pending'
    const draftChangedByMe = baseHunk
      ? myHunk.draftComment !== baseHunk.draftComment
      : myHunk.draftComment !== ''

    return {
      ...outHunk,
      status: externallyEdited ? outHunk.status : statusChangedByMe ? myHunk.status : outHunk.status,
      draftComment: draftChangedByMe ? myHunk.draftComment : outHunk.draftComment,
      pdfPageHint: myHunk.pdfPageHint ?? outHunk.pdfPageHint
    }
  })

  const baseImgById = new Map<string, ReviewImageChange>((base.imageChanges ?? []).map((x) => [x.imageId, x]))
  const mineImgById = new Map<string, ReviewImageChange>((mine.imageChanges ?? []).map((x) => [x.imageId, x]))
  const mergedImages: ReviewImageChange[] = (outside.imageChanges ?? []).map((outImg) => {
    const baseImg = baseImgById.get(outImg.imageId)
    const myImg = mineImgById.get(outImg.imageId)
    if (!myImg) return outImg
    const externallyEdited = Boolean(
      outImg.reopenedAfterEdit || (baseImg && outImg.contentHash !== baseImg.contentHash)
    )
    const statusChangedByMe = baseImg ? myImg.status !== baseImg.status : myImg.status !== 'pending'
    const draftChangedByMe = baseImg
      ? myImg.draftComment !== baseImg.draftComment
      : myImg.draftComment !== ''
    return {
      ...outImg,
      status: externallyEdited ? outImg.status : statusChangedByMe ? myImg.status : outImg.status,
      draftComment: draftChangedByMe ? myImg.draftComment : outImg.draftComment
    }
  })

  return {
    ...outside,
    hunks: mergedHunks,
    imageChanges: mergedImages
  }
}

export function startReviewSession(): Promise<EditorSession<ReviewDocument>> {
  if (!orca.document) {
    throw new Error('orca.document is only available inside a custom editor frame')
  }
  return orca.document.session<ReviewDocument>({
    decode: (content) => {
      if (content.kind !== 'text' || !content.text.trim()) return EMPTY_DOC
      try {
        return JSON.parse(content.text) as ReviewDocument
      } catch {
        return EMPTY_DOC
      }
    },
    encode: (doc) => ({
      kind: 'text',
      text: JSON.stringify(doc)
    }),
    merge: (base, outside, mine) => mergeReviewDocuments(base, outside, mine),
    debounceMs: 250
  })
}
