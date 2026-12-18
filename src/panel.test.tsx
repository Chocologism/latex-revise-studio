import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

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
            iterationTag: 'R1.1',
            branch: 'revise/R1',
            revisionsDir: '/tmp/demo_paper-revisions',
            reviewFilePath: '/tmp/demo_paper-wt-R1/R1.1.revise-review.json',
            totalHunks: 5,
            acceptedHunks: 2,
            revertedHunks: 0,
            needsDecisionCount: 1,
            runningJobs: 1,
            readyProposals: 1,
            cleanPdfPath: '/tmp/R1.1_clean.pdf',
            diffPdfPath: '/tmp/R1.1_diff.pdf'
          }
        ],
        jobs: [],
        settings: {
          botNameOrId: 'Revision Bot',
          runnerMode: 'orca-bot',
          maxConcurrency: 3
        }
      },
      'studio.openReview': (input: { worktreePath: string }) => {
        openCalledWith = input.worktreePath
        return {
          opened: true,
          reviewFilePath: '/tmp/demo_paper-wt-R1/R1.1.revise-review.json',
          document: {
            schemaVersion: 1,
            worktreePath: input.worktreePath,
            revisionsDir: '/tmp/demo_paper-revisions',
            paperSlug: 'demo_paper',
            round: 'R1',
            iterationTag: 'R1.1',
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
  assert.ok(panel.find({ role: 'button', text: /打开审阅台/ }))

  await panel.press({ role: 'button', text: /打开审阅台/ })
  assert.equal(openCalledWith, '/tmp/demo_paper-wt-R1')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
