import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  createWorktreeSnapshot,
  restoreWorktreeSnapshot,
  summarizeSnapshotDelta
} from './git-snapshots'
import { buildGlobalOrBatchPrompt } from './refinement-runner'
import type { ReviewDocument, ReviewHunk, ReviewImageChange } from '../types'

test('hidden snapshot captures uncommitted + untracked + binary files without polluting git log, summarizes delta, and restores cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-snap-test-'))
  const repo = path.join(root, 'snap_paper')
  const wt = path.join(root, 'snap_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })

  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBase.\n\\end{document}\n', 'utf8')
  const imgBefore = Buffer.from('FAKEPNG_V1_0001')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'plot.png'), imgBefore)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  // User already has an uncommitted edit and an untracked draft file BEFORE dispatching Bot
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nPre-bot edit.\n\\end{document}\n', 'utf8')
  fs.writeFileSync(path.join(wt, 'source', 'user_notes.tex'), '% keep this pre-bot untracked file\n', 'utf8')
  fs.writeFileSync(path.join(wt, 'R1.1.revise-review.json'), '{"schemaVersion":1,"keep":true}', 'utf8')

  const logBefore = execFileSync('git', ['-C', wt, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
  const snap = await createWorktreeSnapshot(wt, 'global: rewrite intro and redraw fig')
  const logAfterSnap = execFileSync('git', ['-C', wt, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal(logAfterSnap, logBefore, 'hidden snapshot must NOT pollute branch git log')

  // Simulate Bot modifying tracked file, overwriting image, creating a new untracked file, AND making a commit
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBot bad edit.\n\\end{document}\n', 'utf8')
  fs.writeFileSync(path.join(wt, 'source', 'figs', 'plot.png'), Buffer.from('FAKEPNG_BOT_BROKEN'))
  fs.writeFileSync(path.join(wt, 'source', 'bot_extra.tex'), '% extra file created by bot\n', 'utf8')
  execFileSync('git', ['-C', wt, 'add', 'source/main.tex'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'bot checkpoint'])

  const delta = await summarizeSnapshotDelta(wt, snap.ref, 'source/main.tex')
  assert.ok(delta.modified.includes('source/main.tex'))
  assert.ok(delta.modified.includes('source/figs/plot.png'))
  assert.ok(delta.added.includes('source/bot_extra.tex'))
  assert.ok(delta.summary.includes('修改'))

  // Restore snapshot -> reverts Bot's commit, removes bot_extra.tex, restores pre-bot edits & image, keeps review JSON
  const restored = await restoreWorktreeSnapshot(wt, snap.ref)
  assert.equal(restored.ok, true)
  assert.equal(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('Pre-bot edit.'), true)
  assert.equal(fs.existsSync(path.join(wt, 'source', 'user_notes.tex')), true)
  assert.equal(fs.existsSync(path.join(wt, 'source', 'bot_extra.tex')), false)
  assert.deepEqual(fs.readFileSync(path.join(wt, 'source', 'figs', 'plot.png')), imgBefore)
  assert.equal(fs.readFileSync(path.join(wt, 'R1.1.revise-review.json'), 'utf8'), '{"schemaVersion":1,"keep":true}')
  const logAfterRestore = execFileSync('git', ['-C', wt, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal(logAfterRestore, logBefore)

  fs.rmSync(root, { recursive: true, force: true })
})

test('buildGlobalOrBatchPrompt binds target worktree, branch, selected hunks, images, and @mentioned bots', () => {
  const doc: ReviewDocument = {
    schemaVersion: 1,
    worktreePath: '/tmp/paper-wt-R2',
    revisionsDir: '/tmp/paper-revisions',
    paperSlug: 'paper',
    round: 'R2',
    iterationTag: 'R2.1',
    branch: 'revise/R2',
    baseCommit: 'abcdef123456',
    headCommit: '1234567',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  }
  const hunk: ReviewHunk = {
    hunkId: 'H02',
    file: 'source/main.tex',
    oldStart: 10,
    oldLines: 1,
    newStart: 10,
    newLines: 1,
    oldText: 'Old A',
    newText: 'New A',
    contextBefore: '',
    contextAfter: '',
    wordDiff: [],
    status: 'pending',
    feedbackItems: [],
    needsDecision: false,
    draftComment: '更紧扣图 1'
  }
  const img: ReviewImageChange = {
    imageId: 'IMG01',
    file: 'source/figs/fig1.pdf',
    changeKind: 'modified',
    format: 'pdf',
    texRefs: [{ file: 'source/main.tex', line: 22, snippet: '\\includegraphics{figs/fig1}' }],
    status: 'pending',
    draftComment: '图例字号调大'
  }
  const prompt = buildGlobalOrBatchPrompt({
    doc,
    instruction: '请 @Figure Bot 确认横轴刻度后同步更新图 1 与 H02',
    selectedHunks: [hunk],
    selectedImages: [img],
    proposalPath: '/tmp/proposal_batch.json',
    kind: 'batch',
    mentionedBots: [{ id: 'bot-figure', name: 'Figure Bot', specialty: '实验代码与绘图' }]
  })
  assert.ok(prompt.includes('/tmp/paper-wt-R2'))
  assert.ok(prompt.includes('revise/R2'))
  assert.ok(prompt.includes('H02'))
  assert.ok(prompt.includes('IMG01'))
  assert.ok(prompt.includes('@Figure Bot'))
  assert.ok(prompt.includes('/tmp/proposal_batch.json'))
})
