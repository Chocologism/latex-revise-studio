import { assert, mockEditorHost, test } from 'orca/testing'
import type { ReviewDocument } from '../types'
import { startReviewSession } from './sync'

function makeDoc(overrides?: Partial<ReviewDocument>): ReviewDocument {
  return {
    schemaVersion: 1,
    worktreePath: '/tmp/paper-wt-R1',
    revisionsDir: '/tmp/paper-revisions',
    paperSlug: 'demo_paper',
    round: 'R1',
    iterationTag: 'R1.1',
    branch: 'revise/R1',
    baseCommit: 'aaaa111',
    headCommit: 'bbbb222',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [
      {
        hunkId: 'H01',
        file: 'source/main.tex',
        oldStart: 10,
        oldLines: 1,
        newStart: 10,
        newLines: 1,
        oldText: 'old 1',
        newText: 'new 1',
        contextBefore: '',
        contextAfter: '',
        wordDiff: [],
        status: 'pending',
        feedbackItems: [],
        needsDecision: false,
        draftComment: ''
      },
      {
        hunkId: 'H02',
        file: 'source/main.tex',
        oldStart: 30,
        oldLines: 1,
        newStart: 30,
        newLines: 1,
        oldText: 'old 2',
        newText: 'new 2',
        contextBefore: '',
        contextAfter: '',
        wordDiff: [],
        status: 'pending',
        feedbackItems: [],
        needsDecision: false,
        draftComment: ''
      }
    ],
    unmatchedDecisions: [],
    verifyWithAdvisor: [],
    ...overrides
  }
}

test('merges incoming background Bot proposal on H01 without wiping user draft comment on H02', async () => {
  const initial = makeDoc()
  const host = mockEditorHost({ text: JSON.stringify(initial) })
  try {
    const doc = await startReviewSession()

    // User is typing a follow-up comment on H02
    const mine: ReviewDocument = structuredClone(doc.value)
    mine.hunks[1].draftComment = '这里公式符号改成大写 R'
    mine.hunks[1].status = 'accepted'
    doc.change(mine)

    // Meanwhile, parallel Bot finishes H01 and worker writes proposal to disk
    const outside: ReviewDocument = structuredClone(initial)
    outside.hunks[0].latestProposal = {
      jobId: 'job_1',
      hunkId: 'H01',
      comment: '更紧凑',
      runner: 'orca-bot',
      structuralMode: false,
      proposedText: 'tighter new 1',
      rationale: '已收紧表达。',
      warnings: [],
      createdAt: 2
    }
    host.replace(JSON.stringify(outside))

    await host.flush()
    const saved = JSON.parse(host.text ?? '{}') as ReviewDocument
    assert.equal(saved.hunks[0].latestProposal?.proposedText, 'tighter new 1')
    assert.equal(saved.hunks[1].draftComment, '这里公式符号改成大写 R')
    assert.equal(saved.hunks[1].status, 'accepted')
    doc.dispose()
  } finally {
    host.dispose()
  }
})

test('preserves pdfPageHint and draftComment by content identity when H01 is pushed to cloud and H02 renumbers to H01', async () => {
  const initial = makeDoc()
  const host = mockEditorHost({ text: JSON.stringify(initial) })
  try {
    const doc = await startReviewSession()

    const mine: ReviewDocument = structuredClone(doc.value)
    mine.hunks[0].pdfPageHint = 1
    mine.hunks[1].pdfPageHint = 5
    mine.hunks[1].draftComment = '第二段备注不应因编号前移丢失'
    doc.change(mine)

    // Worker pushes H01 to Overleaf Cloud -> H01 vanishes, old H02 renumbers to H01
    const outside: ReviewDocument = structuredClone(initial)
    outside.generatedAt = 2
    outside.hunks = [
      {
        ...initial.hunks[1],
        hunkId: 'H01'
      }
    ]
    host.replace(JSON.stringify(outside))

    await host.flush()
    assert.equal(doc.value.hunks.length, 1)
    assert.equal(doc.value.hunks[0].hunkId, 'H01')
    assert.equal(doc.value.hunks[0].newText, 'new 2')
    assert.equal(doc.value.hunks[0].pdfPageHint, 5)
    assert.equal(doc.value.hunks[0].draftComment, '第二段备注不应因编号前移丢失')
    doc.dispose()
  } finally {
    host.dispose()
  }
})
