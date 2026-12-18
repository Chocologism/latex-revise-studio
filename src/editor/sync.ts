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
export function mergeReviewDocuments(
  base: ReviewDocument,
  outside: ReviewDocument,
  mine: ReviewDocument
): ReviewDocument {
  const baseById = new Map<string, ReviewHunk>(base.hunks.map((h) => [h.hunkId, h]))
  const mineById = new Map<string, ReviewHunk>(mine.hunks.map((h) => [h.hunkId, h]))

  const mergedHunks: ReviewHunk[] = outside.hunks.map((outHunk) => {
    const baseHunk = baseById.get(outHunk.hunkId)
    const myHunk = mineById.get(outHunk.hunkId)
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
      text: JSON.stringify(doc, null, 2)
    }),
    merge: (base, outside, mine) => mergeReviewDocuments(base, outside, mine),
    debounceMs: 250
  })
}
