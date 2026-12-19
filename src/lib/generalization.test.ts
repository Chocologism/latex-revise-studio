import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { resolveLocale, t } from '../i18n'
import { detectLatexEngineForFile } from './env-doctor'
import { initGitBaselineRepo, inspectNonGitLatexDir } from './git-repo'
import { buildImageCompareAssets } from './image-diff'
import { defaultPlatforms, loadPlatformConfigs, saveProjectBindingUrl } from './latex-platform-sync'
import { inferPluginKeyFromPath } from './plugin-identity'
import { clearAllCache, getCacheStats, pruneStaleCache, touchRepoCacheMeta } from './storage-paths'
import * as main from '../worker'

test('i18n resolves auto/en/zh-CN cleanly and interpolates variables', () => {
  assert.equal(resolveLocale('auto', 'en-US'), 'en')
  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN')
  assert.equal(resolveLocale('auto', 'zh-Hans'), 'zh-CN')
  assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN')
  assert.equal(t('en', 'panel.handledProgress', { done: 3, total: 5 }), 'Reviewed 3/5')
  assert.equal(t('zh-CN', 'panel.handledProgress', { done: 3, total: 5 }), '已处理 3/5')
})

test('inferPluginKeyFromPath resolves installed GitHub plugin key vs dev path', () => {
  assert.equal(
    inferPluginKeyFromPath('/Users/alice/Library/Application Support/Orca/plugins/Chocologism.latex-revise-studio/0.3.0/src/worker.ts'),
    'Chocologism.latex-revise-studio'
  )
  assert.equal(inferPluginKeyFromPath('/tmp/dev/latex-revise-studio/src/worker.ts'), null)
})

test('detectLatexEngineForFile auto-detects pdflatex, xelatex (CJK/fontspec), lualatex, and magic comments', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-engine-test-'))
  try {
    const enTex = path.join(tmp, 'en.tex')
    fs.writeFileSync(enTex, '\\documentclass{article}\n\\begin{document}Hello\\end{document}\n', 'utf8')
    assert.equal(detectLatexEngineForFile(enTex, 'auto'), 'pdflatex')
    assert.equal(detectLatexEngineForFile(enTex, 'lualatex'), 'lualatex')

    const cjkTex = path.join(tmp, 'zh.tex')
    fs.writeFileSync(cjkTex, '\\documentclass{article}\n\\usepackage{xeCJK}\n\\begin{document}你好\\end{document}\n', 'utf8')
    assert.equal(detectLatexEngineForFile(cjkTex, 'auto'), 'xelatex')

    const magicTex = path.join(tmp, 'magic.tex')
    fs.writeFileSync(magicTex, '% !TEX program = lualatex\n\\documentclass{article}\n\\begin{document}Hi\\end{document}\n', 'utf8')
    assert.equal(detectLatexEngineForFile(magicTex, 'auto'), 'lualatex')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('zero-PyMuPDF client fallback renders PNG and PDF figures natively without Python', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-zero-pymupdf-'))
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  try {
    const repo = path.join(root, 'paper')
    fs.mkdirSync(path.join(repo, 'figs'), { recursive: true })
    const png1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    const png2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
    fs.writeFileSync(path.join(repo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\end{document}\n')
    fs.writeFileSync(path.join(repo, 'figs', 'plot.png'), png1)
    fs.writeFileSync(path.join(repo, 'figs', 'vec.pdf'), '%PDF-1.4\n%%EOF\n')

    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
    const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    fs.writeFileSync(path.join(repo, 'figs', 'plot.png'), png2)
    fs.writeFileSync(path.join(repo, 'figs', 'vec.pdf'), '%PDF-1.4\n%v2\n%%EOF\n')

    const rasterRes = await buildImageCompareAssets({
      worktreePath: repo,
      imageId: 'IMG01',
      file: 'figs/plot.png',
      changeKind: 'modified',
      baseCommit: baseSha,
      forceClientFallback: true
    })
    assert.equal(rasterRes.ok, true)
    assert.ok(rasterRes.oldDataUrl?.startsWith('data:image/png;base64,'))
    assert.ok(rasterRes.newDataUrl?.startsWith('data:image/png;base64,'))
    assert.equal(rasterRes.clientDiffRequired, true)

    const pdfRes = await buildImageCompareAssets({
      worktreePath: repo,
      imageId: 'IMG02',
      file: 'figs/vec.pdf',
      changeKind: 'modified',
      baseCommit: baseSha,
      forceClientFallback: true
    })
    assert.equal(pdfRes.ok, true)
    assert.ok(Boolean(pdfRes.oldPdfBase64))
    assert.ok(Boolean(pdfRes.newPdfBase64))
    assert.equal(pdfRes.clientDiffRequired, true)
  } finally {
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('binds non-Git local folder, initializes Git baseline in one click, and manages OS cache cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-nongit-flow-'))
  const paperDir = path.join(root, 'fresh_paper')
  const testCache = path.join(root, '__cache__')
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  fs.mkdirSync(paperDir, { recursive: true })
  fs.writeFileSync(
    path.join(paperDir, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nFresh paper text.\n\\end{document}\n',
    'utf8'
  )

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [], truncated: false }
    },
    settings: {
      language: 'en',
      runnerMode: 'none',
      maxConcurrency: 3
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    // 1. Bind non-Git folder -> detected as nonGit hint
    const hint = inspectNonGitLatexDir(paperDir)
    assert.ok(hint)
    assert.equal(hint?.mainTex, 'main.tex')

    const bindRes = await worker.request('studio.bindFolder', { path: paperDir, kind: 'paper' })
    assert.equal(bindRes.ok, true)
    assert.equal(bindRes.nonGit?.name, 'fresh_paper')

    const disc1 = await worker.request('studio.discover')
    assert.equal(disc1.nonGitFolders?.length, 1)
    assert.equal(disc1.repos?.length, 0)

    // 2. One-click Git baseline init -> now discovered as a Git LaTeX repo
    const initRes = await worker.request('studio.initGitRepo', { dirPath: paperDir, initialBranch: 'main' })
    assert.equal(initRes.ok, true)
    assert.ok(fs.existsSync(path.join(paperDir, '.git')))

    const disc2 = await worker.request('studio.discover')
    assert.equal(disc2.nonGitFolders?.length, 0)
    assert.ok(disc2.repos?.some((r) => r.paperSlug === 'fresh_paper'))

    // 3. Pure Diff/PDF mode (`runnerMode: 'none'`) blocks AI dispatch cleanly without crashing
    fs.writeFileSync(
      path.join(paperDir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nUpdated paper text.\n\\end{document}\n',
      'utf8'
    )
    const opened = await worker.request('studio.openReview', { worktreePath: paperDir })
    assert.equal(opened.document.hunks.length, 1)
    const noAi = await worker.request('studio.dispatchRefine', {
      worktreePath: paperDir,
      hunkId: 'H01',
      comment: 'Polish this'
    })
    assert.equal(noAi.ok, false)
    assert.ok(noAi.error?.includes('No AI engine'))

    // 4. Default platform is Overleaf-only with encrypted inline cookie; pasting custom host auto-registers it
    assert.deepEqual(
      defaultPlatforms().map((p) => `${p.id}:${p.cookieMode}`),
      ['overleaf:inline']
    )
    const syncSaved = await worker.request('studio.saveSyncConfig', {
      worktreePath: paperDir,
      projectUrl: 'https://latex.uni.edu/project/65f1234567890abcdef54321'
    })
    assert.equal(syncSaved.ok, true)
    assert.ok(syncSaved.platforms.some((p) => p.id === 'custom-latex.uni.edu' && p.cookieMode === 'inline'))

    // 5. Cache stats, stale pruning, and clearCache work cleanly without touching paperDir
    touchRepoCacheMeta(path.join(root, 'deleted_repo_ghost'))
    const pruned = pruneStaleCache()
    assert.ok(pruned >= 1)

    const statsBefore = getCacheStats()
    assert.ok(statsBefore.totalBytes > 0)
    const cleared = clearAllCache()
    assert.ok(cleared.freedBytes > 0)
    assert.equal(cleared.stats.fileCount, 0)

    // Ensure initGitBaselineRepo is idempotent
    const initAgain = await initGitBaselineRepo(paperDir)
    assert.equal(initAgain.ok, true)
    assert.ok(fs.existsSync(path.join(paperDir, 'main.tex')))

    // Ensure default platform list loader remains clean
    assert.equal((await loadPlatformConfigs({ storage: { get: async () => null } } as never)).length, 1)
    await saveProjectBindingUrl({ storage: { get: async () => ({}), set: async () => {} } } as never, paperDir, '')
  } finally {
    await worker.deactivate()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('migrates legacy v0.2 worktree review progress into OS cache and aligns shifted comments with baseCommit anchors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-migrate-comments-'))
  const repo = path.join(root, 'mig_paper')
  const wt = path.join(root, 'mig_paper-wt-R1')
  const testCache = path.join(root, '__cache__')
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = testCache
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  try {
    fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'review_history'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, 'source', 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        'Line three baseline equation $r$.',
        'Line four unchanged.',
        '\\end{document}',
        ''
      ].join('\n'),
      'utf8'
    )
    // Base commit comments.json has exact pre-revision line 3 anchor
    fs.writeFileSync(
      path.join(repo, 'review_history', 'comments.json'),
      JSON.stringify({
        c1: {
          resolved: false,
          anchor: { file: 'main.tex', line_start: 3, line_end: 3, col_start: 29, col_end: 32, text: '$r$' },
          messages: [{ content: 'Use 2D R instead of r', timestamp: 1000, user: { first_name: 'Reviewer' } }]
        }
      }),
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
        'Line three revised equation $R$.',
        'Line four unchanged.',
        '\\end{document}',
        ''
      ].join('\n'),
      'utf8'
    )
    execFileSync('git', ['-C', wt, 'add', '-A'])
    execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'R1 edit'])

    // Simulate upstream sync advancing main with shifted line numbers + empty anchor text + new reply
    fs.writeFileSync(
      path.join(repo, 'review_history', 'comments.json'),
      JSON.stringify({
        c1: {
          resolved: false,
          anchor: { file: 'main.tex', line_start: 5, line_end: 5, col_start: 1, col_end: 1, text: '' },
          messages: [
            { content: 'Use 2D R instead of r', timestamp: 1000, user: { first_name: 'Reviewer' } },
            { content: 'Looks good now', timestamp: 2000, user: { first_name: 'Author' } }
          ]
        }
      }),
      'utf8'
    )

    // Seed a legacy v0.2 review JSON directly inside worktree with an accepted hunk & saved chatId
    fs.writeFileSync(
      path.join(wt, 'R1.1.revise-review.json'),
      JSON.stringify({
        schemaVersion: 1,
        worktreePath: wt,
        repoRoot: repo,
        revisionsDir: '',
        paperSlug: 'mig_paper',
        round: 'R1',
        iterationTag: 'R1.1',
        branch: 'revise/R1',
        baseCommit: baseSha,
        headCommit: 'HEAD',
        mainTex: 'source/main.tex',
        cleanPdfPath: null,
        diffPdfPath: null,
        changelogPath: null,
        generatedAt: 1,
        hunks: [
          {
            hunkId: 'H01',
            file: 'source/main.tex',
            oldStart: 3,
            oldLines: 1,
            newStart: 3,
            newLines: 1,
            oldText: 'Line three baseline equation $r$.',
            newText: 'Line three revised equation $R$.',
            contextBefore: '\\begin{document}',
            contextAfter: 'Line four unchanged.',
            wordDiff: [],
            status: 'accepted',
            feedbackItems: [],
            needsDecision: false,
            draftComment: '',
            botChatId: 'chat-legacy-123'
          }
        ],
        unmatchedDecisions: [],
        verifyWithAdvisor: []
      }),
      'utf8'
    )

    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
      results: { 'workspace.list': { workspaces: [], truncated: false } },
      settings: { language: 'en', runnerMode: 'auto', maxConcurrency: 3 }
    })
    const worker = await mountWorker(main, { host })
    try {
      const opened = await worker.request('studio.openReview', { worktreePath: wt })
      assert.ok(opened.reviewFilePath.startsWith(testCache))
      assert.equal(opened.document.hunks.length, 1)
      // Migrated accepted status + botChatId preserved seamlessly
      assert.equal(opened.document.hunks[0].status, 'accepted')
      assert.equal(opened.document.hunks[0].botChatId, 'chat-legacy-123')

      // Comments use baseCommit anchor (matches H01 on line 3!) AND latest replies (2 messages!)
      const cRes = await worker.request('studio.getComments', { worktreePath: wt })
      assert.equal(cRes.ok, true)
      assert.equal(cRes.comments.length, 1)
      assert.equal(cRes.comments[0].hunkId, 'H01')
      assert.equal(cRes.comments[0].lineStart, 3)
      assert.equal(cRes.comments[0].messages.length, 2)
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
