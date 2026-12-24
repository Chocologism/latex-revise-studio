import { assert, test } from 'orca/testing'
import {
  alignFullManuscriptParagraphs,
  applyHunkPatchesToText,
  attachMetadataToHunks,
  computeThreeWayDiff,
  computeWordDiff,
  parseChangelogMarkdown,
  parseUnifiedDiff
} from './diff-engine'
import { buildThreeWayLatexDiffTarget } from './live-three-way'

const SAMPLE_DIFF = `diff --git a/source/main.tex b/source/main.tex
index 1111111..2222222 100644
--- a/source/main.tex
+++ b/source/main.tex
@@ -10,5 +10,5 @@
 Line ten unchanged.
-We adopt an isothermal profile $\\kappa(r)$ with unclear scaling. \\todo{Clarify this sentence}
+We adopt a spherical profile $\\kappa(R)$ whose $1/R$ factor matches isothermal scaling.
 Line twelve unchanged.
@@ -40,4 +40,4 @@
 Before table discussion.
-The slope is $t \\simeq 1.94$ in this single-band fit.
+Single-band degeneracy prevents separating the two model components uniquely.
 After table discussion.
`

const SAMPLE_CHANGELOG = `# Revision Change Log — R1.1

- **Base Commit**: \`1111111111111111111111111111111111111111\` → **Draft Commit**: \`2222222\`

## 1. Consolidated Decision Digest (一次性集中待拍板清单)

1. **\`R1-C13a\`** \`[跨源张力：线上批注 vs 口头说明]\`:
   - **冲突/张力详情**：线上批注要求列斜率具体数值，口头补充明确不要写具体数值。
   - **本轮默认处理**：按最新口头指示删去具体斜率数值。
   - **如需改判**：回复 \`C13a 补回斜率数值\`。

2. **\`R1-C15\`** \`[缺料跳过]\`:
   - **详情**：原稿 4 处 TODO 占位符缺外部元数据。
   - **本轮默认处理**：原样保留未动。

## 3. Full Item-by-Item Traceability Table (100% Closed Accounting)

| ID | Author (Tier) | Source & Original Anchor | Status | Modified Span (\`source/main.tex\`) | Summary of Change / Rationale |
| :--- | :--- | :--- | :--- | :--- | :--- |
| \`R1-C01\` | Advisor | Inline \`\\todo{...}\` @ \`L11\` | \`applied\` | \`L11\` | 澄清 1/R 径向标度并移除行内标记。 |
| \`R1-C13\` | Advisor | \`OnlineThread:abc\` @ \`L41\` | \`applied\` | \`L41\` | 删去未约束斜率数值，强调单波段简并限制。 |
| \`R1-C15\` | 原稿标记 | \`TODO\` @ \`L232\` | \`skipped\` | 原位保留未动 | 缺观测元数据，跳过不编造。 |

## 5. Follow-up Checklist (Verify with Collaborator)
- **确认 \`R1-C13\` 是否完全不写斜率数值**
`

test('parses unified git diff and attaches changelog rationale + decision metadata', () => {
  const rawHunks = parseUnifiedDiff(SAMPLE_DIFF)
  assert.equal(rawHunks.length, 2)
  assert.equal(rawHunks[0].file, 'source/main.tex')
  assert.equal(rawHunks[0].newStart, 11)
  assert.equal(rawHunks[1].newStart, 41)

  const parsed = parseChangelogMarkdown(SAMPLE_CHANGELOG)
  assert.equal(parsed.iterationTag, 'R1.1')
  assert.equal(parsed.baseCommit, '1111111111111111111111111111111111111111')

  const { hunks, unmatchedDecisions } = attachMetadataToHunks(rawHunks, parsed)
  assert.equal(hunks.length, 2)
  assert.equal(hunks[0].feedbackItems[0].id, 'R1-C01')
  assert.equal(hunks[0].needsDecision, false)
  assert.equal(hunks[1].feedbackItems[0].id, 'R1-C13')
  assert.equal(hunks[1].needsDecision, true)
  assert.ok(hunks[1].feedbackItems[0].overrideHint?.includes('C13a'))
  assert.equal(unmatchedDecisions.length, 1)
  assert.equal(unmatchedDecisions[0].id, 'R1-C15')
})

test('computes LaTeX-aware word-level diff segments', () => {
  const segs = computeWordDiff(
    'We adopt $\\kappa(r)$ with poor wording.',
    'We adopt $\\kappa(R)$ with clear physical scaling.'
  )
  assert.ok(segs.some((s) => s.kind === 'del' && s.text.includes('\\kappa(r)')))
  assert.ok(segs.some((s) => s.kind === 'add' && s.text.includes('\\kappa(R)')))
  assert.ok(segs.some((s) => s.kind === 'equal' && s.text.includes('We adopt')))
})

test('applies multiple parallel proposals to the exact same .tex file bottom-to-top without drift', () => {
  const file = [
    '\\section{Intro}',
    'First draft sentence A.',
    'Keep untouched middle line.',
    'Second draft sentence B.',
    'Keep untouched footer.',
    'Third draft sentence C.'
  ].join('\n')

  const res = applyHunkPatchesToText(file, [
    {
      hunkId: 'H01',
      expectedText: 'First draft sentence A.',
      replacementText: 'Refined sentence A line 1.\nRefined sentence A line 2.',
      hintLine: 2
    },
    {
      hunkId: 'H02',
      expectedText: 'Second draft sentence B.',
      replacementText: 'Refined sentence B.',
      hintLine: 4
    },
    {
      hunkId: 'H03',
      expectedText: 'Third draft sentence C.',
      replacementText: 'Refined sentence C.',
      hintLine: 6
    }
  ])

  assert.equal(res.skipped.length, 0)
  assert.equal(res.applied.length, 3)
  assert.ok(res.nextContent.includes('Refined sentence A line 2.\nKeep untouched middle line.'))
  assert.ok(res.nextContent.includes('Refined sentence B.\nKeep untouched footer.\nRefined sentence C.'))
})

test('anchored fallback safely applies proposal when external commit edited part of hunk, and rejects unrelated spans', () => {
  const diskTex = [
    '    \\end{figure}',
    '',
    '    At smaller radii ($\\lesssim 100\\,\\mathrm{pc}$), the present dataset does not yet pin down the profile.',
    '',
    '    \\begin{figure}[!htbp]',
    '        \\centering',
    '        \\caption{Updated externally in R1.2 commit (top row; observed image minus PL light).}',
    '        \\label{fig:flux-ratio}',
    '    \\end{figure}',
    '',
    '\\subsection*{Stellar mass of the primary lens}',
    'Keep following section intact.'
  ].join('\n')

  const staleExpected = [
    '    At smaller radii ($\\lesssim 100\\,\\mathrm{pc}$), the present dataset does not yet pin down the profile.',
    '',
    '    \\begin{figure}[!htbp]',
    '        \\centering',
    '        \\caption{Old R1.1 caption wording before external commit.}',
    '        \\label{fig:flux-ratio}',
    '    \\end{figure}',
    ''
  ].join('\n')

  const replacement = [
    '    At smaller radii ($\\lesssim 100\\,\\mathrm{pc}$), BPL produces a more extended arc.',
    '',
    '    \\begin{figure}[!htbp]',
    '        \\centering',
    '        \\caption{Final verified vertical-layout Fig. 6 caption.}',
    '        \\label{fig:flux-ratio}',
    '    \\end{figure}',
    ''
  ].join('\n')

  const res = applyHunkPatchesToText(diskTex, [
    {
      hunkId: 'H16',
      expectedText: staleExpected,
      replacementText: replacement,
      hintLine: 3,
      contextBefore: '    \\end{figure}\n',
      contextAfter: '\\subsection*{Stellar mass of the primary lens}\n',
      allowAnchoredFallback: true
    }
  ])

  assert.equal(res.skipped.length, 0)
  assert.deepEqual(res.applied, ['H16'])
  assert.ok(
    res.nextContent.includes(
      '    \\end{figure}\n\n    At smaller radii ($\\lesssim 100\\,\\mathrm{pc}$), BPL produces a more extended arc.'
    )
  )
  assert.ok(
    res.nextContent.includes(
      '        \\label{fig:flux-ratio}\n    \\end{figure}\n\n\\subsection*{Stellar mass of the primary lens}\nKeep following section intact.'
    )
  )

  // Completely unrelated content between anchors must still be refused safely
  const unrelatedDisk = [
    '    \\end{figure}',
    '',
    '    Completely different telescope calibration appendix discussing unrelated data.',
    '\\subsection*{Stellar mass of the primary lens}'
  ].join('\n')
  const rejected = applyHunkPatchesToText(unrelatedDisk, [
    {
      hunkId: 'H16',
      expectedText: staleExpected,
      replacementText: replacement,
      hintLine: 3,
      contextBefore: '    \\end{figure}\n',
      contextAfter: '\\subsection*{Stellar mass of the primary lens}\n',
      allowAnchoredFallback: true
    }
  ])
  assert.equal(rejected.applied.length, 0)
  assert.equal(rejected.skipped.length, 1)
})

test('alignFullManuscriptParagraphs with 3-way baseText classifies online multi-line rewrites & % comments as cloud-edit even with local tail edits', () => {
  const baseDoc = [
    '\\section*{Discussion}',
    'Unchanged opening paragraph.',
    '',
    'Finding the system without a dedicated search indicates that dwarf lenses are common. Wide-field space surveys with \\textit{Euclid} will uncover many lenses. Pairing surveys with follow-up will test dark matter models.'
  ].join('\n')

  const cloudDoc = [
    '\\section*{Discussion}',
    'Unchanged opening paragraph.',
    '',
    'As noted above, the discovery was entirely serendipitous, suggesting dwarf lenses are not rare. \\collab{Add some references}.',
    '%Finding the system without a dedicated search indicates that dwarf lenses are common.',
    'Pairing surveys with follow-up will test dark matter models.'
  ].join('\n')

  const localDoc = [
    '\\section*{Discussion}',
    'Unchanged opening paragraph.',
    '',
    '    ',
    'Finding the system without a dedicated search indicates that dwarf lenses are common. Wide-field space surveys with \\textit{Euclid} will uncover many lenses. Pairing surveys with follow-up will test DM models.'
  ].join('\n')

  const rows = alignFullManuscriptParagraphs(cloudDoc, localDoc, baseDoc)
  const mainRow = rows.find((r) => r.changed && r.leftText.includes('As noted above'))
  assert.ok(mainRow, 'Expected changed row containing online rewrite')
  assert.ok(mainRow!.baseText !== undefined)

  const tw = computeThreeWayDiff(mainRow!.baseText!, mainRow!.leftText, mainRow!.rightText)
  // Online rewrite (`As noted above... \collab{Add some references}`) MUST be `cloud-edit` (purple), NOT `local-edit` (red deletion)!
  assert.ok(
    tw.segments.some(
      (s) => s.kind === 'cloud-edit' && s.cloudText.includes('As noted above')
    ),
    'Expected online collaborator rewrite in Full Dual-Column view to be classified as cloud-edit (purple)'
  )
  // Local AI Bot abbreviation edit (`dark matter` -> `DM`) MUST remain `local-edit` (green)
  assert.ok(
    tw.segments.some((s) => s.kind === 'local-edit' && s.localText.includes('DM')),
    'Expected local abbreviation edit in same paragraph to remain local-edit (green)'
  )
})

test('applyHunkPatchesToText cleanly deletes whole-line blocks without leaving an orphan blank line when replacementText is empty', () => {
  const doc = ['    % comment above', '    ', '', '    Finding the system...'].join('\n')
  const patched = applyHunkPatchesToText(doc, [
    {
      hunkId: 'H03',
      expectedText: '    ',
      replacementText: '',
      hintLine: 3
    }
  ])
  assert.deepEqual(patched.applied, ['H03'])
  assert.equal(patched.nextContent, ['    % comment above', '', '    Finding the system...'].join('\n'))
})

test('buildThreeWayLatexDiffTarget preserves unabsorbed online collaborator additions so Diff PDF never marks them as red deletions', () => {
  const baseDoc = [
    '\\abstract{Matter distributions on sub-galactic scales test competing dark matter models.}',
    '',
    '\\section*{Main}',
    'Observations have established dark matter (DM), yet its nature is unknown.',
    '',
    'Finding the lens indicates dwarf lenses are common. Future surveys will test dark matter models.'
  ].join('\n')

  const cloudDoc = [
    '\\abstract{The nature of dark matter represents a fundamental open question. Matter distributions on sub-galactic scales test competing dark matter models.}',
    '',
    '\\section*{Main}',
    'Observations have established dark matter (DM), yet its nature is unknown.',
    '',
    'As noted above, the discovery was serendipitous. Future surveys will test dark matter models.'
  ].join('\n')

  const localDoc = [
    '\\abstract{Matter distributions on sub-galactic scales test competing dark matter models.}',
    '',
    '\\section*{Main}',
    'Observations have established dark matter, yet its nature is unknown.',
    '',
    'Finding the lens indicates dwarf lenses are common. Future surveys will test DM models.'
  ].join('\n')

  const diffTarget = buildThreeWayLatexDiffTarget({
    baseText: baseDoc,
    cloudText: cloudDoc,
    localText: localDoc
  })

  // 1. Collaborator's new opening sentence in \abstract MUST be preserved (zero false red deletion in latexdiff!)
  assert.ok(diffTarget.includes('The nature of dark matter represents a fundamental open question.'))
  // 2. Collaborator's rewrite inside co-edited paragraph MUST also be preserved
  assert.ok(diffTarget.includes('As noted above, the discovery was serendipitous.'))
  // 3. Genuine local edits (`(DM)` removed in Main, `dark matter` -> `DM` in Discussion) MUST remain so latexdiff marks them!
  assert.ok(diffTarget.includes('Observations have established dark matter, yet its nature is unknown.'))
  assert.ok(diffTarget.includes('Future surveys will test DM models.'))
})
