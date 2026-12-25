import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { hashText } from './lib/diff-engine'
import { sanitizeCheckpointBranchSlug, suggestNextRoundBranchName } from './lib/git-repo'
import {
  buildGlobalOrBatchPrompt,
  buildRefinementPrompt,
  extractChatIdFromSendResult,
  extractMentionedBots,
  resolveCollaboratorBotTargets,
  selectExistingHunkChat,
  selectExistingImageChat,
  selectOrcaBotFromList
} from './lib/refinement-runner'
import { getBranchProposalsDir, getDecisionLedgerPath } from './lib/storage-paths'
import type { AvailableBot, ReviewDocument, ReviewHunk, ReviewImageChange } from './types'
import * as main from './worker'

function createSyntheticWorktree(): { root: string; repo: string; wt: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latex-revise-studio-test-'))
  const repo = path.join(root, 'demo_paper')
  const wt = path.join(root, 'demo_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })

  fs.writeFileSync(
    path.join(repo, 'source', 'main.tex'),
    ['\\documentclass{article}', '\\begin{document}', 'Old wording here.', '\\end{document}', ''].join('\n'),
    'utf8'
  )
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
  fs.writeFileSync(
    path.join(wt, 'source', 'main.tex'),
    ['\\documentclass{article}', '\\begin{document}', 'Improved academic wording here.', '\\end{document}', ''].join(
      '\n'
    ),
    'utf8'
  )
  execFileSync('git', ['-C', wt, 'add', '-A'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'R1.1 draft'])

  return { root, repo, wt }
}

test('worker discovers worktree, stores session in OS cache (zero paper-folder pollution), and reverts/re-applies a single hunk', async () => {
  const { root, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-demo',
            kind: 'worktree',
            name: 'demo_paper-wt-R1',
            path: wt,
            branch: 'revise/R1',
            hostId: 'local'
          }
        ],
        truncated: false
      },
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
    const disc = await worker.request('studio.discover')
    assert.ok(disc.worktrees.some((w) => w.paperSlug === 'demo_paper'))

    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    assert.equal(opened.opened, true)
    assert.equal(opened.document.hunks.length, 1)
    assert.ok(opened.reviewFilePath.startsWith(testCache))
    // Zero files created inside paper folder or sibling *-revisions folder
    assert.equal(fs.readdirSync(wt).filter((f) => f.endsWith('.revise-review.json')).length, 0)
    assert.equal(fs.existsSync(path.join(root, 'demo_paper-revisions')), false)

    const gitStat = execFileSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(gitStat, '')

    const rev = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'reverted'
    })
    assert.equal(rev.ok, true)
    assert.ok(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('Old wording here.'))

    const acc = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'accepted'
    })
    assert.equal(acc.ok, true)
    assert.ok(
      fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('Improved academic wording here.')
    )

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('selects remote paired-server Bot metadata and builds self-contained remote prompt', () => {
  const picked = selectOrcaBotFromList(
    [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Revision Bot',
        server: { name: '100.64.0.10', on: '100.64.0.10' }
      },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Helper Bot' }
    ],
    'Revision Bot'
  )
  assert.ok(picked)
  assert.equal(picked?.id, '11111111-1111-4111-8111-111111111111')
  assert.equal(picked?.serverOn, '100.64.0.10')

  const doc = {
    schemaVersion: 1,
    worktreePath: '/tmp/wt',
    revisionsDir: '/tmp/rev',
    paperSlug: 'demo',
    round: 'R1',
    iterationTag: 'R1.1',
    branch: 'revise/R1',
    baseCommit: 'aaa',
    headCommit: 'bbb',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  } as ReviewDocument
  const hunk = {
    hunkId: 'H01',
    file: 'source/main.tex',
    oldStart: 10,
    oldLines: 1,
    newStart: 10,
    newLines: 1,
    oldText: 'Old sentence.',
    newText: 'New sentence.',
    contextBefore: '',
    contextAfter: '',
    wordDiff: [],
    status: 'pending',
    feedbackItems: [],
    needsDecision: false,
    draftComment: ''
  } as ReviewHunk

  const remotePrompt = buildRefinementPrompt(doc, hunk, 'Make it more concise', '/tmp/p.json', false, true)
  assert.ok(remotePrompt.includes('Do NOT read or write local files'))
  assert.ok(!remotePrompt.includes('/tmp/p.json'))
  assert.ok(!remotePrompt.includes('revise-anchor'))
  assert.ok(!remotePrompt.includes('humanizer'))
})

test('studio.editHunkText patches .tex directly, shifts downstream line numbers, and handles reverted hunks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latex-revise-studio-edit-'))
  const repo = path.join(root, 'demo_paper')
  const wt = path.join(root, 'demo_paper-wt-R1')
  const revDir = path.join(root, 'demo_paper-revisions')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
  fs.mkdirSync(path.join(revDir, 'R1', 'outputs'), { recursive: true })

  fs.writeFileSync(
    path.join(repo, 'source', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'First old paragraph.',
      'Context line 1.',
      'Context line 2.',
      'Context line 3.',
      'Context line 4.',
      'Context line 5.',
      'Context line 6.',
      'Context line 7.',
      'Second old paragraph.',
      '\\end{document}',
      ''
    ].join('\n'),
    'utf8'
  )
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
  fs.writeFileSync(
    path.join(wt, 'source', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'First bot paragraph.',
      'Context line 1.',
      'Context line 2.',
      'Context line 3.',
      'Context line 4.',
      'Context line 5.',
      'Context line 6.',
      'Context line 7.',
      'Second bot paragraph.',
      '\\end{document}',
      ''
    ].join('\n'),
    'utf8'
  )
  execFileSync('git', ['-C', wt, 'add', '-A'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'R1.1 draft'])
  fs.writeFileSync(
    path.join(revDir, 'R1', 'outputs', 'R1.1_changelog.md'),
    `# Revision Change Log — R1.1\n\n- **Base Commit**: \`${baseSha}\` → **Draft Commit**: \`HEAD\`\n`,
    'utf8'
  )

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
      maxConcurrency: 3,
      manuscriptsRoot: root
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    assert.equal(opened.document.hunks.length, 2)
    const initialH2Start = opened.document.hunks[1].newStart

    // Direct inline edit of H01 expanding 1 line into 2 lines
    const edited = await worker.request('studio.editHunkText', {
      worktreePath: wt,
      hunkId: 'H01',
      newText: 'First user-tweaked paragraph.\nWith an added clarifying sentence.'
    })
    assert.equal(edited.ok, true)
    assert.ok(edited.document)
    assert.equal(edited.document!.hunks[0].newLines, 2)
    assert.equal(edited.document!.hunks[1].newStart, initialH2Start + 1)
    assert.ok(edited.document!.hunks[0].wordDiff.some((t) => t.kind === 'add' && t.text.includes('user-tweaked')))

    const texAfterEdit = fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8')
    assert.ok(texAfterEdit.includes('First user-tweaked paragraph.\nWith an added clarifying sentence.'))

    // Reverting H01 after direct edit should cleanly restore main's original text
    const rev1 = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'reverted'
    })
    assert.equal(rev1.ok, true)
    assert.ok(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('First old paragraph.'))

    // Reverting H02 then directly editing H02 should patch from oldText and restore pending status
    const rev2 = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H02',
      status: 'reverted'
    })
    assert.equal(rev2.ok, true)
    const edit2 = await worker.request('studio.editHunkText', {
      worktreePath: wt,
      hunkId: 'H02',
      newText: 'Second custom user paragraph.'
    })
    assert.equal(edit2.ok, true)
    assert.equal(edit2.document!.hunks[1].status, 'pending')
    assert.ok(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('Second custom user paragraph.'))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('recovers completed proposal from disk after worker idle-reap restart', async () => {
  const { root, repo, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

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

  // First boot creates the cached review json
  const w1 = await mountWorker(main, { host })
  const opened = await w1.request('studio.openReview', { worktreePath: wt })
  await w1.deactivate()

  // Simulate worker reaped while H01 was running, and Bot later finishing and writing proposal JSON to OS cache
  const jobId = 'job_reaped_001'
  const proposalsDir = getBranchProposalsDir(repo, 'revise/R1')
  fs.mkdirSync(proposalsDir, { recursive: true })
  fs.writeFileSync(
    path.join(proposalsDir, `proposal_H01_${jobId}.json`),
    JSON.stringify({
      hunkId: 'H01',
      proposedText: 'Recovered polished academic wording here.',
      rationale: 'Bot finished after worker reap.',
      warnings: []
    }),
    'utf8'
  )

  const host2 = mockHost({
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
    },
    storage: {
      'reviseStudio.jobs.v1': [
        {
          jobId,
          worktreePath: wt,
          hunkId: 'H01',
          file: 'source/main.tex',
          comment: 'Tighten wording',
          runner: 'orca-bot',
          structuralMode: false,
          status: 'running',
          createdAt: Date.now() - 300_000,
          startedAt: Date.now() - 300_000
        }
      ]
    }
  })

  const w2 = await mountWorker(main, { host: host2 })
  try {
    const res = await w2.request('studio.getJobs', { worktreePath: wt })
    assert.equal(res.jobs.length, 1)
    assert.equal(res.jobs[0].status, 'ready')
    assert.equal(res.jobs[0].proposal?.proposedText, 'Recovered polished academic wording here.')

    const reviewJson = JSON.parse(fs.readFileSync(opened.reviewFilePath, 'utf8')) as ReviewDocument
    assert.equal(reviewJson.hunks[0].latestJobId, jobId)
    assert.equal(reviewJson.hunks[0].latestProposal?.proposedText, 'Recovered polished academic wording here.')
    assert.deepEqual(w2.refusals, [])
  } finally {
    await w2.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reuses open per-hunk Bot chat, ignores closed or other-paper chats, and builds follow-up prompt with unapplied proposal', () => {
  const chats = [
    {
      id: 'home-chat',
      title: 'Home',
      lastActivityAt: 9000,
      home: true,
      closed: false
    },
    {
      id: 'closed-h04',
      title: "your owner's agent: 精修 H04 (main.tex)",
      lastActivityAt: 8000,
      lastAsked: '# 单块并行候选精修任务（demo_paper · R1.1 · H04）',
      home: false,
      closed: true
    },
    {
      id: 'other-paper-h04',
      title: "your owner's agent: 精修 H04 (main.tex)",
      lastActivityAt: 7500,
      lastAsked: '# 单块并行候选精修任务（OTHER_paper · R1.1 · H04）',
      home: false,
      closed: false
    },
    {
      id: 'older-h04',
      title: "your owner's agent: 精修 H04 (main.tex)",
      lastActivityAt: 6000,
      lastAsked: '# 单块并行候选精修任务（demo_paper · R1.1 · H04）',
      home: false,
      closed: false
    },
    {
      id: 'newest-h04',
      title: "your owner's agent: 精修 H04 (main.tex)",
      lastActivityAt: 7000,
      lastAsked: '# 继续精修同一改动块（demo_paper · R1.1 · H04）',
      home: false,
      closed: false
    }
  ]

  // Picks newest open chat matching paperSlug + hunk subject
  assert.equal(
    selectExistingHunkChat(chats, {
      hunkId: 'H04',
      file: 'source/main.tex',
      paperSlug: 'demo_paper',
      subject: '精修 H04 (main.tex)'
    }),
    'newest-h04'
  )

  // Prefers explicitly bound chat if still open
  assert.equal(
    selectExistingHunkChat(chats, {
      hunkId: 'H04',
      file: 'source/main.tex',
      paperSlug: 'demo_paper',
      subject: '精修 H04 (main.tex)',
      preferredChatId: 'older-h04'
    }),
    'older-h04'
  )

  // Ignores closed preferredChatId and falls back to open match
  assert.equal(
    selectExistingHunkChat(chats, {
      hunkId: 'H04',
      file: 'source/main.tex',
      paperSlug: 'demo_paper',
      subject: '精修 H04 (main.tex)',
      preferredChatId: 'closed-h04'
    }),
    'newest-h04'
  )

  // Extracts chatId from orchestration send JSON responses
  assert.equal(extractChatIdFromSendResult('{"ok":true,"result":{"chatId":"chat-123"}}'), 'chat-123')
  assert.equal(extractChatIdFromSendResult('{"ok":true,"result":{"chat":{"id":"chat-456"}}}'), 'chat-456')

  const doc = {
    schemaVersion: 1,
    worktreePath: '/tmp/wt',
    revisionsDir: '/tmp/rev',
    paperSlug: 'demo_paper',
    round: 'R1',
    iterationTag: 'R1.1',
    branch: 'revise/R1',
    baseCommit: 'aaa',
    headCommit: 'bbb',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  } as ReviewDocument

  const hunk = {
    hunkId: 'H04',
    file: 'source/main.tex',
    oldStart: 100,
    oldLines: 1,
    newStart: 100,
    newLines: 1,
    oldText: 'Original text.',
    newText: 'Current worktree text.',
    contextBefore: '',
    contextAfter: '',
    wordDiff: [],
    status: 'pending',
    feedbackItems: [],
    needsDecision: false,
    draftComment: '',
    latestProposal: {
      jobId: 'job_prev',
      hunkId: 'H04',
      comment: '第一轮意见',
      runner: 'orca-bot',
      structuralMode: false,
      proposedText: 'Previous unapplied proposal text.',
      rationale: '上一轮改写。',
      warnings: [],
      createdAt: 10
    }
  } as ReviewHunk

  const followUp = buildRefinementPrompt(doc, hunk, 'Make the final sentence more restrained', '/tmp/p2.json', false, false, true)
  assert.ok(followUp.includes('Continue Refining Block'))
  assert.ok(followUp.includes('Current worktree text.'))
  assert.ok(followUp.includes('Previous unapplied proposal text.'))
  assert.ok(followUp.includes('Make the final sentence more restrained'))
})

test('extracts @mentioned collaborator Bots and injects exact Orca contact commands into prompt', () => {
  const bots = [
    {
      id: 'self-bot',
      name: 'Revision Bot',
      agent: 'antigravity',
      specialty: '论文返修'
    },
    {
      id: 'figure-bot-id',
      name: 'Figure Bot',
      agent: 'codex',
      specialty: '科研绘图与建模',
      serverOn: 'compute-node',
      serverName: 'compute-node'
    },
    {
      id: 'helper-bot-id',
      name: 'Helper Bot',
      agent: 'antigravity',
      specialty: '文献与格式辅助'
    }
  ]

  const comment =
    'caption 需要和 @Figure Bot 确认一下新版 Fig. 6 排版，也别忘了抄送 @Helper Bot，邮箱 test@example.edu 不是 bot，@Revision Bot 是自己。'
  const mentioned = extractMentionedBots(comment, bots, 'self-bot')
  assert.deepEqual(
    mentioned.map((b) => b.id),
    ['figure-bot-id', 'helper-bot-id']
  )

  const doc = {
    schemaVersion: 1,
    worktreePath: '/tmp/wt',
    revisionsDir: '/tmp/rev',
    paperSlug: 'demo_paper',
    round: 'R1',
    iterationTag: 'R1.1',
    branch: 'revise/R1',
    baseCommit: 'aaa',
    headCommit: 'bbb',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  } as ReviewDocument
  const hunk = {
    hunkId: 'H16',
    file: 'source/main.tex',
    oldStart: 517,
    oldLines: 1,
    newStart: 517,
    newLines: 1,
    oldText: 'Old',
    newText: 'New',
    contextBefore: '',
    contextAfter: '',
    wordDiff: [],
    status: 'pending',
    feedbackItems: [],
    needsDecision: false,
    draftComment: ''
  } as ReviewHunk

  const prompt = buildRefinementPrompt(doc, hunk, comment, '/tmp/p.json', false, false, false, mentioned)
  assert.ok(prompt.includes('Mentioned Collaborator Bots'))
  assert.ok(
    prompt.includes(
      'orca orchestration send --on compute-node --to bot:figure-bot-id --type question --chat new --subject "审阅协作 demo_paper · H16 (main.tex)"'
    )
  )
  assert.ok(
    prompt.includes(
      'orca orchestration send --to bot:helper-bot-id --type question --chat new --subject "审阅协作 demo_paper · H16 (main.tex)"'
    )
  )
  assert.ok(!prompt.includes('bot:self-bot'))

  const followUp = buildRefinementPrompt(doc, hunk, comment, '/tmp/p2.json', false, false, true, mentioned)
  assert.ok(followUp.includes('orca orchestration send --on compute-node --to bot:figure-bot-id --type question --chat new'))
})

test('reuses open per-image side chat on primary Bot and ignores Home, closed, or other-paper chats', () => {
  const chats = [
    { id: 'home-chat', title: 'Home', home: true, closed: false, lastActivityAt: 999 },
    { id: 'closed-img01', title: '改图 IMG01 (fig4.pdf) · demo_paper', home: false, closed: true, lastActivityAt: 500 },
    { id: 'other-paper', title: '改图 IMG01 (fig4.pdf) · other_paper', home: false, closed: false, lastActivityAt: 400 },
    { id: 'open-img01', title: "your owner's agent: 改图 IMG01 (fig4.pdf) · demo_paper", home: false, closed: false, lastActivityAt: 300 },
    { id: 'legacy-img02', title: "your owner's agent: 审阅指令 demo_paper (revise/R1) · IMG02", home: false, closed: false, lastActivityAt: 250 }
  ]

  assert.equal(
    selectExistingImageChat(chats, {
      imageId: 'IMG01',
      file: 'source/figs/fig4.pdf',
      paperSlug: 'demo_paper',
      branch: 'revise/R1',
      subject: '改图 IMG01 (fig4.pdf) · demo_paper'
    }),
    'open-img01'
  )

  // Falls back cleanly to matching legacy subject for already-open figure chats
  assert.equal(
    selectExistingImageChat(chats, {
      imageId: 'IMG02',
      file: 'source/figs/fig6.pdf',
      paperSlug: 'demo_paper',
      branch: 'revise/R1',
      subject: '改图 IMG02 (fig6.pdf) · demo_paper'
    }),
    'legacy-img02'
  )

  // Closed preferredChatId is ignored in favor of open match (or null when none open)
  assert.equal(
    selectExistingImageChat(chats, {
      imageId: 'IMG03',
      file: 'source/figs/fig9.pdf',
      paperSlug: 'demo_paper',
      branch: 'revise/R1',
      subject: '改图 IMG03 (fig9.pdf) · demo_paper',
      preferredChatId: 'home-chat'
    }),
    null
  )
})

test('resolves per-figure dedicated side chats for @mentioned collaborator Bots (new on first contact, reused on follow-up)', async () => {
  const collabBot: AvailableBot = {
    id: 'plot-bot-id',
    name: 'PlotBot',
    serverOn: 'compute-node',
    serverName: 'GPU Server'
  }
  const doc = {
    paperSlug: 'demo_paper',
    branch: 'revise/R1',
    defaultBranch: 'main',
    baseCommit: 'abcdef123456',
    worktreePath: '/tmp/demo-wt',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  } as ReviewDocument
  const img1: ReviewImageChange = {
    imageId: 'IMG01',
    file: 'source/figs/fig4.pdf',
    changeKind: 'modified',
    format: 'pdf',
    texRefs: [],
    status: 'pending',
    draftComment: ''
  }

  // Round 1: collaborator Bot only has Home Chat -> must open --chat new with deterministic subject
  const targetsRound1 = await resolveCollaboratorBotTargets({
    mentionedBots: [collabBot],
    paperSlug: doc.paperSlug,
    branch: doc.branch,
    targetId: img1.imageId,
    file: img1.file,
    listChats: async () => [{ id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 100 }]
  })
  assert.equal(targetsRound1[0].chatId, null)
  const prompt1 = buildGlobalOrBatchPrompt({
    doc,
    instruction: '@PlotBot remove the 4-arcsec mask circle',
    selectedHunks: [],
    selectedImages: [img1],
    proposalPath: '/tmp/prop1.json',
    kind: 'image',
    mentionedBots: [collabBot],
    collaboratorTargets: targetsRound1,
    isFollowUp: false
  })
  assert.ok(prompt1.includes('--on compute-node --to bot:plot-bot-id --type question --chat new --subject "审阅协作 demo_paper · IMG01 (fig4.pdf)"'))
  assert.ok(prompt1.includes('do NOT omit `--chat new` into Home Chat'))

  // Round 2: collaborator Bot now has open IMG01 side chat -> follow-up reuses that exact side chat!
  const targetsRound2 = await resolveCollaboratorBotTargets({
    mentionedBots: [collabBot],
    paperSlug: doc.paperSlug,
    branch: doc.branch,
    targetId: img1.imageId,
    file: img1.file,
    listChats: async () => [
      { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 900 },
      { id: 'closed-old', title: '审阅协作 demo_paper · IMG01 (fig4.pdf)', home: false, closed: true, lastActivityAt: 800 },
      { id: 'other-img', title: '审阅协作 demo_paper · IMG02 (fig6.pdf)', home: false, closed: false, lastActivityAt: 700 },
      { id: 'collab-img01-open', title: "your owner's agent: 审阅协作 demo_paper · IMG01 (fig4.pdf)", home: false, closed: false, lastActivityAt: 600 }
    ]
  })
  assert.equal(targetsRound2[0].chatId, 'collab-img01-open')
  const prompt2 = buildGlobalOrBatchPrompt({
    doc,
    instruction: '@PlotBot also make the legend font 1pt larger',
    selectedHunks: [],
    selectedImages: [img1],
    proposalPath: '/tmp/prop2.json',
    kind: 'image',
    mentionedBots: [collabBot],
    collaboratorTargets: targetsRound2,
    isFollowUp: true
  })
  assert.ok(prompt2.includes('Continue Figure Revision'))
  assert.ok(
    prompt2.includes(
      '--on compute-node --to bot:plot-bot-id --type question --chat collab-img01-open --subject "审阅协作 demo_paper · IMG01 (fig4.pdf)"'
    )
  )
  assert.ok(prompt2.includes('Reusing this Bot\'s open side chat `collab-img01-open`'))
})

test('suggestNextRoundBranchName and sanitizeCheckpointBranchSlug handle common branch naming conventions', () => {
  assert.equal(suggestNextRoundBranchName('revise/R1'), 'revise/R2')
  assert.equal(suggestNextRoundBranchName('R2'), 'R3')
  assert.equal(suggestNextRoundBranchName('round-3'), 'round-4')
  assert.equal(suggestNextRoundBranchName('main'), 'revise/R1')
  assert.equal(suggestNextRoundBranchName('master'), 'revise/R1')
  assert.equal(suggestNextRoundBranchName('feat/intro'), 'feat/intro-r2')
  assert.equal(sanitizeCheckpointBranchSlug('revise/R1'), 'revise-R1')
  assert.equal(sanitizeCheckpointBranchSlug('feat/fig 4:final'), 'feat-fig-4-final')
})

test('Bot prompts explicitly prohibit git commit, tags, or autonomous pass/round number bumps', () => {
  const doc = {
    schemaVersion: 1,
    worktreePath: '/tmp/wt',
    paperSlug: 'demo_paper',
    round: 'R1',
    iterationTag: 'R1.1',
    branch: 'revise/R1',
    defaultBranch: 'main',
    baseCommit: 'abc123456789',
    headCommit: 'def1234',
    mainTex: 'source/main.tex',
    cleanPdfPath: null,
    diffPdfPath: null,
    changelogPath: null,
    generatedAt: 1,
    hunks: [],
    unmatchedDecisions: [],
    verifyWithAdvisor: []
  } as ReviewDocument
  const hunk = {
    hunkId: 'H01',
    file: 'source/main.tex',
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    oldText: 'Old',
    newText: 'New',
    contextBefore: '',
    contextAfter: '',
    wordDiff: [],
    status: 'pending',
    feedbackItems: [],
    needsDecision: false,
    draftComment: ''
  } as ReviewHunk

  const structuralPrompt = buildRefinementPrompt(doc, hunk, 'Adjust wording across sections', '/tmp/p.json', true)
  assert.ok(structuralPrompt.includes('Do NOT run `git commit`'))
  assert.ok(structuralPrompt.includes('bump pass/round numbers'))

  const globalPrompt = buildGlobalOrBatchPrompt({
    doc,
    instruction: 'Update Figure 4 color palette',
    selectedHunks: [],
    selectedImages: [],
    proposalPath: '/tmp/g.json',
    kind: 'global'
  })
  assert.ok(globalPrompt.includes('Do NOT run `git commit`'))
  assert.ok(globalPrompt.includes('bump pass/round numbers'))
})

test('studio.checkpointPass checkpoints worktree, scopes diffs to last-pass, and preserves accepted ledger across baseline switches', async () => {
  const { root, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    assert.equal(opened.document.hunks.length, 1)
    const acc = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'accepted'
    })
    assert.equal(acc.ok, true)

    // Add an uncommitted edit before finalizing pass #1
    fs.writeFileSync(
      path.join(wt, 'source', 'notes.tex'),
      '% extra section\nAdded during pass 1.\n',
      'utf8'
    )

    const cp1 = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Pass 1 polish',
      switchBaseToCheckpoint: true
    })
    assert.equal(cp1.ok, true)
    assert.equal(cp1.committedChanges, true)
    assert.equal(cp1.checkpoint?.passNumber, 1)
    assert.equal(cp1.checkpoint?.tag, 'revise-pass/revise-R1/1')
    assert.equal(cp1.document?.baseMode, 'last-pass')
    assert.equal(cp1.document?.hunks.length, 0)
    assert.equal(cp1.document?.checkpoints?.length, 1)

    // Worktree must be clean after checkpoint commit
    const stat = execFileSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(stat, '')

    // Make a new edit for pass #2 -> last-pass view must show ONLY this new hunk
    fs.writeFileSync(
      path.join(wt, 'source', 'notes.tex'),
      '% extra section\nAdded during pass 1.\nBrand new pass 2 sentence.\n',
      'utf8'
    )
    const refreshed = await worker.request('studio.refreshSession', {
      worktreePath: wt,
      preserveDecisions: true
    })
    assert.equal(refreshed.document.baseMode, 'last-pass')
    assert.equal(refreshed.document.hunks.length, 1)
    assert.equal(refreshed.document.hunks[0].file, 'source/notes.tex')

    // Switching back to merge-base must preserve H01's accepted decision from pass #1!
    const fullView = await worker.request('studio.switchComparison', {
      worktreePath: wt,
      targetBranch: 'revise/R1',
      targetWorktreePath: wt,
      baseMode: 'merge-base'
    })
    assert.equal(fullView.ok, true)
    const mainHunk = fullView.document?.hunks.find((h) => h.file === 'source/main.tex')
    assert.ok(mainHunk)
    assert.equal(mainHunk?.status, 'accepted')
    assert.equal(fullView.document?.checkpoints?.length, 1)

    // Checkpoint again after committing -> clean-tree checkpoint #2 tags HEAD cleanly
    const cp2 = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Pass 2 ready',
      switchBaseToCheckpoint: true
    })
    assert.equal(cp2.ok, true)
    assert.equal(cp2.checkpoint?.passNumber, 2)
    assert.equal(cp2.document?.checkpoints?.length, 2)

    const cp3Clean = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Clean tag check',
      switchBaseToCheckpoint: false
    })
    assert.equal(cp3Clean.ok, true)
    assert.equal(cp3Clean.committedChanges, false)
    assert.equal(cp3Clean.checkpoint?.passNumber, 3)
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('studio.finishRound merges round into main, tags archive, and creates a clean next-round worktree', async () => {
  const { root, repo, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })

    // Guardrail: reject duplicate / invalid next branch BEFORE touching main
    const bad = await worker.request('studio.finishRound', {
      worktreePath: wt,
      createNextRound: true,
      nextBranchName: 'revise/R1'
    })
    assert.equal(bad.ok, false)
    assert.ok(fs.readFileSync(path.join(repo, 'source', 'main.tex'), 'utf8').includes('Old wording here.'))

    // Leave an uncommitted edit in R1 to verify auto-commit before merge
    fs.writeFileSync(
      path.join(wt, 'source', 'main.tex'),
      ['\\documentclass{article}', '\\begin{document}', 'Final R1 wording here.', '\\end{document}', ''].join('\n'),
      'utf8'
    )

    const fin = await worker.request('studio.finishRound', {
      worktreePath: wt,
      createNextRound: true,
      nextBranchName: 'revise/R2',
      archiveLabel: 'R1 complete'
    })
    assert.equal(fin.ok, true)
    assert.equal(fin.archiveTag, 'revise-round/revise-R1-final')
    assert.equal(fin.nextBranch, 'revise/R2')
    assert.ok(fin.nextWorktreePath && fs.existsSync(fin.nextWorktreePath))
    assert.equal(fin.document?.branch, 'revise/R2')
    assert.equal(fin.document?.hunks.length, 0)

    // Verify main now has the merged R1 text and the archive tag exists
    assert.ok(fs.readFileSync(path.join(repo, 'source', 'main.tex'), 'utf8').includes('Final R1 wording here.'))
    const tagList = execFileSync('git', ['-C', repo, 'tag', '-l', 'revise-round/*'], { encoding: 'utf8' }).trim()
    assert.equal(tagList, 'revise-round/revise-R1-final')
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('stale proposals are auto-invalidated on external edits and hard-blocked in studio.applyProposals', async () => {
  const { root, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    const sessionPath = opened.reviewFilePath
    const origBlock = opened.document.hunks[0].newText
    assert.equal(origBlock, 'Improved academic wording here.')

    // 1. Attach an unapplied proposal bound to origBlock, then simulate an external edit on disk
    const doc1 = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as ReviewDocument
    doc1.hunks[0].latestProposal = {
      jobId: 'job_stale_1',
      hunkId: 'H01',
      comment: 'Old tweak',
      runner: 'orca-bot',
      structuralMode: false,
      proposedText: 'STALE OVERWRITE THAT MUST NOT LAND.',
      baseTextHash: hashText(origBlock),
      rationale: 'old',
      warnings: [],
      createdAt: Date.now()
    }
    fs.writeFileSync(sessionPath, JSON.stringify(doc1, null, 2), 'utf8')

    // External edit updates the block on disk (e.g. from group chat Bot)
    const externalBlock = 'Clean group-chat authoritative update.'
    fs.writeFileSync(
      path.join(wt, 'source', 'main.tex'),
      ['\\documentclass{article}', '\\begin{document}', externalBlock, '\\end{document}', ''].join('\n'),
      'utf8'
    )

    // Refresh MUST auto-invalidate the stale pending proposal so it disappears from UI
    const refreshed = await worker.request('studio.refreshSession', {
      worktreePath: wt,
      preserveDecisions: true
    })
    assert.equal(refreshed.document.hunks[0].newText, externalBlock)
    assert.equal(refreshed.document.hunks[0].latestProposal, undefined)

    // 2. Defense-in-depth: even if a stale proposal with mismatched baseTextHash reaches studio.applyProposals,
    // it MUST be hard-blocked and NEVER overwrite the newer file on disk!
    const doc2 = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as ReviewDocument
    doc2.hunks[0].latestProposal = {
      jobId: 'job_stale_2',
      hunkId: 'H01',
      comment: 'Old tweak 2',
      runner: 'orca-bot',
      structuralMode: false,
      proposedText: 'STALE OVERWRITE 2.',
      baseTextHash: hashText(origBlock),
      rationale: 'stale',
      warnings: [],
      createdAt: Date.now()
    }
    fs.writeFileSync(sessionPath, JSON.stringify(doc2, null, 2), 'utf8')

    const blocked = await worker.request('studio.applyProposals', {
      worktreePath: wt,
      hunkIds: ['H01'],
      recompile: false
    })
    assert.equal(blocked.ok, true)
    assert.equal(blocked.appliedCount, 0)
    assert.equal(blocked.skipped.length, 1)
    assert.ok(blocked.skipped[0].reason.includes('失效'))
    assert.ok(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes(externalBlock))

    // 3. Valid fresh proposal (matching current baseTextHash) still applies cleanly!
    const doc3 = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as ReviewDocument
    doc3.hunks[0].latestProposal = {
      jobId: 'job_fresh_3',
      hunkId: 'H01',
      comment: 'Fresh polish',
      runner: 'orca-bot',
      structuralMode: false,
      proposedText: 'Clean group-chat authoritative update (polished).',
      baseTextHash: hashText(externalBlock),
      rationale: 'fresh',
      warnings: [],
      createdAt: Date.now()
    }
    fs.writeFileSync(sessionPath, JSON.stringify(doc3, null, 2), 'utf8')

    const applied = await worker.request('studio.applyProposals', {
      worktreePath: wt,
      hunkIds: ['H01'],
      recompile: false
    })
    assert.equal(applied.ok, true)
    assert.equal(applied.appliedCount, 1)
    assert.ok(
      fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8').includes('Clean group-chat authoritative update (polished).')
    )
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('arbitrary A -> B historical stage comparison isolates pass increments read-only without overwriting live session', async () => {
  const { root, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    // Prepare multi-paragraph manuscript across 3 passes
    const writeDoc = (p1: string, p2: string, p3: string) => {
      fs.writeFileSync(
        path.join(wt, 'source', 'main.tex'),
        [
          '\\documentclass{article}',
          '\\begin{document}',
          p1,
          'Spacer A1.',
          'Spacer A2.',
          'Spacer A3.',
          'Spacer A4.',
          p2,
          'Spacer B1.',
          'Spacer B2.',
          'Spacer B3.',
          'Spacer B4.',
          p3,
          '\\end{document}',
          ''
        ].join('\n'),
        'utf8'
      )
    }

    // Pass 1: edit P1 and checkpoint
    writeDoc('Pass 1 revised paragraph one.', 'Original paragraph two.', 'Original paragraph three.')
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    const liveSessionPath = opened.reviewFilePath
    const cp1 = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Pass 1 edits',
      switchBaseToPass: true
    })
    assert.equal(cp1.ok, true)
    assert.ok(cp1.checkpoint)

    // Pass 2: edit P2 and checkpoint
    writeDoc('Pass 1 revised paragraph one.', 'Pass 2 revised paragraph two.', 'Original paragraph three.')
    const cp2 = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Pass 2 edits',
      switchBaseToPass: true
    })
    assert.equal(cp2.ok, true)
    assert.ok(cp2.checkpoint)

    // Pass 3 (uncommitted live edit): edit P3 and accept H01 in live session
    writeDoc('Pass 1 revised paragraph one.', 'Pass 2 revised paragraph two.', 'Pass 3 live uncommitted edit.')
    const liveRefreshed = await worker.request('studio.refreshSession', {
      worktreePath: wt,
      preserveDecisions: true
    })
    assert.equal(liveRefreshed.document.hunks.length, 1)
    assert.ok(liveRefreshed.document.hunks[0].newText.includes('Pass 3 live uncommitted edit.'))
    const accepted = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: liveRefreshed.document.hunks[0].hunkId,
      status: 'accepted'
    })
    assert.equal(accepted.ok, true)

    // Switch to arbitrary historical A -> B stage compare: Pass #1 -> Pass #2
    const stageView = await worker.request('studio.switchComparison', {
      worktreePath: wt,
      targetBranch: 'revise/R1',
      targetWorktreePath: wt,
      baseMode: 'custom',
      customBaseRef: cp1.checkpoint!.tag,
      customTargetRef: cp2.checkpoint!.tag
    })
    assert.equal(stageView.ok, true)
    assert.ok(stageView.document)
    assert.equal(stageView.document!.isReadOnly, true)
    assert.equal(stageView.document!.customTargetRef, cp2.checkpoint!.tag)
    assert.equal(fs.realpathSync(stageView.document!.liveWorktreePath!), fs.realpathSync(wt))
    assert.ok(stageView.document!.targetLabel?.includes('#2'))
    assert.ok(stageView.document!.baseLabel?.includes('#1'))
    // Must show ONLY Pass #2's change (not Pass #1 and not uncommitted Pass #3)
    assert.equal(stageView.document!.hunks.length, 1)
    assert.ok(stageView.document!.hunks[0].newText.includes('Pass 2 revised paragraph two.'))
    assert.equal(
      stageView.document!.hunks.some((h) => h.newText.includes('Pass 3')),
      false
    )

    // CRITICAL: Live writable session JSON on disk MUST NOT be overwritten by read-only stage review
    const diskLiveDoc = JSON.parse(fs.readFileSync(liveSessionPath, 'utf8')) as ReviewDocument
    assert.equal(Boolean(diskLiveDoc.isReadOnly), false)
    assert.equal(diskLiveDoc.customTargetRef, undefined)
    assert.equal(diskLiveDoc.hunks[0].status, 'accepted')

    // Return to live editable worktree cleanly
    const backLive = await worker.request('studio.switchComparison', {
      worktreePath: wt,
      targetBranch: 'revise/R1',
      targetWorktreePath: wt,
      baseMode: 'last-pass',
      customTargetRef: null
    })
    assert.equal(backLive.ok, true)
    assert.equal(backLive.document!.isReadOnly, false)
    assert.equal(backLive.document!.customTargetRef, undefined)
    assert.equal(backLive.document!.hunks.length, 1)
    assert.equal(backLive.document!.hunks[0].status, 'accepted')
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('large 150-hunk session isolates decision ledger to sidecar, compacts disk JSON, and serves cachedOnly refresh without recursion', async () => {
  const { root, repo, wt } = createSyntheticWorktree()
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const testCache = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  // Seed 150 independent paragraphs across main.tex and refs.bib so total payload exceeds 235 KiB
  const baseTexLines = ['\\documentclass{article}', '\\begin{document}']
  const newTexLines = ['\\documentclass{article}', '\\begin{document}']
  for (let i = 1; i <= 60; i++) {
    baseTexLines.push(
      `Original astrophysical paragraph ${i}: ${'baseline observation analysis '.repeat(14)}end-${i}.`,
      '',
      `Unchanged spacer block ${i}A.`,
      `Unchanged spacer block ${i}B.`,
      `Unchanged spacer block ${i}C.`,
      `Unchanged spacer block ${i}D.`,
      ''
    )
    newTexLines.push(
      `Revised astrophysical paragraph ${i}: ${'refined quantitative model constraint '.repeat(14)}end-${i}.`,
      '',
      `Unchanged spacer block ${i}A.`,
      `Unchanged spacer block ${i}B.`,
      `Unchanged spacer block ${i}C.`,
      `Unchanged spacer block ${i}D.`,
      ''
    )
  }
  baseTexLines.push('\\end{document}', '')
  newTexLines.push('\\end{document}', '')

  const baseBibLines: string[] = []
  const newBibLines: string[] = []
  for (let j = 1; j <= 90; j++) {
    baseBibLines.push(
      `@article{ref${j}, author={Author ${j}}, journal={The Astrophysical Journal}, title={Study ${j} ${'detailed bibtex metadata '.repeat(8)}}, year={2024}}`,
      '',
      `% Spacer comment ${j}-1`,
      `% Spacer comment ${j}-2`,
      `% Spacer comment ${j}-3`,
      `% Spacer comment ${j}-4`,
      ''
    )
    newBibLines.push(
      `@article{ref${j}, author={Author ${j}}, journal={\\apj}, title={Study ${j} ${'abbreviated bibtex journal entry '.repeat(8)}}, year={2024}}`,
      '',
      `% Spacer comment ${j}-1`,
      `% Spacer comment ${j}-2`,
      `% Spacer comment ${j}-3`,
      `% Spacer comment ${j}-4`,
      ''
    )
  }

  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTexLines.join('\n'), 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'refs.bib'), baseBibLines.join('\n'), 'utf8')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'seed 150 blocks on main'])
  execFileSync('git', ['-C', wt, 'reset', '-q', '--hard', 'main'])
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), newTexLines.join('\n'), 'utf8')
  fs.writeFileSync(path.join(wt, 'source', 'refs.bib'), newBibLines.join('\n'), 'utf8')
  execFileSync('git', ['-C', wt, 'add', '-A'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'revise 150 blocks on R1'])

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    assert.equal(opened.opened, true)
    assert.equal(opened.document.hunks.length, 150)

    const acc = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'accepted'
    })
    assert.equal(acc.ok, true)

    // 1. `.revise-review.json` on disk MUST be compact single-line JSON with zero savedHunkStates bloat
    const rawSession = fs.readFileSync(opened.reviewFilePath, 'utf8')
    assert.equal(rawSession.includes('\n'), false)
    const parsedSession = JSON.parse(rawSession) as ReviewDocument
    assert.equal(parsedSession.savedHunkStates, undefined)
    assert.equal(parsedSession.savedImageStates, undefined)

    // 2. Decision ledger sidecar MUST store the accepted hunk decision and restore across full refresh
    const ledgerPath = getDecisionLedgerPath(opened.reviewFilePath)
    assert.equal(fs.existsSync(ledgerPath), true)
    const parsedLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      savedHunkStates?: Record<string, { status: string }>
    }
    assert.ok(parsedLedger.savedHunkStates && Object.keys(parsedLedger.savedHunkStates).length >= 1)

    // 3. cachedOnly + silent refresh returns the 150-hunk snapshot immediately without rewriting disk or triggering IPC refusals
    const mtimeBefore = fs.statSync(opened.reviewFilePath).mtimeMs
    const cachedSnap = await worker.request('studio.refreshSession', {
      worktreePath: wt,
      preserveDecisions: true,
      cachedOnly: true,
      silent: true
    })
    const mtimeAfter = fs.statSync(opened.reviewFilePath).mtimeMs
    assert.equal(cachedSnap.document.hunks.length, 150)
    assert.equal(cachedSnap.document.hunks[0].status, 'accepted')
    assert.equal(mtimeAfter, mtimeBefore)

    // 4. Full rebuild still hydrates accepted status from the sidecar ledger
    const fullRefresh = await worker.request('studio.refreshSession', {
      worktreePath: wt,
      preserveDecisions: true,
      silent: true
    })
    assert.equal(fullRefresh.document.hunks.length, 150)
    assert.equal(fullRefresh.document.hunks[0].status, 'accepted')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})
