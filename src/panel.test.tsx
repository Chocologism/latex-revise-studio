import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const mockDoctor = {
  checkedAt: 1,
  resolvedAiEngine: 'orca-bot',
  availableBotsCount: 1,
  hasPymupdf: false,
  items: [{ id: 'git', label: 'Git', ok: true, detail: 'git 2.47' }]
}

const mockCache = {
  cacheDir: '/tmp/lrs-cache',
  totalBytes: 1024,
  repoCount: 1,
  fileCount: 2
}

test('renders discovered worktree and opens wide-screen review editor', async () => {
  let openCalledWith = ''
  const host = mockHost({
    requests: {
      'studio.discover': {
        worktrees: [
          {
            worktreePath: '/tmp/demo_paper-wt-R1',
            workspaceId: 'ws-1',
            paperSlug: 'demo_paper',
            round: 'R1',
            iterationTag: 'R1',
            branch: 'revise/R1',
            revisionsDir: null,
            reviewFilePath: '/tmp/lrs-cache/sessions/demo_paper__R1__abcd1234.revise-review.json',
            totalHunks: 5,
            acceptedHunks: 2,
            revertedHunks: 0,
            needsDecisionCount: 1,
            runningJobs: 1,
            readyProposals: 1,
            cleanPdfPath: '/tmp/lrs-cache/clean.pdf',
            diffPdfPath: '/tmp/lrs-cache/diff.pdf'
          }
        ],
        repos: [],
        jobs: [],
        boundFolders: [],
        nonGitFolders: [],
        bots: [{ id: 'bot-1', name: 'Revision Bot' }],
        settings: {
          language: 'en',
          botNameOrId: '',
          runnerMode: 'auto',
          resolvedAiEngine: 'orca-bot',
          maxConcurrency: 3,
          latexEngine: 'auto'
        }
      },
      'studio.envDoctor': mockDoctor,
      'studio.cacheInfo': mockCache,
      'studio.openReview': (input: { worktreePath: string }) => {
        openCalledWith = input.worktreePath
        return {
          opened: true,
          reviewFilePath: '/tmp/lrs-cache/sessions/demo_paper__R1__abcd1234.revise-review.json',
          document: {
            schemaVersion: 1,
            worktreePath: input.worktreePath,
            revisionsDir: '',
            paperSlug: 'demo_paper',
            round: 'R1',
            iterationTag: 'R1',
            branch: 'revise/R1',
            baseCommit: '1111111',
            headCommit: '2222222',
            mainTex: 'source/main.tex',
            cleanPdfPath: null,
            diffPdfPath: null,
            changelogPath: null,
            generatedAt: 1,
            hunks: [],
            unmatchedDecisions: [],
            verifyWithAdvisor: []
          }
        }
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /demo_paper/ }))
  assert.ok(panel.find({ role: 'button', text: /Open Wide Studio/ }))

  await panel.press({ role: 'button', text: /Open Wide Studio/ })
  assert.equal(openCalledWith, '/tmp/demo_paper-wt-R1')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('collapses multiple worktrees of the same paper into one clean primary entry and hides Orca scratch worktrees', async () => {
  let openCalledWith = ''
  const host = mockHost({
    requests: {
      'studio.discover': {
        worktrees: [],
        repos: [
          {
            repoRoot: '/tmp/sample_paper',
            paperSlug: 'sample_paper',
            defaultBranch: 'main',
            revisionsDir: null,
            mainTex: 'source/main.tex',
            remoteProjectUrl: 'https://www.overleaf.com/project/1234567890abcdef12345678',
            remotePlatform: 'Overleaf',
            branches: [
              {
                name: 'main',
                ref: 'refs/heads/main',
                isDefault: true,
                isCurrent: false,
                headCommit: '1111111',
                worktreePath: '/tmp/sample_paper',
                workspaceId: 'ws-main',
                isMainWorktree: true,
                isDirty: false,
                totalHunks: 30
              },
              {
                name: 'revise/R1',
                ref: 'refs/heads/revise/R1',
                isDefault: false,
                isCurrent: true,
                headCommit: '2222222',
                worktreePath: '/tmp/sample_paper-wt-R1',
                workspaceId: 'ws-r1',
                isMainWorktree: false,
                isDirty: true,
                dirtyCount: 4,
                reviewFilePath: '/tmp/lrs-cache/sessions/sample_paper__R1.revise-review.json',
                totalHunks: 2,
                acceptedHunks: 1,
                runningJobs: 1
              },
              {
                name: 'agent/image-cleanup',
                ref: 'refs/heads/agent/image-cleanup',
                isDefault: false,
                isCurrent: false,
                headCommit: '1111111',
                worktreePath: '/Users/tester/orca/workspaces/sample_paper/image-cleanup',
                workspaceId: 'ws-scratch',
                isMainWorktree: false,
                isDirty: false,
                totalHunks: 12
              }
            ]
          }
        ],
        jobs: [],
        boundFolders: [],
        nonGitFolders: [],
        bots: [],
        settings: {
          language: 'zh-CN',
          botNameOrId: '',
          runnerMode: 'auto',
          resolvedAiEngine: 'orca-bot',
          maxConcurrency: 3,
          latexEngine: 'auto'
        }
      },
      'studio.envDoctor': mockDoctor,
      'studio.cacheInfo': mockCache,
      'studio.openReview': (input: { worktreePath: string }) => {
        openCalledWith = input.worktreePath
        return {
          opened: true,
          reviewFilePath: '/tmp/lrs-cache/sessions/sample_paper__R1.revise-review.json',
          document: {
            schemaVersion: 1,
            worktreePath: input.worktreePath,
            revisionsDir: '',
            paperSlug: 'sample_paper',
            round: 'R1',
            iterationTag: 'R1',
            branch: 'revise/R1',
            baseCommit: '1111111',
            headCommit: '2222222',
            mainTex: 'source/main.tex',
            cleanPdfPath: null,
            diffPdfPath: null,
            changelogPath: null,
            generatedAt: 1,
            hunks: [],
            unmatchedDecisions: [],
            verifyWithAdvisor: []
          }
        }
      }
    }
  })

  panel = await mount(panelModule, { host })
  // Top list picks the active `revise/R1` worktree automatically and hides `orca/workspaces` scratch branch & uncommitted debt badge
  assert.ok(panel.find({ text: /☁️ Overleaf/ }))
  assert.equal(panel.findAll({ text: /image-cleanup/ }).length, 0)
  assert.equal(panel.findAll({ text: /未提交/ }).length, 0)

  await panel.press({ role: 'button', text: /打开宽屏审阅台/ })
  assert.equal(openCalledWith, '/tmp/sample_paper-wt-R1')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
