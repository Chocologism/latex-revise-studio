import { defineCheck } from 'orca/testing'

const mockDoctor = {
  checkedAt: 1797320000000,
  resolvedAiEngine: 'orca-bot',
  availableBotsCount: 1,
  hasPymupdf: false,
  items: [
    { id: 'git', label: 'Git', ok: true, detail: 'git version 2.47.0' },
    { id: 'latexmk', label: 'latexmk (TeX Live / MacTeX)', ok: true, optional: true, detail: 'Latexmk 4.85' },
    { id: 'latexdiff', label: 'latexdiff', ok: true, optional: true, detail: 'latexdiff 1.3.4' },
    { id: 'ai', label: 'AI Refinement Engine', ok: true, optional: true, detail: 'Orca Bot (1)' },
    { id: 'python3', label: 'Python 3 (Cloud Sync)', ok: true, optional: true, detail: 'Python 3.12' },
    { id: 'pymupdf', label: 'PyMuPDF (SyncTeX Accelerator)', ok: false, optional: true, detail: 'Optional (PDF.js fallback active)', installHint: 'python3 -m pip install pymupdf' }
  ]
}

const mockCache = {
  cacheDir: '/tmp/lrs-cache',
  totalBytes: 2457600,
  repoCount: 1,
  fileCount: 6
}

export default defineCheck({
  empty: {
    requests: {
      'studio.discover': {
        worktrees: [],
        repos: [],
        jobs: [],
        boundFolders: [],
        nonGitFolders: [],
        bots: [],
        settings: {
          language: 'auto',
          botNameOrId: '',
          runnerMode: 'auto',
          resolvedAiEngine: 'none',
          maxConcurrency: 3,
          latexEngine: 'auto'
        }
      },
      'studio.envDoctor': mockDoctor,
      'studio.cacheInfo': mockCache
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
            iterationTag: 'R1',
            branch: 'revise/R1',
            revisionsDir: null,
            reviewFilePath: '/tmp/lrs-cache/sessions/demo_paper__R1__abcd1234.revise-review.json',
            totalHunks: 14,
            acceptedHunks: 6,
            revertedHunks: 1,
            needsDecisionCount: 2,
            runningJobs: 1,
            readyProposals: 2,
            cleanPdfPath: '/tmp/lrs-cache/clean.pdf',
            diffPdfPath: '/tmp/lrs-cache/diff.pdf'
          }
        ],
        jobs: [
          {
            jobId: 'job_1',
            worktreePath: '/tmp/demo_paper-wt-R1',
            hunkId: 'H03',
            file: 'source/main.tex',
            comment: 'Tighten the physical interpretation sentence',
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
            comment: 'Restore slope measurement from Methods',
            runner: 'orca-bot',
            structuralMode: false,
            status: 'ready',
            createdAt: 1797319900000,
            finishedAt: 1797319940000,
            proposal: {
              jobId: 'job_2',
              hunkId: 'H07',
              comment: 'Restore slope measurement from Methods',
              runner: 'orca-bot',
              structuralMode: false,
              proposedText: 'Revised Methods paragraph.',
              rationale: 'Restored slope measurement consistent with Methods.',
              warnings: [],
              createdAt: 1797319900000
            }
          }
        ],
        boundFolders: [],
        nonGitFolders: [],
        bots: [{ id: 'bot-1', name: 'Revision Bot' }],
        settings: {
          language: 'auto',
          botNameOrId: '',
          runnerMode: 'auto',
          resolvedAiEngine: 'orca-bot',
          maxConcurrency: 3,
          latexEngine: 'auto'
        }
      },
      'studio.envDoctor': mockDoctor,
      'studio.cacheInfo': mockCache
    }
  }
})
