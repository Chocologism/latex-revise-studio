import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseLatexProjectUrl } from './latex-platform-sync'
import { resolvePythonBin } from './pdf-bridge'
import * as main from '../worker'

function createZipBuffer(files: Record<string, Buffer | string>): Buffer {
  const py = resolvePythonBin()
  const payload = Object.fromEntries(
    Object.entries(files).map(([k, v]) => [k, Buffer.isBuffer(v) ? v.toString('base64') : Buffer.from(v, 'utf8').toString('base64')])
  )
  const b64 = execFileSync(
    py,
    [
      '-c',
      `import base64, io, json, sys, zipfile
items = json.loads(sys.stdin.read())
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
    for name, val in items.items():
        zf.writestr(name, base64.b64decode(val))
sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))`
    ],
    { input: JSON.stringify(payload), encoding: 'utf8' }
  )
  return Buffer.from(b64, 'base64')
}

test('parseLatexProjectUrl recognizes Overleaf and arbitrary self-hosted Overleaf CE instances', () => {
  const ol = parseLatexProjectUrl('https://www.overleaf.com/project/67b1234567890abcdef88888')
  assert.equal(ol?.platformKind, 'overleaf')
  assert.equal(ol?.platformId, 'overleaf')
  assert.equal(ol?.platformLabel, 'Overleaf')

  const custom1 = parseLatexProjectUrl('https://latex.example.edu/project/65f1234567890abcdef12345')
  assert.equal(custom1?.platformKind, 'custom')
  assert.equal(custom1?.platformLabel, 'latex.example.edu')
  assert.equal(custom1?.platformId, 'custom-latex.example.edu')
  assert.equal(custom1?.projectId, '65f1234567890abcdef12345')

  const custom2 = parseLatexProjectUrl('https://overleaf.lab.org:8443/project/66a1234567890abcdef99999?tab=editor')
  assert.equal(custom2?.platformKind, 'custom')
  assert.equal(custom2?.baseUrl, 'https://overleaf.lab.org:8443')

  assert.equal(parseLatexProjectUrl('https://example.com/not-a-project'), null)
})

test('local Git closeout commits cleanly (excluding review json) and merges safely into main', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-closeout-test-'))
  const repo = path.join(root, 'close_paper')
  const wt = path.join(root, 'close_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nV1.\n\\end{document}\n', 'utf8')

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nV2 reviewed.\n\\end{document}\n', 'utf8')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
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
    await worker.request('studio.openReview', { worktreePath: wt })
    const cRes = await worker.request('studio.gitCommitWorktree', {
      worktreePath: wt,
      message: 'Review closeout R1'
    })
    assert.equal(cRes.ok, true)
    assert.ok(cRes.commit)

    // Review JSON must NOT be committed into git
    const committedFiles = execFileSync('git', ['-C', wt, 'show', '--name-only', '--pretty=format:', 'HEAD'], {
      encoding: 'utf8'
    })
    assert.ok(committedFiles.includes('source/main.tex'))
    assert.ok(!committedFiles.includes('.revise-review.json'))

    const mRes = await worker.request('studio.gitMergeToMain', { worktreePath: wt })
    assert.equal(mRes.ok, true)
    assert.ok(fs.readFileSync(path.join(repo, 'source', 'main.tex'), 'utf8').includes('V2 reviewed.'))
  } finally {
    await worker.deactivate()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('multi-platform sync preflight blocks on upstream collaborator edits and incrementally uploads text + image when clean', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-sync-e2e-'))
  const repo = path.join(root, 'sync_paper')
  const wt = path.join(root, 'sync_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
  const baseTex = '\\documentclass{article}\n\\begin{document}\nBase text.\n\\end{document}\n'
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  // Local worktree modifies main.tex and adds an untracked new figure under source/figs/new.png
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), '\\documentclass{article}\n\\begin{document}\nLocal revised text.\n\\end{document}\n', 'utf8')
  fs.mkdirSync(path.join(wt, 'source', 'figs'), { recursive: true })
  const figBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )
  fs.writeFileSync(path.join(wt, 'source', 'figs', 'new.png'), figBytes)

  // Local cookie file with strict 0600 permissions
  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=test-session-token-123\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '65f1234567890abcdef00001'
  let remoteZip = createZipBuffer({ 'main.tex': baseTex })
  const createdFolders: string[] = []
  const uploadedFiles: { folderId: string; filename: string; csrf: string; cookie: string; bytes: number }[] = []

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const cookie = String(req.headers.cookie || '')
    if (!cookie.includes('overleaf.sid=test-session-token-123')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden')
      return
    }

    if (req.method === 'GET' && url.pathname === `/project/${projectId}`) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<html><head><meta name="ol-csrfToken" content="csrf-secret-xyz"></head><body></body></html>`)
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${projectId}/entities`) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          project_id: projectId,
          rootFolder: [{ _id: 'root00000000000000000001', docs: [{ _id: 'doc1', name: 'main.tex' }], fileRefs: [], folders: [] }]
        })
      )
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${projectId}/download/zip`) {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      res.end(remoteZip)
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${projectId}/threads`) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
      return
    }
    if (req.method === 'POST' && url.pathname === `/project/${projectId}/folder`) {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string }
        createdFolders.push(body.name)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ _id: `fld_${body.name}` }))
      })
      return
    }
    if (req.method === 'POST' && url.pathname === `/project/${projectId}/upload`) {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const buf = Buffer.concat(chunks)
        uploadedFiles.push({
          folderId: url.searchParams.get('folder_id') || '',
          filename: url.searchParams.get('qqfilename') || '',
          csrf: String(req.headers['x-csrf-token'] || ''),
          cookie,
          bytes: buf.length
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
      })
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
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
    await worker.request('studio.openReview', { worktreePath: wt })

    // Bind mock Overleaf URL + platform cookie file
    const saved = await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-ol',
        kind: 'custom',
        label: 'Mock Overleaf',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.binding?.cookieConfigured, true)

    // Case 1: Remote is clean -> preflight passes with exact incremental action list (main.tex + figs/new.png)
    const preOk = await worker.request('studio.remoteSyncPreflight', { worktreePath: wt })
    assert.equal(preOk.ok, true)
    assert.equal(preOk.blocked, false)
    assert.equal(preOk.pulledFresh, true)
    assert.deepEqual(
      preOk.actions.map((a) => `${a.action}:${a.remotePath}`).sort(),
      ['add:figs/new.png', 'update:main.tex']
    )

    // Push selected files -> verifies folder creation, CSRF token, and incremental upload
    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex', 'source/figs/new.png'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.pushedCount, 2)
    assert.deepEqual(createdFolders, ['figs'])
    assert.equal(uploadedFiles.length, 2)
    assert.ok(uploadedFiles.every((u) => u.csrf === 'csrf-secret-xyz'))
    assert.ok(uploadedFiles.some((u) => u.filename === 'new.png' && u.folderId === 'fld_figs'))

    // Case 2: Collaborator edits online -> preflight MUST block to prevent silent overwrite!
    remoteZip = createZipBuffer({
      'main.tex': '\\documentclass{article}\n\\begin{document}\nAdvisor edited online!\n\\end{document}\n'
    })
    const preBlocked = await worker.request('studio.remoteSyncPreflight', { worktreePath: wt })
    assert.equal(preBlocked.ok, true)
    assert.equal(preBlocked.blocked, true)
    assert.ok(preBlocked.upstreamChangedFiles.includes('source/main.tex'))

    // Verify cookie never leaked into .revise-review.json
    const reviewJsonFiles = fs.readdirSync(wt).filter((f) => f.endsWith('.revise-review.json'))
    for (const f of reviewJsonFiles) {
      assert.ok(!fs.readFileSync(path.join(wt, f), 'utf8').includes('test-session-token-123'))
    }
  } finally {
    await worker.deactivate()
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
