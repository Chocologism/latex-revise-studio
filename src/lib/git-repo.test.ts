import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { attachMetadataToHunks, parseChangelogMarkdown } from './diff-engine'
import {
  classifyFile,
  collectAllChanges,
  findTexImageReferences,
  inspectRepoBranches,
  resolveBaseCommit
} from './git-repo'
import { getSessionFilePath } from './storage-paths'
import * as main from '../worker'

function initTestPaperRepo(): { root: string; repo: string; wtFeature: string; baseSha: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-git-repo-test-'))
  const repo = path.join(root, 'my_paper')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })

  fs.writeFileSync(
    path.join(repo, 'source', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'Original introduction sentence.',
      '\\includegraphics[width=0.8\\linewidth]{figs/curve}',
      '\\end{document}',
      ''
    ].join('\n'),
    'utf8'
  )
  // Minimal valid 1x1 PNG bytes for figure baseline
  const png1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'curve.png'), png1)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'initial manuscript'])
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  // Create a normal local branch WITHOUT a worktree
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'exp/ablation'])
  fs.writeFileSync(
    path.join(repo, 'source', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'Ablation branch intro text.',
      '\\includegraphics[width=0.8\\linewidth]{figs/curve}',
      '\\end{document}',
      ''
    ].join('\n'),
    'utf8'
  )
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'ablation tweak'])
  execFileSync('git', ['-C', repo, 'checkout', '-q', 'main'])

  // Create a custom-named worktree (NOT *-wt-R* and NOT revise/R*)
  const wtFeature = path.join(root, 'my_paper-wt-polish')
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wtFeature, '-b', 'polish/intro', baseSha])

  // Advance main with an unrelated advisor commit AFTER branching!
  fs.writeFileSync(path.join(repo, 'source', 'advisor_note.tex'), '% advisor direct edit\n', 'utf8')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'advisor update on main'])

  return { root, repo, wtFeature, baseSha }
}

test('classifies text, image, other, and excludes TeX build noise + main compiled PDF', () => {
  assert.equal(classifyFile('source/main.tex', 'source/main.tex'), 'text')
  assert.equal(classifyFile('source/macros.sty', 'source/main.tex'), 'text')
  assert.equal(classifyFile('source/figs/roc.pdf', 'source/main.tex'), 'image')
  assert.equal(classifyFile('source/figs/plot.png', 'source/main.tex'), 'image')
  assert.equal(classifyFile('source/main.pdf', 'source/main.tex'), 'ignored')
  assert.equal(classifyFile('source/main.aux', 'source/main.tex'), 'ignored')
  assert.equal(classifyFile('source/main.synctex.gz', 'source/main.tex'), 'ignored')
  assert.equal(classifyFile('review_history/comments.json', 'source/main.tex'), 'ignored')
  assert.equal(classifyFile('data/metrics.csv', 'source/main.tex'), 'other')
})

test('collectAllChanges captures untracked .tex, modified images with TeX refs, other files, and honors merge-base vs default-branch', async () => {
  const { root, wtFeature, baseSha } = initTestPaperRepo()
  try {
    // Modify tracked .tex, add UNTRACKED new .tex, replace image, add untracked CSV, and drop build noise
    fs.writeFileSync(
      path.join(wtFeature, 'source', 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        'Polished introduction from main chat.',
        '\\includegraphics[width=0.8\\linewidth]{figs/curve}',
        '\\end{document}',
        ''
      ].join('\n'),
      'utf8'
    )
    fs.writeFileSync(path.join(wtFeature, 'source', 'appendix_new.tex'), '\\section{New Appendix}\nDetails.\n', 'utf8')
    const png2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
    fs.writeFileSync(path.join(wtFeature, 'source', 'figs', 'curve.png'), png2)
    fs.writeFileSync(path.join(wtFeature, 'results.csv'), 'k,v\n1,2\n', 'utf8')
    fs.writeFileSync(path.join(wtFeature, 'source', 'main.aux'), 'build noise\n', 'utf8')

    // 1. merge-base resolves to baseSha (NOT the newer advisor commit on main)
    const mb = await resolveBaseCommit({
      cwd: wtFeature,
      defaultBranch: 'main',
      targetRef: 'HEAD',
      baseMode: 'merge-base'
    })
    assert.equal(mb.baseCommit, baseSha)

    const collected = await collectAllChanges({
      cwd: wtFeature,
      baseCommit: mb.baseCommit,
      targetRef: 'HEAD',
      isReadOnly: false,
      mainTex: 'source/main.tex'
    })
    // Should include tracked main.tex edit AND untracked appendix_new.tex, but NOT main.aux or advisor_note.tex
    const textFiles = collected.rawHunks.map((h) => h.file).sort()
    assert.deepEqual(textFiles, ['source/appendix_new.tex', 'source/main.tex'])
    const untrackedHunk = collected.rawHunks.find((h) => h.file === 'source/appendix_new.tex')
    assert.equal(untrackedHunk?.isUntracked, true)

    // Image change with \includegraphics reference
    assert.equal(collected.imageChanges.length, 1)
    assert.equal(collected.imageChanges[0].file, 'source/figs/curve.png')
    assert.equal(collected.imageChanges[0].texRefs.length, 1)
    assert.equal(collected.imageChanges[0].texRefs[0].line, 4)

    // Other non-ignored file
    assert.equal(collected.otherFiles.length, 1)
    assert.equal(collected.otherFiles[0].file, 'results.csv')

    // 2. Switching to latest `default-branch` surfaces advisor_note.tex as a difference against latest main
    const latestMain = await resolveBaseCommit({
      cwd: wtFeature,
      defaultBranch: 'main',
      targetRef: 'HEAD',
      baseMode: 'default-branch'
    })
    assert.notEqual(latestMain.baseCommit, baseSha)
    const againstLatest = await collectAllChanges({
      cwd: wtFeature,
      baseCommit: latestMain.baseCommit,
      targetRef: 'HEAD',
      isReadOnly: false,
      mainTex: 'source/main.tex'
    })
    assert.ok(againstLatest.rawHunks.some((h) => h.file === 'source/advisor_note.tex' && h.isDeletedFile))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reopens previously accepted hunk to pending with reopenedAfterEdit when edited externally', () => {
  const parsed = parseChangelogMarkdown('')
  const first = attachMetadataToHunks(
    [
      {
        file: 'source/main.tex',
        oldStart: 3,
        oldLines: 1,
        newStart: 3,
        newLines: 1,
        oldText: 'Old sentence.',
        newText: 'First bot version.',
        contextBefore: '\\begin{document}',
        contextAfter: '\\end{document}'
      }
    ],
    parsed
  )
  first.hunks[0].status = 'accepted'
  const prevMap = new Map(first.hunks.map((h) => [h.hunkId, h]))

  const second = attachMetadataToHunks(
    [
      {
        file: 'source/main.tex',
        oldStart: 3,
        oldLines: 1,
        newStart: 3,
        newLines: 1,
        oldText: 'Old sentence.',
        newText: 'Edited again from main chat.',
        contextBefore: '\\begin{document}',
        contextAfter: '\\end{document}'
      }
    ],
    parsed,
    prevMap
  )
  assert.equal(second.hunks[0].status, 'pending')
  assert.equal(second.hunks[0].reopenedAfterEdit, true)
  assert.equal(second.hunks[0].sourceKind, 'free-edit')
})

test('worker aggregates all repo branches, supports read-only branch comparison, and creates worktree on demand', async () => {
  const { root, repo } = initTestPaperRepo()
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: {
      botNameOrId: 'Revision Bot',
      runnerMode: 'orca-bot',
      maxConcurrency: 3
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.bindFolder', { path: root, kind: 'scan-root' })
    const info = await inspectRepoBranches(repo)
    assert.equal(info.defaultBranch, 'main')
    assert.ok(info.branches.some((b) => b.name === 'exp/ablation' && b.worktreePath === null))
    assert.ok(info.branches.some((b) => b.name === 'polish/intro' && Boolean(b.worktreePath)))

    const disc = await worker.request('studio.discover')
    const myRepo = disc.repos?.find((r) => r.paperSlug === 'my_paper')
    assert.ok(myRepo)
    assert.ok(myRepo!.branches.some((b) => b.name === 'exp/ablation'))

    // Open read-only comparison on normal local branch `exp/ablation`
    const roRes = await worker.request('studio.switchComparison', {
      worktreePath: repo,
      targetBranch: 'exp/ablation',
      targetWorktreePath: null,
      baseMode: 'merge-base'
    })
    assert.equal(roRes.ok, true)
    assert.equal(roRes.document?.isReadOnly, true)
    assert.equal(roRes.document?.branch, 'exp/ablation')
    assert.equal(roRes.document?.hunks.length, 1)
    assert.ok(roRes.document?.hunks[0].newText.includes('Ablation branch intro text.'))

    // Attempting to edit read-only branch is safely blocked
    const blocked = await worker.request('studio.setHunkStatus', {
      worktreePath: repo,
      hunkId: 'H01',
      status: 'accepted'
    })
    assert.equal(blocked.ok, false)

    // One-click create worktree for `exp/ablation` makes it writable
    const created = await worker.request('studio.createWorktree', {
      repoRoot: repo,
      branchName: 'exp/ablation'
    })
    assert.equal(created.ok, true)
    assert.ok(created.worktreePath && fs.existsSync(created.worktreePath))
    assert.equal(created.document?.isReadOnly, false)
  } finally {
    await worker.deactivate()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('watchSession immediately syncs stale pre-upgrade review JSON containing older HEAD and missing imageChanges', async () => {
  const { root, wtFeature, baseSha } = initTestPaperRepo()
  // Replace curve.png with a same-name updated PNG and commit a new change on polish/intro
  const png2 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
  fs.writeFileSync(path.join(wtFeature, 'source', 'figs', 'curve.png'), png2)
  fs.writeFileSync(
    path.join(wtFeature, 'source', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'Committed R1.4 revision sentence.',
      '\\includegraphics[width=0.8\\linewidth]{figs/curve}',
      '\\end{document}',
      ''
    ].join('\n'),
    'utf8'
  )
  execFileSync('git', ['-C', wtFeature, 'add', '-A'])
  execFileSync('git', ['-C', wtFeature, 'commit', '-q', '-m', 'R1.4 edit + same-name image replace'])

  const prevCacheEnv = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const testCacheDir = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCacheDir

  // Seed an old pre-upgrade cached review JSON (missing worktreeFingerprint and imageChanges, old headCommit)
  const repoRootPath = path.join(root, 'my_paper')
  const staleSessionPath = getSessionFilePath(repoRootPath, 'polish/intro')
  fs.mkdirSync(path.dirname(staleSessionPath), { recursive: true })
  fs.writeFileSync(
    staleSessionPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        worktreePath: wtFeature,
        repoRoot: repoRootPath,
        revisionsDir: '',
        paperSlug: 'my_paper',
        round: 'polish-intro',
        iterationTag: 'polish-intro',
        branch: 'polish/intro',
        baseCommit: baseSha,
        headCommit: baseSha.slice(0, 7),
        mainTex: 'source/main.tex',
        cleanPdfPath: null,
        diffPdfPath: null,
        changelogPath: null,
        generatedAt: 1,
        hunks: [],
        unmatchedDecisions: [],
        verifyWithAdvisor: []
      },
      null,
      2
    ),
    'utf8'
  )

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: { 'workspace.list': { workspaces: [], truncated: false } },
    settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.watchSession', { worktreePath: wtFeature, active: true })
    // Poll briefly until the immediate startup sync check writes the updated fingerprint
    let updated: {
      worktreeFingerprint?: string
      hunks: { newText: string }[]
      imageChanges?: { file: string; changeKind: string }[]
    } = { hunks: [] }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      updated = JSON.parse(fs.readFileSync(staleSessionPath, 'utf8'))
      if (updated.worktreeFingerprint) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(updated.worktreeFingerprint, 'stale review JSON should be immediately synced with fingerprint')
    assert.ok(updated.hunks.some((h) => h.newText.includes('Committed R1.4 revision sentence.')))
    assert.equal(updated.imageChanges?.length, 1)
    assert.equal(updated.imageChanges![0].file, 'source/figs/curve.png')
    assert.equal(updated.imageChanges![0].changeKind, 'modified')
    await worker.request('studio.watchSession', { worktreePath: wtFeature, active: false })
  } finally {
    await worker.deactivate()
    if (prevCacheEnv === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCacheEnv
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('switching comparison baselines preserves all accepted hunk and image decisions without wiping or mis-mapping H01', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-baseline-ledger-'))
  const cacheDir = path.join(root, 'cache')
  const prevCacheEnv = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = cacheDir

  const repo = path.join(root, 'ledger_paper')
  const wtR1 = path.join(root, 'ledger_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })
  const imgA1 = Buffer.from('PNG-A-BASE-1111')
  const imgA2 = Buffer.from('PNG-A-REV1-2222')
  const imgB1 = Buffer.from('PNG-B-BASE-1111')
  const imgB2 = Buffer.from('PNG-B-REV1-2222')
  const imgB3 = Buffer.from('PNG-B-REV2-3333')

  const baseTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Section 1 original paragraph.',
    '',
    'Filler line 1.',
    'Filler line 2.',
    'Filler line 3.',
    'Filler line 4.',
    'Filler line 5.',
    '',
    'Section 2 original paragraph.',
    '\\end{document}',
    ''
  ].join('\n')
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'figA.png'), imgA1)
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'figB.png'), imgB1)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wtR1, '-b', 'revise/R1', 'HEAD'])

  // R1 modifies Section 1, Section 2, figA.png, and figB.png
  const r1Tex = baseTex
    .replace('Section 1 original paragraph.', 'Section 1 revised paragraph.')
    .replace('Section 2 original paragraph.', 'Section 2 revised paragraph.')
  fs.writeFileSync(path.join(wtR1, 'source', 'main.tex'), r1Tex, 'utf8')
  fs.writeFileSync(path.join(wtR1, 'source', 'figs', 'figA.png'), imgA2)
  fs.writeFileSync(path.join(wtR1, 'source', 'figs', 'figB.png'), imgB2)
  execFileSync('git', ['-C', wtR1, 'add', '-A'])
  execFileSync('git', ['-C', wtR1, 'commit', '-q', '-m', 'revise(R1.4)'])
  const r14Sha = execFileSync('git', ['-C', wtR1, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  // Advance main to include R1.4 (simulating online sync into main)
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), r1Tex, 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'figA.png'), imgA2)
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'figB.png'), imgB2)
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'sync R1.4 to main'])

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: { 'workspace.list': { workspaces: [], truncated: false }, 'workspace.open': { opened: true }, 'editor.open': { opened: true } },
    settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
  })

  const worker = await mountWorker(main, { host })
  try {
    // 1. Open on merge-base -> accept ALL 2 hunks + 2 images
    const opened = await worker.request('studio.openReview', { worktreePath: wtR1 })
    assert.equal(opened.document.hunks.length, 2)
    assert.equal(opened.document.imageChanges?.length, 2)

    for (const h of opened.document.hunks) {
      await worker.request('studio.setHunkStatus', { worktreePath: wtR1, hunkId: h.hunkId, status: 'accepted' })
    }
    for (const im of opened.document.imageChanges ?? []) {
      await worker.request('studio.setImageStatus', { worktreePath: wtR1, imageId: im.imageId, status: 'accepted' })
    }

    // 2. Subsequent tweak on Section 2 & figB.png only (leaving Section 1 & figA.png untouched!)
    const r15Tex = r1Tex.replace('Section 2 revised paragraph.', 'Section 2 further tweaked paragraph.')
    fs.writeFileSync(path.join(wtR1, 'source', 'main.tex'), r15Tex, 'utf8')
    fs.writeFileSync(path.join(wtR1, 'source', 'figs', 'figB.png'), imgB3)
    execFileSync('git', ['-C', wtR1, 'add', '-A'])
    execFileSync('git', ['-C', wtR1, 'commit', '-q', '-m', 'revise(R1.5)'])

    const afterEdit = await worker.request('studio.refreshSession', { worktreePath: wtR1, preserveDecisions: true })
    assert.equal(afterEdit.document.hunks.find((h) => h.newText.includes('Section 1'))?.status, 'accepted')
    assert.equal(afterEdit.document.hunks.find((h) => h.newText.includes('Section 2'))?.status, 'pending')
    assert.equal(afterEdit.document.imageChanges?.find((im) => im.file.endsWith('figA.png'))?.status, 'accepted')
    assert.equal(afterEdit.document.imageChanges?.find((im) => im.file.endsWith('figB.png'))?.status, 'pending')

    // 3. Switch baseline to latest `main` (ONLY Section 2 & figB.png are in diff; Section 1 & figA.png absent!)
    const onMain = await worker.request('studio.switchComparison', {
      worktreePath: wtR1,
      baseMode: 'default-branch'
    })
    assert.equal(onMain.ok, true)
    assert.equal(onMain.document?.hunks.length, 1)
    assert.ok(onMain.document?.hunks[0].newText.includes('Section 2'))
    assert.equal(onMain.document?.hunks[0].status, 'pending')
    assert.equal(onMain.document?.imageChanges?.length, 1)

    // 4. Switch to custom commit R1.4, then switch BACK to merge-base!
    await worker.request('studio.switchComparison', {
      worktreePath: wtR1,
      baseMode: 'custom',
      customBaseRef: r14Sha
    })
    const backToMergeBase = await worker.request('studio.switchComparison', {
      worktreePath: wtR1,
      baseMode: 'merge-base'
    })
    assert.equal(backToMergeBase.ok, true)
    assert.equal(backToMergeBase.document?.hunks.length, 2)
    assert.equal(backToMergeBase.document?.imageChanges?.length, 2)

    // CRITICAL: Section 1 & figA.png MUST STILL BE ACCEPTED (never wiped!) and Section 2 stays pending!
    const h1 = backToMergeBase.document!.hunks.find((h) => h.newText.includes('Section 1'))!
    const h2 = backToMergeBase.document!.hunks.find((h) => h.newText.includes('Section 2'))!
    const imA = backToMergeBase.document!.imageChanges!.find((im) => im.file.endsWith('figA.png'))!
    const imB = backToMergeBase.document!.imageChanges!.find((im) => im.file.endsWith('figB.png'))!
    assert.equal(h1.status, 'accepted')
    assert.equal(h1.acceptedText, 'Section 1 revised paragraph.')
    assert.equal(h2.status, 'pending')
    assert.equal(h2.reopenedAfterEdit, true)
    assert.equal(imA.status, 'accepted')
    assert.equal(imB.status, 'pending')
  } finally {
    await worker.deactivate()
    if (prevCacheEnv === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCacheEnv
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('findTexImageReferences scopes strictly to mainTex and its \\input/\\include tree, excluding orphan backup .tex drafts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-img-refs-test-'))
  try {
    fs.mkdirSync(path.join(root, 'source', 'sections'), { recursive: true })
    fs.mkdirSync(path.join(root, 'source', 'figs'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'source', 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\includegraphics[width=\\linewidth]{figs/fig1.pdf}',
        '\\input{sections/results}',
        '% \\input{old_backup}',
        '\\end{document}',
        ''
      ].join('\n'),
      'utf8'
    )
    fs.writeFileSync(
      path.join(root, 'source', 'sections', 'results.tex'),
      '\\includegraphics{figs/fig2.pdf}\n',
      'utf8'
    )
    // Orphan backup draft that ALSO references both figures must be excluded!
    fs.writeFileSync(
      path.join(root, 'source', 'old_backup.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\includegraphics{figs/fig1.pdf}',
        '\\includegraphics{figs/fig2.pdf}',
        '\\end{document}',
        ''
      ].join('\n'),
      'utf8'
    )

    const refs = await findTexImageReferences(
      root,
      ['source/figs/fig1.pdf', 'source/figs/fig2.pdf'],
      'HEAD',
      false,
      'source/main.tex'
    )

    assert.deepEqual(
      (refs.get('source/figs/fig1.pdf') ?? []).map((r) => `${r.file}:L${r.line}`),
      ['source/main.tex:L3']
    )
    assert.deepEqual(
      (refs.get('source/figs/fig2.pdf') ?? []).map((r) => `${r.file}:L${r.line}`),
      ['source/sections/results.tex:L1']
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('inserting new hunks above or on blank-line context never steals acceptedText from shifted or unrelated paragraphs', () => {
  const parsed = parseChangelogMarkdown('')
  // Previous view on same baseCommit had 2 accepted hunks at oldStart 407 and 448,
  // plus a ledger-only accepted abstract hunk at line 112 whose contextBefore is a blank line "\n".
  const first = attachMetadataToHunks(
    [
      {
        file: 'source/main.tex',
        oldStart: 407,
        oldLines: 1,
        newStart: 407,
        newLines: 1,
        oldText: 'Old likelihood sentence.',
        newText: 'Accepted likelihood sentence.',
        contextBefore: '\\section{Methods}\nSome preceding method text.',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 448,
        oldLines: 1,
        newStart: 448,
        newLines: 1,
        oldText: 'Old figure caption.',
        newText: 'Accepted figure caption.',
        contextBefore: '\\begin{figure}\n\\centering',
        contextAfter: ''
      }
    ],
    parsed
  )
  first.hunks[0].status = 'accepted'
  first.hunks[0].acceptedText = first.hunks[0].newText
  first.hunks[1].status = 'accepted'
  first.hunks[1].acceptedText = first.hunks[1].newText

  const prevMap = new Map<string, (typeof first.hunks)[number]>()
  // Hydrate ledger-only abstract hunk (hunkId: '', contextBefore: '\n')
  prevMap.set('source/main.tex::\\abstract{Accepted abstract text.}', {
    ...first.hunks[0],
    hunkId: '',
    oldStart: 0,
    oldLines: 0,
    newStart: 112,
    newLines: 1,
    oldText: '',
    newText: '\\abstract{Accepted abstract text.}',
    contextBefore: '\n',
    status: 'accepted',
    acceptedText: '\\abstract{Accepted abstract text.}'
  })
  for (const h of first.hunks) {
    prevMap.set(`${h.file}::${h.newText}`, h)
    prevMap.set(h.hunkId, h)
  }

  // Now insert 2 new author/affil hunks above (shifting H01/H02 -> H03/H04), edit oldStart 407 slightly,
  // and add a new correspondence hunk at oldStart 648 ALSO preceded by blank-line context "\n".
  const next = attachMetadataToHunks(
    [
      {
        file: 'source/main.tex',
        oldStart: 95,
        oldLines: 1,
        newStart: 95,
        newLines: 5,
        oldText: '\\author{A}',
        newText: '\\author{A, B, C}',
        contextBefore: '\\title{Paper}',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 105,
        oldLines: 0,
        newStart: 109,
        newLines: 4,
        oldText: '',
        newText: '\\affil{Institute}',
        contextBefore: '\\author{A, B, C}',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 407,
        oldLines: 1,
        newStart: 415,
        newLines: 1,
        oldText: 'Old likelihood sentence.',
        newText: 'Accepted likelihood sentence, refined.',
        contextBefore: '\\section{Methods}\nSome preceding method text.',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 448,
        oldLines: 1,
        newStart: 456,
        newLines: 1,
        oldText: 'Old figure caption.',
        newText: 'Accepted figure caption.',
        contextBefore: '\\begin{figure}\n\\centering',
        contextAfter: ''
      },
      {
        file: 'source/main.tex',
        oldStart: 648,
        oldLines: 1,
        newStart: 656,
        newLines: 1,
        oldText: '\\paragraph{Correspondence:} Old',
        newText: '\\paragraph{Correspondence:} New',
        contextBefore: '\n',
        contextAfter: ''
      }
    ],
    parsed,
    prevMap,
    { sameBaseCommit: true }
  )

  const [hAuthor, hAffil, hMethods, hCaption, hCorresp] = next.hunks
  // Brand-new hunks must NEVER inherit acceptedText or reopenedAfterEdit from unrelated paragraphs!
  assert.equal(hAuthor.status, 'pending')
  assert.equal(hAuthor.reopenedAfterEdit, undefined)
  assert.equal(hAuthor.acceptedText, undefined)

  assert.equal(hAffil.status, 'pending')
  assert.equal(hAffil.reopenedAfterEdit, undefined)
  assert.equal(hAffil.acceptedText, undefined)

  assert.equal(hCorresp.status, 'pending')
  assert.equal(hCorresp.reopenedAfterEdit, undefined)
  assert.equal(hCorresp.acceptedText, undefined)

  // Genuinely edited Methods hunk (shifted from H01 -> H03) MUST reopen cleanly with its OWN acceptedText!
  assert.equal(hMethods.status, 'pending')
  assert.equal(hMethods.reopenedAfterEdit, true)
  assert.equal(hMethods.acceptedText, 'Accepted likelihood sentence.')

  // Untouched Caption hunk (shifted from H02 -> H04) MUST remain accepted!
  assert.equal(hCaption.status, 'accepted')
  assert.equal(hCaption.reopenedAfterEdit, undefined)
})

test('collectAllChanges never misreports an untracked worktree file present in baseCommit as deleted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-shadow-untracked-'))
  const repo = path.join(root, 'paper')
  const wt = path.join(root, 'paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBase.\n\\end{document}\n', 'utf8')

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  // Simulate remote mirror commit that already contains Fig_new.pdf, Fig_edited.pdf, and notes.tex
  const identicalPdf = Buffer.from('%PDF-1.4\n% identical figure\n', 'utf8')
  const oldPdf = Buffer.from('%PDF-1.4\n% older remote figure\n', 'utf8')
  const newPdf = Buffer.from('%PDF-1.4\n% newer local figure\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'Fig_new.pdf'), identicalPdf)
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'Fig_edited.pdf'), oldPdf)
  fs.writeFileSync(path.join(repo, 'source', 'notes.tex'), 'Old remote note line.\n', 'utf8')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'remote mirror with new files'])
  const mirrorSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  // Local worktree has all three files on disk as UNTRACKED (`??`, not git-added yet!)
  fs.mkdirSync(path.join(wt, 'source', 'figs'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'source', 'figs', 'Fig_new.pdf'), identicalPdf)
  fs.writeFileSync(path.join(wt, 'source', 'figs', 'Fig_edited.pdf'), newPdf)
  fs.writeFileSync(path.join(wt, 'source', 'notes.tex'), 'Updated local note line.\n', 'utf8')

  try {
    const collected = await collectAllChanges({
      cwd: wt,
      baseCommit: mirrorSha,
      targetRef: 'HEAD',
      isReadOnly: false,
      mainTex: 'source/main.tex'
    })

    // 1. Identical untracked PDF MUST NOT appear as deleted or added!
    assert.equal(
      collected.imageChanges.some((im) => im.file === 'source/figs/Fig_new.pdf'),
      false
    )
    // 2. Modified untracked PDF MUST appear as 'modified', NEVER 'deleted'!
    const editedImg = collected.imageChanges.find((im) => im.file === 'source/figs/Fig_edited.pdf')
    assert.ok(editedImg, 'edited untracked image should be detected')
    assert.equal(editedImg!.changeKind, 'modified')

    // 3. Modified untracked .tex MUST appear as an update hunk (NOT isDeletedFile)!
    const noteHunk = collected.rawHunks.find((h) => h.file === 'source/notes.tex')
    assert.ok(noteHunk, 'edited untracked tex should produce a diff hunk')
    assert.equal(Boolean(noteHunk!.isDeletedFile), false)
    assert.ok(noteHunk!.oldText.includes('Old remote note line.'))
    assert.ok(noteHunk!.newText.includes('Updated local note line.'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
