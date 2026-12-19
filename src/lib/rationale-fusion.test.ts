import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../worker'
import {
  attachMetadataToHunks,
  attachMetadataToImageChanges,
  mergeGitProvenance,
  mergeParsedChangelogs,
  parseChangelogMarkdown
} from './diff-engine'
import { collectAllChanges, collectProvenanceForDiff } from './git-repo'
import type { ReviewImageChange } from '../types'

function gitSync(cwd: string, args: string[], envExtra?: Record<string, string>): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com',
      ...(envExtra ?? {})
    }
  }).trim()
}

test('parses generic bilingual 3-column REVISION_CHANGELOG.md including figure targets', () => {
  const md = `# Revision Changelog — v2

| ID | Location | Summary / Rationale |
| :--- | :--- | :--- |
| \`C01\` | \`paper.tex:10-14\` | Clarify radial scaling factor for Reviewer 1. |
| \`C02\` | \`figures/fig2.pdf\` | Replace Fig. 2 with wide-field inset panel. |
`
  const parsed = parseChangelogMarkdown(md, 'REVISION_CHANGELOG.md')
  assert.equal(parsed.iterationTag, 'v2')
  assert.equal(parsed.tableItems.length, 2)
  assert.equal(parsed.tableItems[0].id, 'C01')
  assert.equal(parsed.tableItems[0].fileHint, 'paper.tex')
  assert.deepEqual(parsed.tableItems[0].lineRanges, [{ start: 10, end: 14 }])
  assert.equal(parsed.tableItems[1].id, 'C02')
  assert.deepEqual(parsed.tableItems[1].imageHints, ['figures/fig2.pdf'])

  const images: ReviewImageChange[] = [
    {
      imageId: 'IMG01',
      file: 'figures/fig2.pdf',
      changeKind: 'modified',
      format: 'pdf',
      texRefs: [],
      status: 'pending',
      draftComment: ''
    }
  ]
  const attachedImages = attachMetadataToImageChanges(images, parsed)
  assert.equal(attachedImages[0].feedbackItems?.length, 1)
  assert.equal(attachedImages[0].feedbackItems?.[0].id, 'C02')
  assert.ok(attachedImages[0].feedbackItems?.[0].rationale.includes('wide-field inset'))
})

test('merges multi-pass changelogs chronologically, overlays deltas on text & figures, and closes resolved decisions', () => {
  const r11 = `# Revision Change Log — R1.1
- **Base Commit**: \`aaaa111\` → **Draft Commit**: \`bbbb111\`

## 1. Consolidated Decision Digest
1. **\`R1-C13a\`** \`[跨源张力]\`:
   - **冲突/张力详情**：线上要求列斜率，口头要求不列。
   - **本轮默认处理**：删去斜率数值。
   - **如需改判**：回复 \`C13a 补回斜率\`。
2. **\`R1-C15\`** \`[缺料跳过]\`:
   - **详情**：4 处 TODO 待核实。
   - **本轮默认处理**：原样保留。

## 3. Full Item-by-Item Traceability Table
| ID | Author | Source | Status | Modified Span (\`source/main.tex\`) | Summary of Change / Rationale |
| :--- | :--- | :--- | :--- | :--- | :--- |
| \`R1-C01\` | Advisor | Inline @ \`L10\` | \`applied\` | \`L10\` | 澄清 1/R 径向标度。 |
| \`R1-C13\` | Advisor | Thread @ \`L40\` | \`applied\` | \`L40\` | 删去未约束斜率数值。 |
| \`R1-C15\` | Original | TODO @ \`L232\` | \`skipped\` | 原位保留 | 待核实元数据。 |
`

  const r14 = `# Revision Change Log — R1.4
- **Base Commit (main)**: \`aaaa111\` → **Current Snapshot (\`R1.4\`)**: \`dddd444\`

## 1. Consolidated Decision Digest (集中待拍板与跨轮备忘)
- **本轮无新增争议项**（14/14 全部闭环落实）。
- **唯一跨轮保留项（\`R1-C15\`，缺料跳过 \`skipped\`）**：Methods \`L232\` 占位符待核实。
- **与导师沟通可选看点**：图 4 已换入广角缩略插图。

## 2. Summary of \`R1.3\` → \`R1.4\` Deltas
| Target | Related ID / Source | Summary of Change |
| :--- | :--- | :--- |
| \`source/figs/fig4.pdf\` & \`source/main.tex:L40\` | \`R1-C13\` (Terminology & Fig 4) | 换入图 4 广角插图并统一术语为 secondary arc。 |
`

  const { parsed, loadedFiles } = mergeParsedChangelogs([
    { name: 'R1.4_changelog.md', path: '/tmp/R1.4_changelog.md', content: r14 },
    { name: 'R1.1_changelog.md', path: '/tmp/R1.1_changelog.md', content: r11 }
  ])

  // Natural chronological ordering even when input was reversed
  assert.deepEqual(
    loadedFiles.map((f) => f.name),
    ['R1.1_changelog.md', 'R1.4_changelog.md']
  )
  assert.equal(parsed.iterationTag, 'R1.4')
  assert.equal(parsed.draftCommit, 'dddd444')
  assert.equal(parsed.tableItems.length, 3)
  assert.equal(parsed.deltaItems?.length, 1)

  // R1-C13a resolved by R1.4; only R1-C15 stays open in decisions
  assert.equal(parsed.decisions.has('R1-C13a'), false)
  assert.equal(parsed.decisions.has('R1-C13'), false)
  assert.equal(parsed.decisions.has('R1-C15'), true)
  assert.equal(parsed.verifyWithAdvisor.length, 1)
  assert.ok(parsed.verifyWithAdvisor[0].includes('图 4'))

  const { hunks, unmatchedDecisions } = attachMetadataToHunks(
    [
      {
        file: 'source/main.tex',
        oldStart: 10,
        oldLines: 1,
        newStart: 10,
        newLines: 1,
        oldText: 'old 10',
        newText: 'new 10',
        contextBefore: '',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 40,
        oldLines: 1,
        newStart: 40,
        newLines: 1,
        oldText: 'old 40',
        newText: 'new 40',
        contextBefore: '',
        contextAfter: ''
      }
    ],
    parsed
  )

  assert.equal(hunks[0].feedbackItems.length, 1)
  assert.equal(hunks[0].feedbackItems[0].id, 'R1-C01')
  assert.equal(hunks[1].feedbackItems.length, 2)
  assert.equal(hunks[1].feedbackItems[0].origin, 'changelog')
  assert.equal(hunks[1].feedbackItems[1].origin, 'changelog-delta')
  assert.equal(hunks[1].feedbackItems[1].iterationTag, 'R1.4')
  assert.equal(hunks[1].needsDecision, false)
  // Historical R1.1 conflict background stays viewable as closed context without triggering yellow flag
  assert.equal(hunks[1].feedbackItems[0].decisionResolved, true)
  assert.ok(hunks[1].feedbackItems[0].decisionDetail?.includes('斜率'))
  assert.equal(unmatchedDecisions.length, 1)
  assert.equal(unmatchedDecisions[0].id, 'R1-C15')

  const imgs = attachMetadataToImageChanges(
    [
      {
        imageId: 'IMG01',
        file: 'source/figs/fig4.pdf',
        changeKind: 'modified',
        format: 'pdf',
        texRefs: [],
        status: 'pending',
        draftComment: ''
      }
    ],
    parsed
  )
  assert.equal(imgs[0].feedbackItems?.length, 1)
  assert.equal(imgs[0].feedbackItems?.[0].origin, 'changelog-delta')
  assert.ok(imgs[0].feedbackItems?.[0].rationale.includes('广角插图'))
})

test('collects Git commit fallback, detects uncommitted edits, and avoids duplicating changelog-covered commits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-prov-'))
  try {
    gitSync(tmpDir, ['init', '-b', 'main'])
    const baseTex = [
      '\\documentclass{article}',
      '\\begin{document}',
      'Paragraph one baseline.',
      'Spacer A.',
      'Spacer B.',
      'Spacer C.',
      'Spacer D.',
      'Spacer E.',
      'Spacer F.',
      'Paragraph two baseline.',
      'Spacer G.',
      'Spacer H.',
      'Spacer I.',
      'Spacer J.',
      'Spacer K.',
      'Paragraph three baseline.',
      '\\end{document}'
    ].join('\n')
    fs.writeFileSync(path.join(tmpDir, 'main.tex'), `${baseTex}\n`, 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'fig1.png'), Buffer.from('PNG_BASE'))
    gitSync(tmpDir, ['add', '.'])
    gitSync(tmpDir, ['commit', '-m', 'Initial manuscript'], {
      GIT_AUTHOR_DATE: '2026-12-01T10:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-01T10:00:00+00:00'
    })
    const baseSha = gitSync(tmpDir, ['rev-parse', 'HEAD'])

    gitSync(tmpDir, ['checkout', '-b', 'revise/R1'])

    // Commit 1 (covered by changelog draftCommit)
    const rev1Tex = baseTex
      .replace('Paragraph one baseline.', 'Paragraph one revised via R1-C01.')
      .replace('Paragraph two baseline.', 'Paragraph two revised via commit fallback.')
    fs.writeFileSync(path.join(tmpDir, 'main.tex'), `${rev1Tex}\n`, 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'fig1.png'), Buffer.from('PNG_UPDATED'))
    gitSync(tmpDir, ['add', '.'])
    gitSync(tmpDir, ['commit', '-m', 'revise(R1.1): clarify paragraph one and update fig1'], {
      GIT_AUTHOR_DATE: '2026-12-10T10:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-10T10:00:00+00:00'
    })
    const c1Sha = gitSync(tmpDir, ['rev-parse', '--short', 'HEAD'])

    // Commit 2 (strictly AFTER changelog draftCommit — edits paragraph one again!)
    const rev2Tex = rev1Tex.replace(
      'Paragraph one revised via R1-C01.',
      'Paragraph one revised via R1-C01 and post-changelog polish.'
    )
    fs.writeFileSync(path.join(tmpDir, 'main.tex'), `${rev2Tex}\n`, 'utf8')
    gitSync(tmpDir, ['add', 'main.tex'])
    gitSync(tmpDir, ['commit', '-m', 'polish: tighten paragraph one wording after changelog'], {
      GIT_AUTHOR_DATE: '2026-12-12T10:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-12T10:00:00+00:00'
    })

    // Uncommitted local edit on paragraph three
    const wtTex = rev2Tex.replace(
      'Paragraph three baseline.',
      'Paragraph three uncommitted local edit.'
    )
    fs.writeFileSync(path.join(tmpDir, 'main.tex'), `${wtTex}\n`, 'utf8')

    const collected = await collectAllChanges({
      cwd: tmpDir,
      baseCommit: baseSha,
      targetRef: 'HEAD',
      isReadOnly: false,
      mainTex: 'main.tex'
    })

    const changelog = parseChangelogMarkdown(
      `# Revision Change Log — R1.1\n- **Draft Commit**: \`${c1Sha}\`\n\n| ID | Location | Rationale |\n| :--- | :--- | :--- |\n| \`R1-C01\` | \`main.tex:L3\` | First-pass revision of paragraph one. |\n`
    )
    const { hunks: metaHunks } = attachMetadataToHunks(collected.rawHunks, changelog)
    const metaImages = attachMetadataToImageChanges(collected.imageChanges, changelog)
    const prov = await collectProvenanceForDiff({
      cwd: tmpDir,
      baseCommit: baseSha,
      targetRef: 'HEAD',
      isReadOnly: false,
      hunks: metaHunks,
      images: metaImages,
      changelogDraftCommit: changelog.draftCommit
    })
    const { hunks, images } = mergeGitProvenance(metaHunks, metaImages, prov)

    assert.equal(hunks.length, 3)

    // Hunk 1 (L3): covered by changelog AND edited by a strictly newer post-changelog commit
    assert.equal(hunks[0].sourceKind, 'changelog')
    assert.equal(hunks[0].feedbackItems.length, 2)
    assert.equal(hunks[0].feedbackItems[0].origin, 'changelog')
    assert.equal(hunks[0].feedbackItems[1].origin, 'git-commit')
    assert.ok(hunks[0].feedbackItems[1].rationale.includes('tighten paragraph one wording after changelog'))
    assert.equal(Boolean(hunks[0].hasUncommittedChanges), false)

    // Hunk 2 (L10): NOT covered by changelog -> falls back to Git commit 1
    assert.equal(hunks[1].sourceKind, 'git-commit')
    assert.equal(hunks[1].feedbackItems.length, 1)
    assert.equal(hunks[1].feedbackItems[0].origin, 'git-commit')
    assert.ok(hunks[1].feedbackItems[0].rationale.includes('clarify paragraph one'))
    assert.equal(Boolean(hunks[1].hasUncommittedChanges), false)

    // Hunk 3 (L16): pure uncommitted working-tree edit -> flagged uncommitted, no fake commit
    assert.equal(hunks[2].hasUncommittedChanges, true)
    assert.equal(hunks[2].feedbackItems.length, 0)

    // Image fig1.png: uncovered by changelog -> falls back to Git commit 1
    assert.equal(images.length, 1)
    assert.equal(images[0].feedbackItems?.length, 1)
    assert.equal(images[0].feedbackItems?.[0].origin, 'git-commit')
    assert.ok(images[0].feedbackItems?.[0].rationale.includes('update fig1'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('worker binds/clears per-branch changelog folders and auto-detects repo-standard REVISION_CHANGELOG.md', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-cl-bind-'))
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'
  try {
    const repo = path.join(root, 'paper')
    const extLogs = path.join(root, 'external-logs')
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(extLogs, { recursive: true })

    fs.writeFileSync(
      path.join(repo, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nBaseline sentence.\n\\end{document}\n',
      'utf8'
    )
    gitSync(repo, ['init', '-b', 'main'])
    gitSync(repo, ['add', '.'])
    gitSync(repo, ['commit', '-m', 'base commit'])

    gitSync(repo, ['checkout', '-b', 'revise/R1'])
    fs.writeFileSync(
      path.join(repo, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nRevised sentence for clarity.\n\\end{document}\n',
      'utf8'
    )
    gitSync(repo, ['add', 'main.tex'])
    gitSync(repo, ['commit', '-m', 'revise(R1): improve clarity in line 3'])

    fs.writeFileSync(
      path.join(extLogs, 'R1.1_changelog.md'),
      `# Revision Change Log — R1.1\n\n| ID | Location | Rationale |\n| :--- | :--- | :--- |\n| \`R1-C01\` | \`main.tex:L3\` | Reworded line 3 per reviewer request. |\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(extLogs, 'R1.2_changelog.md'),
      `# Revision Change Log — R1.2\n\n## 2. Summary of Deltas\n| Target | Related ID / Source | Summary of Change |\n| :--- | :--- | :--- |\n| \`main.tex:L3\` | \`R1-C01\` | Final polish pass on line 3. |\n`,
      'utf8'
    )

    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
      results: { 'workspace.list': { workspaces: [], truncated: false } },
      settings: { language: 'en', runnerMode: 'auto', maxConcurrency: 3 }
    })
    const worker = await mountWorker(main, { host })
    try {
      // 1. No changelog -> Git commit fallback
      const initial = await worker.request('studio.openReview', { worktreePath: repo })
      assert.equal(initial.document.changelogSource?.mode, 'none')
      assert.equal(initial.document.hunks.length, 1)
      assert.equal(initial.document.hunks[0].sourceKind, 'git-commit')
      assert.equal(initial.document.hunks[0].feedbackItems[0]?.origin, 'git-commit')
      assert.ok(initial.document.hunks[0].feedbackItems[0]?.rationale.includes('improve clarity'))

      // 2. Bind external folder with 2 chronological changelogs
      const bound = await worker.request('studio.bindChangelog', {
        worktreePath: repo,
        targetBranch: 'revise/R1',
        path: extLogs
      })
      assert.equal(bound.ok, true)
      assert.equal(bound.document?.changelogSource?.mode, 'bound')
      assert.equal(bound.document?.changelogSource?.loadedFiles.length, 2)
      assert.equal(bound.document?.hunks[0].sourceKind, 'changelog')
      assert.equal(bound.document?.hunks[0].feedbackItems.length, 2)
      assert.equal(bound.document?.hunks[0].feedbackItems[0].id, 'R1-C01')
      assert.equal(bound.document?.hunks[0].feedbackItems[1].origin, 'changelog-delta')

      // 3. Add a repo-standard REVISION_CHANGELOG.md and clear external binding -> auto-detects repo-standard
      fs.writeFileSync(
        path.join(repo, 'REVISION_CHANGELOG.md'),
        `| ID | Location | Rationale |\n| :--- | :--- | :--- |\n| \`STD-1\` | \`main.tex:L3\` | Repo-standard changelog explanation. |\n`,
        'utf8'
      )
      const cleared = await worker.request('studio.clearChangelogBinding', {
        worktreePath: repo,
        targetBranch: 'revise/R1'
      })
      assert.equal(cleared.ok, true)
      assert.equal(cleared.document?.changelogSource?.mode, 'repo-standard')
      assert.equal(cleared.document?.hunks[0].feedbackItems[0].id, 'STD-1')
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('captures acceptedText on keep and isolates post-accept edits via incrementalWordDiff + multi-commit git log -L', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-inc-diff-'))
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'
  try {
    const repo = path.join(root, 'paper')
    fs.mkdirSync(repo, { recursive: true })
    fs.writeFileSync(
      path.join(repo, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nOriginal baseline sentence about a faint sub-arc.\n\\end{document}\n',
      'utf8'
    )
    gitSync(repo, ['init', '-b', 'main'])
    gitSync(repo, ['add', '.'])
    gitSync(repo, ['commit', '-m', 'base'], {
      GIT_AUTHOR_DATE: '2026-12-01T10:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-01T10:00:00+00:00'
    })

    gitSync(repo, ['checkout', '-b', 'revise/R1'])
    // Pass 1: big rewrite on line 3
    fs.writeFileSync(
      path.join(repo, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nCompletely rewritten paragraph describing the local sub-arc emission clearly.\n\\end{document}\n',
      'utf8'
    )
    gitSync(repo, ['add', 'main.tex'])
    gitSync(repo, ['commit', '-m', 'revise(R1.1): rewrite line 3 for clarity'], {
      GIT_AUTHOR_DATE: '2026-12-10T10:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-10T10:00:00+00:00'
    })

    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
      results: { 'workspace.list': { workspaces: [], truncated: false } },
      settings: { language: 'en', runnerMode: 'auto', maxConcurrency: 3 }
    })
    const worker = await mountWorker(main, { host })
    try {
      // Open and accept Pass 1
      const first = await worker.request('studio.openReview', { worktreePath: repo })
      assert.equal(first.document.hunks.length, 1)
      const acc = await worker.request('studio.setHunkStatus', {
        worktreePath: repo,
        hunkId: 'H01',
        status: 'accepted'
      })
      assert.equal(acc.ok, true)
      assert.equal(
        acc.document?.hunks[0].acceptedText,
        'Completely rewritten paragraph describing the local sub-arc emission clearly.'
      )

      // Pass 2: external commit only changes `sub-arc` -> `secondary arc` on the same line 3
      fs.writeFileSync(
        path.join(repo, 'main.tex'),
        '\\documentclass{article}\n\\begin{document}\nCompletely rewritten paragraph describing the local secondary arc emission clearly.\n\\end{document}\n',
        'utf8'
      )
      gitSync(repo, ['add', 'main.tex'])
      gitSync(repo, ['commit', '-m', 'revise(R1.4): unify sub-arc to secondary arc'], {
        GIT_AUTHOR_DATE: '2026-12-12T10:00:00+00:00',
        GIT_COMMITTER_DATE: '2026-12-12T10:00:00+00:00'
      })

      const refreshed = await worker.request('studio.refreshSession', {
        worktreePath: repo,
        preserveDecisions: true
      })
      const h = refreshed.document.hunks[0]
      assert.equal(h.status, 'pending')
      assert.equal(h.reopenedAfterEdit, true)
      assert.equal(
        h.acceptedText,
        'Completely rewritten paragraph describing the local sub-arc emission clearly.'
      )
      assert.ok(h.incrementalWordDiff && h.incrementalWordDiff.length > 0)
      const incChanged = h.incrementalWordDiff
        .filter((s) => s.kind !== 'equal')
        .map((s) => `${s.kind}:${s.text.trim()}`)
      assert.ok(incChanged.some((x) => x.includes('del:sub-arc')))
      assert.ok(incChanged.some((x) => x.includes('add:secondary')))
      // Earlier accepted words must stay equal in incremental diff!
      assert.ok(!incChanged.some((x) => x.includes('Completely') || x.includes('Original')))

      // Multi-commit chronological timeline from git log -L: both R1.1 and R1.4 appear oldest -> newest!
      assert.equal(h.feedbackItems.length, 2)
      assert.ok(h.feedbackItems[0].rationale.includes('revise(R1.1)'))
      assert.ok(h.feedbackItems[1].rationale.includes('revise(R1.4)'))
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})
