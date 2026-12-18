import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {
    requests: {
      'studio.discover': {
        worktrees: [],
        jobs: [],
        settings: {
          botNameOrId: 'Revision Bot',
          runnerMode: 'orca-bot',
          maxConcurrency: 3
        }
      }
    }
  },
  activeReview: {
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
            totalHunks: 14,
            acceptedHunks: 6,
            revertedHunks: 1,
            needsDecisionCount: 2,
            runningJobs: 1,
            readyProposals: 2,
            cleanPdfPath: '/tmp/R1.1_clean.pdf',
            diffPdfPath: '/tmp/R1.1_diff.pdf'
          }
        ],
        jobs: [
          {
            jobId: 'job_1',
            worktreePath: '/tmp/demo_paper-wt-R1',
            hunkId: 'H03',
            file: 'source/main.tex',
            comment: '这里物理直觉再精炼一句',
            runner: 'orca-bot',
            structuralMode: false,
            status: 'running',
            createdAt: 1797320000000,
            startedAt: 1797320001000
          },
          {
            jobId: 'job_2',
            worktreePath: '/tmp/demo_paper-wt-R1',
            hunkId: 'H07',
            file: 'source/main.tex',
            comment: '把斜率数值从 Methods 补回来',
            runner: 'orca-bot',
            structuralMode: false,
            status: 'ready',
            createdAt: 1797319900000,
            finishedAt: 1797319940000,
            proposal: {
              jobId: 'job_2',
              hunkId: 'H07',
              comment: '把斜率数值从 Methods 补回来',
              runner: 'orca-bot',
              structuralMode: false,
              proposedText: 'Revised Methods paragraph.',
              rationale: '已按要求在 Methods 补回斜率测量值并保持口径一致。',
              warnings: [],
              createdAt: 1797319940000
            }
          }
        ],
        settings: {
          botNameOrId: 'Revision Bot',
          runnerMode: 'orca-bot',
          maxConcurrency: 3
        }
      }
    }
  }
})
