import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  createAnchoredOrchestrationRun,
  DEFAULT_BOT_WAIT_TIMEOUT_MINUTES,
  ParallelRefinementScheduler,
  resolveBotWaitTimeoutMs,
  type OrcaRunCmd
} from './refinement-runner'

test('createAnchoredOrchestrationRun uses ephemeral terminal anchor on no_active_sender_terminal and always closes it', async () => {
  const calls: string[][] = []
  let closedHandle = ''
  const runCmd: OrcaRunCmd = async (_cmd, args) => {
    calls.push(args)
    if (args[0] === 'orchestration' && args[1] === 'run-create') {
      if (!args.includes('--from')) {
        const err = new Error('Command failed') as Error & { stdout: string }
        err.stdout = JSON.stringify({
          ok: false,
          error: { code: 'no_active_sender_terminal', message: 'Could not determine the calling terminal' }
        })
        throw err
      }
      const fromIdx = args.indexOf('--from')
      assert.equal(args[fromIdx + 1], 'term_ephemeral_1')
      return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_anchored_ok' } }) }
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }) }
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      assert.ok(args.includes('path:/tmp/paper-wt'))
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { terminal: { handle: 'term_ephemeral_1' } }
        })
      }
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      closedHandle = args[args.indexOf('--terminal') + 1]
      return { stdout: JSON.stringify({ ok: true }) }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const res = await createAnchoredOrchestrationRun(runCmd, 'orca', 'Test IMG01', ['/tmp/paper-wt'])
  assert.equal(res.runId, 'run_anchored_ok')
  assert.equal(closedHandle, 'term_ephemeral_1')
})

test('createAnchoredOrchestrationRun falls back to registered local Orca worktree when paper path is unbound and closes anchor even on failure', async () => {
  let closed = false
  const runCmd: OrcaRunCmd = async (_cmd, args) => {
    if (args[0] === 'orchestration' && args[1] === 'run-create') {
      if (!args.includes('--from')) {
        throw new Error('no_active_sender_terminal')
      }
      return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_via_fallback_wt' } }) }
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              { id: 'remote::/srv/x', hostId: 'remote-box', isArchived: false },
              { id: 'repo1::/Users/me/other', hostId: 'local', isArchived: false }
            ]
          }
        })
      }
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      if (args.includes('path:/tmp/unregistered')) {
        throw new Error('selector_not_found')
      }
      assert.ok(args.includes('id:repo1::/Users/me/other'))
      return { stdout: JSON.stringify({ ok: true, result: { terminal: { handle: 'term_fallback_2' } } }) }
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      closed = true
      return { stdout: JSON.stringify({ ok: true }) }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const res = await createAnchoredOrchestrationRun(runCmd, 'orca', 'Test Fallback', ['/tmp/unregistered'])
  assert.equal(res.runId, 'run_via_fallback_wt')
  assert.equal(closed, true)
})

test('resolveBotWaitTimeoutMs supports unlimited (0), custom minutes, and safe default fallback', () => {
  assert.equal(resolveBotWaitTimeoutMs(0), Number.POSITIVE_INFINITY)
  assert.equal(resolveBotWaitTimeoutMs(undefined), DEFAULT_BOT_WAIT_TIMEOUT_MINUTES * 60_000)
  assert.equal(resolveBotWaitTimeoutMs(-5), DEFAULT_BOT_WAIT_TIMEOUT_MINUTES * 60_000)
  assert.equal(resolveBotWaitTimeoutMs(120), 120 * 60_000)
})

test('RefinementScheduler resumes old running job without timeout when set to 0 (unlimited) and recovers late proposals after timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-timeout-test-'))
  const pPath = path.join(tmpDir, 'proposal_IMG01_job_old.json')
  try {
    const logs: string[] = []
    const scheduler = new ParallelRefinementScheduler(
      () => {},
      (m) => logs.push(m)
    )
    const threeHoursAgo = Date.now() - 3 * 60 * 60_000
    scheduler.seedJobs(
      [
        {
          jobId: 'job_old',
          worktreePath: tmpDir,
          hunkId: 'IMG01',
          file: 'source/fig4.pdf',
          comment: 'redraw figure',
          runner: 'orca-bot',
          structuralMode: true,
          kind: 'image',
          status: 'running',
          createdAt: threeHoursAgo,
          startedAt: threeHoursAgo,
          proposalPath: pPath
        }
      ],
      0
    )
    assert.equal(scheduler.getJob('job_old')?.status, 'running')
    assert.ok(logs.some((l) => l.includes('unlimited')))

    // Writing the proposal file onto disk resolves the unlimited watch cleanly
    fs.writeFileSync(
      pPath,
      JSON.stringify({ hunkId: 'IMG01', proposedText: '', rationale: 'Redrawn figure applied', structuralApplied: true }),
      'utf8'
    )
    const recovered = scheduler.reconcileDiskProposals(tmpDir)
    assert.equal(recovered, true)
    assert.equal(scheduler.getJob('job_old')?.status, 'ready')
    assert.equal(scheduler.getJob('job_old')?.proposal?.rationale, 'Redrawn figure applied')
    scheduler.dispose()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
