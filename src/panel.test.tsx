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
