import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Duplex } from 'node:stream'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../worker'
import {
  alignFullManuscriptParagraphs,
  computeThreeWayDiff,
  computeWordDiffWithMeta,
  foldLatexCommentLines,
  mergeNonConflictingCloudIntoLocal
} from './diff-engine'
import {
  buildLiveThreeWayHunks,
  reconcileThreeWayDocument,
  splitIntoParagraphBlocks
} from './live-three-way'
import { appendProvenanceEntry } from './provenance-ledger'

interface MockOtOp {
  p: number
  d?: string
  i?: string
}

function encodeWsFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const b1 = 0x81
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([b1, payload.length]), payload])
  }
  if (payload.length < 65536) {
    const h = Buffer.alloc(4)
    h[0] = b1
    h[1] = 126
    h.writeUInt16BE(payload.length, 2)
    return Buffer.concat([h, payload])
  }
  const h = Buffer.alloc(10)
  h[0] = b1
  h[1] = 127
  h.writeBigUInt64BE(BigInt(payload.length), 2)
  return Buffer.concat([h, payload])
}

function applyUtf16Ops(docText: string, ops: MockOtOp[]): string {
  let out = docText
  for (const op of ops) {
    const p = op.p
    if (typeof op.d === 'string') {
      const actual = out.slice(p, p + op.d.length)
      if (actual !== op.d) {
        throw new Error(`OT delete mismatch at ${p}: expected ${JSON.stringify(op.d)}, got ${JSON.stringify(actual)}`)
      }
      out = out.slice(0, p) + out.slice(p + op.d.length)
    }
    if (typeof op.i === 'string') {
      out = out.slice(0, p) + op.i + out.slice(p)
    }
  }
  return out
}

function createLiveOverleafMockServer(opts: {
  projectId: string
  cookieToken: string
  initialDocText: string
}) {
  let docText = opts.initialDocText
  let docVersion = 20
  const docId = 'doc_main_001'
  const sockets = new Set<Duplex>()
  const receivedCursorUpdates: Array<{ row: number; column: number; doc_id: string }> = []

  const projectObj = {
    _id: opts.projectId,
    owner: {
      _id: 'user_self_01',
      first_name: 'Local',
      last_name: 'Author',
      email: 'author@example.edu'
    },
    members: [
      {
        _id: 'user_prof_02',
        first_name: 'Prof.',
        last_name: 'Smith',
        email: 'smith@example.edu'
      }
    ],
    rootFolder: [
      {
        _id: 'root_fld_01',
        docs: [{ _id: docId, name: 'main.tex' }],
        fileRefs: [],
        folders: []
      }
    ]
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const cookie = String(req.headers.cookie || '')
    if (!cookie.includes(`overleaf.sid=${opts.cookieToken}`)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${opts.projectId}`) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html><head><meta name="ol-csrfToken" content="csrf-live-001"></head></html>')
      return
    }
    if (req.method === 'GET' && url.pathname === '/socket.io/1/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('live-sid-001:60:60:websocket')
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  const broadcastSio = (msg: string) => {
    const frame = encodeWsFrame(msg)
    for (const sock of sockets) {
      try {
        sock.write(frame)
      } catch {
        // ignore closed socket
      }
    }
  }

  server.on('upgrade', (req, socket) => {
    const wsKey = String(req.headers['sec-websocket-key'] || '')
    const accept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))

    const sendSio = (m: string) => socket.write(encodeWsFrame(m))
    sendSio('1::')
    sendSio(
      `5:::${JSON.stringify({
        name: 'joinProjectResponse',
        args: [{ publicId: opts.projectId, project: projectObj }]
      })}`
    )

    let recvBuf = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk])
      while (recvBuf.length >= 2) {
        const b1 = recvBuf[0]
        const b2 = recvBuf[1]
        const opcode = b1 & 0x0f
        const masked = Boolean(b2 & 0x80)
        let len = b2 & 0x7f
        let offset = 2
        if (len === 126) {
          if (recvBuf.length < 4) return
          len = recvBuf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (recvBuf.length < 10) return
          len = Number(recvBuf.readBigUInt64BE(2))
          offset = 10
        }
        const need = offset + (masked ? 4 : 0) + len
        if (recvBuf.length < need) return
        let payload = recvBuf.subarray(offset + (masked ? 4 : 0), need)
        if (masked) {
          const mask = recvBuf.subarray(offset, offset + 4)
          const unmasked = Buffer.alloc(len)
          for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3]
          payload = unmasked
        }
        recvBuf = recvBuf.subarray(need)
        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode !== 0x1) continue
        const msg = payload.toString('utf8')
        if (msg === '2::') continue

        // Fire-and-forget events without ACK ID (e.g. clientTracking.updatePosition)
        if (msg.startsWith('5:::')) {
          const ev = JSON.parse(msg.slice(4)) as { name: string; args?: unknown[] }
          if (ev.name === 'clientTracking.updatePosition' && ev.args?.[0]) {
            receivedCursorUpdates.push(ev.args[0] as { row: number; column: number; doc_id: string })
          }
          continue
        }

        const m = /^5:(\d+)\+::(.*)$/s.exec(msg)
        if (!m) continue
        const ackId = m[1]
        const ev = JSON.parse(m[2]) as { name: string; args?: unknown[] }

        if (ev.name === 'joinDoc') {
          // Simulate Overleaf 0.9 latin1-wrapped UTF-8 wire lines + comment range
          const latin1Lines = docText
            .split('\n')
            .map((ln) => Buffer.from(ln, 'utf8').toString('latin1'))
          const ranges = {
            comments: [{ id: 'c_online_1', op: { p: 0, c: '\\documentclass{article}', t: 'c_online_1' } }],
            changes: []
          }
          sendSio(`6:::${ackId}+${JSON.stringify([null, latin1Lines, docVersion, [], ranges])}`)
        } else if (ev.name === 'clientTracking.getConnectedUsers') {
          sendSio(
            `6:::${ackId}+${JSON.stringify([
              null,
              [
                {
                  client_id: 'cid_self_browser_00',
                  user_id: 'user_self_01',
                  first_name: 'Local',
                  last_name: 'Author',
                  email: 'author@example.edu',
                  connected: true,
                  client_age: 62.0,
                  cursorData: { doc_id: docId, row: 3, column: 2 },
                  last_updated_at: Date.now()
                },
                {
                  client_id: 'cid_self_01',
                  user_id: 'user_self_01',
                  first_name: 'Local',
                  last_name: 'Author',
                  email: 'author@example.edu',
                  connected: true,
                  client_age: 0.2
                },
                {
                  client_id: 'cid_prof_02',
                  user_id: 'user_prof_02',
                  first_name: 'Prof.',
                  last_name: 'Smith',
                  email: 'smith@example.edu',
                  connected: true,
                  client_age: 145.0,
                  cursorData: { doc_id: docId, row: 5, column: 8 },
                  last_updated_at: Date.now()
                }
              ]
            ])}`
          )
        } else if (ev.name === 'applyOtUpdate') {
          const upd = ev.args?.[1] as { doc: string; v: number; op: MockOtOp[] }
          if (upd.v !== docVersion) {
            sendSio(`6:::${ackId}+${JSON.stringify(['version mismatch'])}`)
            continue
          }
          const baseV = docVersion
          docText = applyUtf16Ops(docText, upd.op)
          docVersion += 1
          sendSio(`6:::${ackId}+[null]`)
          sendSio(`5:::${JSON.stringify({ name: 'otUpdateApplied', args: [{ v: baseV, doc: docId }] })}`)
        } else if (ev.name === 'leaveDoc') {
          sendSio(`6:::${ackId}+[null]`)
        }
      }
    })
  })

  return {
    server,
    getCloudDocText: () => docText,
    getCloudVersion: () => docVersion,
    getReceivedCursors: () => receivedCursorUpdates,
    simulateCollaboratorEdit: (optsEdit: {
      oldSubstring: string
      newSubstring: string
      cursorRow0: number
      cursorCol0: number
    }) => {
      const idx = docText.indexOf(optsEdit.oldSubstring)
      if (idx < 0) throw new Error(`Substring not found in mock cloud doc: ${optsEdit.oldSubstring}`)
      const ops: MockOtOp[] = [
        { p: idx, d: optsEdit.oldSubstring },
        { p: idx, i: optsEdit.newSubstring }
      ]
      const baseV = docVersion
      docText = applyUtf16Ops(docText, ops)
      docVersion += 1
      broadcastSio(
        `5:::${JSON.stringify({
          name: 'clientTracking.clientUpdated',
          args: [
            {
              id: 'cid_prof_02',
              user_id: 'user_prof_02',
              first_name: 'Prof.',
              last_name: 'Smith',
              doc_id: docId,
              row: optsEdit.cursorRow0,
              column: optsEdit.cursorCol0
            }
          ]
        })}`
      )
      broadcastSio(
        `5:::${JSON.stringify({
          name: 'otUpdateApplied',
          args: [
            {
              doc: docId,
              v: baseV,
              op: ops,
              meta: { user_id: 'user_prof_02' }
            }
          ]
        })}`
      )
    },
    closeAll: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }
}

test('v1.0 sentence-level LaTeX word diff aligns 1800-char single-line paragraphs and % comment folding preserves \\% percents', () => {
  const fillerSentences = Array.from(
    { length: 22 },
    (_, i) =>
      `In Fig. ${i + 1}, Smith et al. (2025) measure a halo mass fraction of $f_{${i}} = 99\\% \\times 10^{-2}$ within the effective Einstein radius.`
  )
  const oldPara = [
    'We initially adopt an isotropic Jeans model with constant velocity anisotropy across all radial bins.',
    ...fillerSentences,
    '进一步地，我们在中文批注段落中给出初步动力学约束。'
  ].join(' ')

  const newPara = [
    'We instead adopt an axisymmetric Schwarzschild orbit-superposition model with radially varying anisotropy across all bins.',
    ...fillerSentences,
    '进一步地，我们在修订段落中给出更严格的贝叶斯动力学约束。'
  ].join(' ')

  assert.ok(oldPara.length > 2200)
  const res = computeWordDiffWithMeta(oldPara, newPara)
  assert.equal(res.sentenceAligned, true)

  // Reconstruct old and new texts losslessly from segments
  const recOld = res.segments
    .filter((s) => s.kind !== 'add')
    .map((s) => s.text)
    .join('')
  const recNew = res.segments
    .filter((s) => s.kind !== 'del')
    .map((s) => s.text)
    .join('')
  assert.equal(recOld, oldPara)
  assert.equal(recNew, newPara)

  // Unchanged middle filler sentences must remain 'equal' rather than collapsing into one giant red/green wall
  const equalChars = res.segments
    .filter((s) => s.kind === 'equal')
    .reduce((acc, s) => acc + s.text.length, 0)
  assert.ok(equalChars > oldPara.length * 0.82)

  // Verify % comment folding keeps 99\% and \url{%20} intact while folding pure & inline % comments
  const texWithComments = [
    '  % Old commented-out draft sentence that cluttered code review',
    'We measure $99\\%$ enclosed mass at \\url{https://example.org/data%20set}. % inline note to fold',
    '% Another pure comment line'
  ].join('\n')
  const folded = foldLatexCommentLines(texWithComments)
  assert.equal(folded.foldedCount, 3)
  assert.equal(
    folded.visibleText,
    'We measure $99\\%$ enclosed mass at \\url{https://example.org/data%20set}.'
  )

  const alignedRows = alignFullManuscriptParagraphs(
    '\\section*{Main}\nPara A.\n\nPara B old.\n',
    '\\section*{Main}\nPara A.\n\nPara B new.\n'
  )
  assert.equal(alignedRows.length, 3)
  assert.equal(alignedRows[0].leftText, '\\section*{Main}')
  assert.equal(alignedRows[0].changed, false)
  assert.equal(alignedRows[1].changed, false)
  assert.equal(alignedRows[2].changed, true)
  assert.equal(alignedRows[2].leftStartLine, 4)
})

test('v1.0 three-way paragraph reconciliation auto-absorbs untouched cloud edits while preserving local edits and flagging conflicts', () => {
  const base = [
    '\\section{Introduction}\nParagraph 1 original baseline.\n\n',
    'Paragraph 2 unchanged anchor.\n\n',
    '\\section{Methods}\nParagraph 3 baseline before Bot edit.\n\n',
    '\\section{Results}\nParagraph 4 baseline before concurrent edit.\n'
  ].join('')

  assert.equal(splitIntoParagraphBlocks(base).join(''), base)

  const cloud = base
    .replace('Paragraph 1 original baseline.', 'Paragraph 1 updated live by Prof. Smith in cloud.')
    .replace('Paragraph 4 baseline before concurrent edit.', 'Paragraph 4 cloud version.')

  const local = base
    .replace('Paragraph 3 baseline before Bot edit.', 'Paragraph 3 refined locally by AI Bot.')
    .replace('Paragraph 4 baseline before concurrent edit.', 'Paragraph 4 local version.')

  const preview = reconcileThreeWayDocument({
    baseText: base,
    cloudText: cloud,
    localText: local,
    autoAbsorbUntouched: false
  })
  assert.equal(preview.localModified, false)
  const dirs = preview.regions.map((r) => r.direction)
  assert.ok(dirs.includes('cloud-to-local'))
  assert.ok(dirs.includes('local-to-cloud'))
  assert.ok(dirs.includes('bidirectional-conflict'))

  const absorbed = reconcileThreeWayDocument({
    baseText: base,
    cloudText: cloud,
    localText: local,
    autoAbsorbUntouched: true
  })
  assert.equal(absorbed.localModified, true)
  assert.equal(absorbed.absorbed.length, 1)
  // Cloud edit on Paragraph 1 absorbed cleanly into local draft
  assert.ok(absorbed.nextLocalText.includes('Paragraph 1 updated live by Prof. Smith in cloud.'))
  // Unpushed local Bot edit on Paragraph 3 preserved 100%
  assert.ok(absorbed.nextLocalText.includes('Paragraph 3 refined locally by AI Bot.'))
  // Concurrent conflict on Paragraph 4 NEVER overwrites local text silently
  assert.ok(absorbed.nextLocalText.includes('Paragraph 4 local version.'))
})

test('v1.2 intra-paragraph 3-way diff separates online co-author additions from earlier local edits and merges non-conflicting cloud spans losslessly', () => {
  const base =
    'In order to explain the data, 2D slopes range from $-2.94$ to $-\\infty$. ' +
    'In these four models, 99\\% mass is enclosed within XXX pc. ' +
    'Both sharp truncation and compact size are explained by tidal stripping. ' +
    'Although models have comparable evidence ($\\Delta\\ln\\mathcal{Z} < 3$), they predict different inner distributions.'

  // Local edited earlier based on `base`: updated `-2.94 -> -1.94` and `XXX pc -> 1.9 kpc`, leaving trailing sentence untouched
  const local = base
    .replace('$-2.94$', '$-1.94$')
    .replace(
      'In these four models, 99\\% mass is enclosed within XXX pc.',
      'In the three finite-mass models, 99\\% projected mass is enclosed within $1.9 \\pm 0.1$ kpc.'
    )

  // Collaborator later edited online: changed `the data -> the Einstein ring`, `2D -> logarithmic`, touched the XXX sentence, AND appended brand-new sentences at the end!
  const cloud = base
    .replace('the data', 'the Einstein ring')
    .replace('2D slopes', 'logarithmic slopes')
    .replace(
      'In these four models, 99\\% mass is enclosed within XXX pc.',
      'In these four models, mass within the Einstein radius is XXX, and 99\\% is within XXX pc.'
    )
    .replace(
      'Although models have comparable evidence ($\\Delta\\ln\\mathcal{Z} < 3$), they predict different inner distributions.',
      'For the inner distribution, the models predict distinct features. The BPL model predicts a central image. Although these four models have comparable evidence ($\\Delta\\ln\\mathcal{Z} < 3$), resolved light rules out PM. These features constrain dark matter.'
    )

  const tw = computeThreeWayDiff(base, cloud, local)
  // Lossless byte-for-byte identity for all 3 versions
  assert.equal(tw.segments.map((s) => s.baseText).join(''), base)
  assert.equal(tw.segments.map((s) => s.cloudText).join(''), cloud)
  assert.equal(tw.segments.map((s) => s.localText).join(''), local)

  // Collaborator's new sentences & `Einstein ring` must be classified as `cloud-edit` (NOT local deletions!)
  const cloudOnlyTexts = tw.segments.filter((s) => s.kind === 'cloud-edit').map((s) => s.cloudText).join(' | ')
  assert.ok(cloudOnlyTexts.includes('Einstein ring'))
  assert.ok(cloudOnlyTexts.includes('logarithmic'))
  assert.ok(cloudOnlyTexts.includes('For the inner distribution'))
  assert.ok(cloudOnlyTexts.includes('These features constrain dark matter'))

  // Earlier local `-1.94` edit is `local-edit`, and ONLY the `XXX pc` vs `1.9 kpc` sentence is `conflict`
  const localOnlyTexts = tw.segments.filter((s) => s.kind === 'local-edit').map((s) => s.localText).join(' | ')
  assert.ok(localOnlyTexts.includes('-1.94'))
  assert.equal(tw.stats.trueConflictCount, 1)

  // Partial non-conflicting merge brings in ALL newly written cloud sentences while preserving local `-1.94` and `1.9 \pm 0.1 kpc`!
  const partial = mergeNonConflictingCloudIntoLocal(base, cloud, local)
  assert.ok(partial.absorbedCount >= 3)
  assert.equal(partial.remainingConflicts, 1)
  assert.ok(partial.nextLocalText.includes('Einstein ring'))
  assert.ok(partial.nextLocalText.includes('These features constrain dark matter.'))
  assert.ok(partial.nextLocalText.includes('$-1.94$'))
  assert.ok(partial.nextLocalText.includes('$1.9 \\pm 0.1$ kpc'))
})

test('v1.0 live Overleaf daemon + single-branch studio: tracks collaborator cursors, pushes single hunk via surgical OT, and auto-absorbs incoming cloud edits', async () => {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-v1-live-test-'))
  const root = fs.realpathSync(rawRoot)
  const repo = path.join(root, 'live_paper')
  fs.mkdirSync(repo, { recursive: true })

  const initialTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Intro}',
    'Intro baseline sentence.',
    '',
    '\\section{Observations}',
    'Observations untouched sentence（原始观测描述）.',
    '',
    '\\section{Discussion}',
    'Discussion baseline sentence.',
    '\\end{document}',
    ''
  ].join('\n')

  fs.writeFileSync(path.join(repo, 'main.tex'), initialTex, 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'author@example.edu'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Local Author'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'Initial manuscript'])

  // Local working draft on single-branch `main` has 2 distinct edits (Intro + Discussion), leaving Observations untouched
  const localDraftTex = initialTex
    .replace('Intro baseline sentence.', 'Intro revised locally by Bot (ready to push).')
    .replace('Discussion baseline sentence.', 'Discussion draft still being edited locally (keep unpushed).')
  fs.writeFileSync(path.join(repo, 'main.tex'), localDraftTex, 'utf8')

  const projectId = '6af000000000000000000101'
  const cookieToken = 'secret_live_sid_v1'
  const mockOl = createLiveOverleafMockServer({
    projectId,
    cookieToken,
    initialDocText: initialTex
  })
  await new Promise<void>((resolve) => mockOl.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockOl.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  const prevAbsorbMs = process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_MS
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'
  process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_MS = '220'

  const host = mockHost({
    capabilities: [
      'workspace:read',
      'workspace:write',
      'storage:own',
      'settings:own',
      'secrets:own',
      'notifications:show'
    ],
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-live',
            kind: 'folder',
            name: 'live_paper',
            path: repo,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: {
      runnerMode: 'none'
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: repo })
    assert.equal(opened.document.branch, 'main')
    assert.equal(opened.document.isReadOnly, false)
    assert.equal(opened.document.hunks.length, 2)

    await worker.request('studio.saveSyncConfig', {
      worktreePath: repo,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: `custom-127-0-0-1-${addr.port}`,
        kind: 'custom',
        label: 'Self-Hosted Overleaf',
        baseUrl,
        cookieMode: 'inline',
        inlineCookie: `overleaf.sid=${cookieToken}`
      }
    })

    const liveConn = await worker.request('studio.connectLiveCloud', {
      worktreePath: repo,
      enabled: true
    })
    assert.equal(liveConn.ok, true)
    assert.equal(liveConn.liveCloud?.connected, true)
    assert.equal(liveConn.liveCloud?.autoAbsorbEnabled, false)
    assert.equal(liveConn.document?.isLiveCloudBaseline, true)
    const initialCloudStamp = liveConn.document?.cloudBaselineStamp
    assert.ok(
      initialCloudStamp?.startsWith('live-cloud:'),
      'Expected cloudBaselineStamp on Live Cloud ReviewDocument for Original/Diff PDF freshness tracking'
    )

    // Verify Prof. Smith's live presence and 1-based cursor coordinates (row 5 -> line 6)
    const smith = liveConn.liveCloud?.collaborators.find((c) => c.name === 'Prof. Smith')
    assert.ok(smith, 'Expected Prof. Smith in live collaborators list')
    assert.equal(smith?.file, 'main.tex')
    assert.equal(smith?.row, 6)
    assert.equal(smith?.column, 8)

    // Same-account browser session (`cid_self_browser_00`) is labeled `(网页端)`, while daemon socket `cid_self_01` is excluded
    const selfBrowser = liveConn.liveCloud?.collaborators.find((c) => c.clientId === 'cid_self_browser_00')
    assert.ok(selfBrowser, 'Expected user web-browser tab cursor to remain visible')
    assert.equal(selfBrowser?.name, 'Local Author (网页端)')
    assert.ok(!liveConn.liveCloud?.collaborators.some((c) => c.clientId === 'cid_self_01'))

    // Both local edits are classified as 'local-to-cloud'
    const hunksBeforePush = liveConn.document!.hunks
    assert.equal(hunksBeforePush.length, 2)
    assert.equal(hunksBeforePush[0].liveDirection, 'local-to-cloud')
    assert.equal(hunksBeforePush[1].liveDirection, 'local-to-cloud')

    // 1. Surgical Single-Hunk OT Push: push ONLY H01 (Intro), leaving H02 (Discussion) unpushed!
    const pushRes = await worker.request('studio.pushHunksToCloud', {
      worktreePath: repo,
      hunkIds: [hunksBeforePush[0].hunkId]
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.pushedHunks, 1)

    // Cloud buffer received ONLY H01; Section 3 Discussion in cloud is STILL baseline!
    assert.ok(mockOl.getCloudDocText().includes('Intro revised locally by Bot (ready to push).'))
    assert.ok(mockOl.getCloudDocText().includes('Discussion baseline sentence.'))
    assert.ok(!mockOl.getCloudDocText().includes('keep unpushed'))

    // H01 vanished from pending diff (synced), while H02 remains pending 'local-to-cloud'!
    assert.equal(pushRes.document?.hunks.length, 1)
    assert.ok(pushRes.document?.hunks[0].newText.includes('keep unpushed'))
    assert.equal(pushRes.document?.hunks[0].liveDirection, 'local-to-cloud')

    // 2. Collaborator streams an online edit with CJK text on Section 2 (Observations, untouched locally)
    // Default (`autoAbsorbEnabled === false`): must NOT silently mutate local disk, and MUST surface `cloud-to-local` hunk live!
    mockOl.simulateCollaboratorEdit({
      oldSubstring: 'Observations untouched sentence（原始观测描述）.',
      newSubstring: 'Observations updated live by collaborator（协作者实时补充观测细节）.',
      cursorRow0: 6,
      cursorCol0: 22
    })

    await new Promise((r) => setTimeout(r, 380))
    const diskBeforeSync = fs.readFileSync(path.join(repo, 'main.tex'), 'utf8')
    assert.ok(
      !diskBeforeSync.includes('协作者实时补充观测细节'),
      'Default manual mode must NOT silently overwrite local .tex after idle timeout'
    )
    const refreshedLive = await worker.request('studio.openReview', { worktreePath: repo })
    assert.notEqual(
      refreshedLive.document.cloudBaselineStamp,
      initialCloudStamp,
      'Expected cloudBaselineStamp to advance immediately when collaborator edits cloud manuscript'
    )
    const cloudIncoming = refreshedLive.document.hunks.find((h) => h.liveDirection === 'cloud-to-local')
    assert.ok(cloudIncoming, 'Expected incoming online edit to remain visible as a cloud-to-local diff hunk')
    assert.equal(cloudIncoming?.actorName, 'Prof. Smith')

    // Manual 1-click sync (`studio.absorbCloudHunk`) pulls untouched cloud edit into local disk while preserving local edits
    const manualAbsorb = await worker.request('studio.absorbCloudHunk', {
      worktreePath: repo,
      hunkId: cloudIncoming!.hunkId
    })
    assert.equal(manualAbsorb.ok, true)
    assert.equal(manualAbsorb.absorbedCount, 1)

    // Regression guard: if a collaborator later edits the EXACT paragraph (`Intro revised locally by Bot (ready to push).`)
    // that the user previously pushed/accepted (whose local `newText` is stored as `accepted` in `savedHunkStates`),
    // the new incoming `cloud-to-local` hunk MUST remain `pending` (never inherit stale `accepted` status!).
    mockOl.simulateCollaboratorEdit({
      oldSubstring: 'Intro revised locally by Bot (ready to push).',
      newSubstring: 'Intro further refined online by Prof. Smith after push.',
      cursorRow0: 3,
      cursorCol0: 15
    })
    await new Promise((r) => setTimeout(r, 320))
    const afterCollabOnPushed = await worker.request('studio.openReview', { worktreePath: repo })
    const introCloudEdit = afterCollabOnPushed.document.hunks.find((h) =>
      h.oldText.includes('Intro further refined online by Prof. Smith after push.')
    )
    assert.ok(introCloudEdit, 'Expected new cloud-to-local hunk on previously pushed paragraph')
    assert.equal(introCloudEdit?.liveDirection, 'cloud-to-local')
    assert.equal(
      introCloudEdit?.status,
      'pending',
      'Incoming cloud edit on a previously accepted/pushed paragraph must NEVER inherit status=accepted'
    )
    const absorbIntro = await worker.request('studio.absorbCloudHunk', {
      worktreePath: repo,
      hunkId: introCloudEdit!.hunkId
    })
    assert.equal(absorbIntro.ok, true)

    // Also verify opt-in auto-absorb toggle (`autoAbsorb: true`) works when explicitly enabled
    const enableAuto = await worker.request('studio.connectLiveCloud', {
      worktreePath: repo,
      enabled: true,
      autoAbsorb: true
    })
    assert.equal(enableAuto.liveCloud?.autoAbsorbEnabled, true)

    mockOl.simulateCollaboratorEdit({
      oldSubstring: 'Observations updated live by collaborator（协作者实时补充观测细节）.',
      newSubstring: 'Observations updated live v2 by collaborator（协作者实时补充观测细节二版）.',
      cursorRow0: 6,
      cursorCol0: 25
    })

    const deadline = Date.now() + 4_000
    let diskText = ''
    while (Date.now() < deadline) {
      diskText = fs.readFileSync(path.join(repo, 'main.tex'), 'utf8')
      if (diskText.includes('协作者实时补充观测细节二版')) break
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.ok(
      diskText.includes('Observations updated live v2 by collaborator（协作者实时补充观测细节二版）.'),
      'Expected opt-in auto-absorb mode to patch untouched local paragraph after idle window'
    )
    // Unpushed local edit in Discussion must still be 100% intact on disk!
    assert.ok(diskText.includes('Discussion draft still being edited locally (keep unpushed).'))

    // 3. Full Dual-Column Compare & fire-and-forget local cursor broadcast
    const fullCmp = await worker.request('studio.getFullManuscriptCompare', {
      worktreePath: repo,
      file: 'main.tex'
    })
    assert.equal(fullCmp.ok, true)
    assert.equal(fullCmp.isLiveCloud, true)
    assert.ok(fullCmp.leftText.includes('协作者实时补充观测细节'))
    assert.ok(fullCmp.rightText.includes('keep unpushed'))
    assert.ok(fullCmp.recentCloudEdits.some((e) => e.actorName === 'Prof. Smith'))

    await worker.request('studio.updateLocalCursor', {
      worktreePath: repo,
      file: 'main.tex',
      row: 10,
      column: 4
    })
    const cursorDeadline = Date.now() + 2_000
    while (
      Date.now() < cursorDeadline &&
      !mockOl.getReceivedCursors().some((c) => c.row === 9 && c.column === 4)
    ) {
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.ok(mockOl.getReceivedCursors().some((c) => c.row === 9 && c.column === 4))

    // 4. Linear Milestone M -> M+1 historical stepping & 4-actor provenance on single-branch `main`
    const cp1 = await worker.request('studio.checkpointPass', {
      worktreePath: repo,
      label: '首轮整合里程碑'
    })
    assert.equal(cp1.ok, true)
    assert.equal(cp1.checkpoint?.passNumber, 1)

    // Make a second milestone edit attributed to AI Bot + manual edit
    // Also edit the Observations paragraph (which Prof. Smith edited earlier!) locally to verify a
    // `local-to-cloud` hunk NEVER misattributes a local edit to `cloud-collaborator` (`Prof. Smith`)!
    const afterM1Tex = diskText
      .replace(
        'Observations updated live v2 by collaborator（协作者实时补充观测细节二版）.',
        'Observations updated live v2 by collaborator, with local abbreviation cleanup.'
      )
      .replace(
        'Discussion draft still being edited locally (keep unpushed).',
        'Discussion finalized in Milestone 2 by AI Bot.'
      )
    fs.writeFileSync(path.join(repo, 'main.tex'), afterM1Tex, 'utf8')

    const localOnPrevCloud = await worker.request('studio.openReview', { worktreePath: repo })
    const obsLocalHunk = localOnPrevCloud.document.hunks.find((h) =>
      h.newText.includes('with local abbreviation cleanup.')
    )
    assert.ok(obsLocalHunk, 'Expected local-to-cloud hunk on locally edited Observations paragraph')
    assert.equal(obsLocalHunk?.liveDirection, 'local-to-cloud')
    assert.notEqual(
      obsLocalHunk?.actorKind,
      'cloud-collaborator',
      'A local-to-cloud edit must NEVER be attributed to an earlier cloud-collaborator provenance entry'
    )
    appendProvenanceEntry(repo, {
      file: 'main.tex',
      actorKind: 'ai-bot',
      actorName: 'Revision Bot',
      summary: 'Polish discussion paragraph',
      oldSnippet: 'Discussion draft still being edited locally (keep unpushed).',
      newSnippet: 'Discussion finalized in Milestone 2 by AI Bot.',
      lineHint: 10
    })

    const cp2 = await worker.request('studio.checkpointPass', {
      worktreePath: repo,
      label: '第二轮定稿里程碑'
    })
    assert.equal(cp2.ok, true)
    assert.equal(cp2.checkpoint?.passNumber, 2)

    // Inspect M1 -> M2 (`Left = M1, Right = M2`)
    const step12 = await worker.request('studio.switchComparison', {
      worktreePath: repo,
      baseMode: 'custom',
      customBaseRef: cp1.checkpoint!.tag,
      customTargetRef: cp2.checkpoint!.tag
    })
    assert.equal(step12.ok, true)
    assert.equal(step12.document?.isReadOnly, true)
    assert.equal(step12.document?.hunks.length, 2)
    const discM2Hunk = step12.document?.hunks.find((h) =>
      h.newText.includes('Discussion finalized in Milestone 2')
    )
    assert.equal(discM2Hunk?.actorKind, 'ai-bot')
    assert.equal(discM2Hunk?.actorName, 'Revision Bot')
    const m2Meta = step12.document?.checkpoints?.find((c) => c.passNumber === 2)
    assert.ok(m2Meta?.actorsSummary?.some((a) => a.actorName === 'Revision Bot'))

    // 5. Offline Cloud Snapshot Guarantee: when Live Socket.IO disconnects (network loss / pause),
    // cloud-bound projects lock onto the persisted cloud snapshot instead of regressing to legacy Git merge-base!
    const backLive = await worker.request('studio.switchComparison', {
      worktreePath: repo,
      baseMode: 'merge-base',
      customTargetRef: null
    })
    assert.equal(backLive.ok, true)
    assert.equal(backLive.document?.isLiveCloudBaseline, true)

    const pausedOffline = await worker.request('studio.connectLiveCloud', {
      worktreePath: repo,
      enabled: false
    })
    assert.equal(pausedOffline.ok, true)
    assert.equal(pausedOffline.document?.isLiveCloudBaseline, true)
    assert.equal(pausedOffline.document?.isOfflineCloudSnapshot, true)
    assert.ok(pausedOffline.document?.baseLabel?.startsWith('🟠 云端离线快照'))
    assert.equal(pausedOffline.document?.hunks.length, 2)
    assert.ok(
      pausedOffline.document?.hunks.some((h) =>
        h.newText.includes('Discussion finalized in Milestone 2')
      )
    )

    const offlineFullCmp = await worker.request('studio.getFullManuscriptCompare', {
      worktreePath: repo,
      file: 'main.tex'
    })
    assert.equal(offlineFullCmp.ok, true)
    assert.equal(offlineFullCmp.isLiveCloud, true)
    assert.equal(offlineFullCmp.isOfflineCloudSnapshot, true)
    assert.ok(offlineFullCmp.leftTitle.startsWith('🟠 云端离线快照'))

    const reconnected = await worker.request('studio.connectLiveCloud', {
      worktreePath: repo,
      enabled: true
    })
    assert.equal(reconnected.ok, true)
    assert.equal(reconnected.document?.isLiveCloudBaseline, true)
    assert.equal(reconnected.document?.isOfflineCloudSnapshot, undefined)
    assert.ok(reconnected.document?.baseLabel?.startsWith('🟢 云端实时'))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await mockOl.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    if (prevAbsorbMs === undefined) delete process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_MS
    else process.env.LATEX_REVISE_STUDIO_AUTO_ABSORB_MS = prevAbsorbMs
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pure local EOF BibTeX additions are classified as local-to-cloud even when Overleaf omits trailing EOF newline', () => {
  const entry1 = ['@article{ref1,', '  author = {Author One},', '  year = {2025}', '}'].join('\n')
  const addedLocal = [
    '@article{tulin2018dark,',
    '  title = {Dark matter self-interactions},',
    '  year = {2018}',
    '}',
    '',
    '@article{navarro1997universal,',
    '  title = {A Universal Density Profile},',
    '  year = {1997}',
    '}'
  ].join('\n')

  // POSIX/Git base ends with `\n`, Overleaf ShareJS cloudText has no trailing `\n`, local appends new BibTeX entries
  const baseText = `${entry1}\n`
  const cloudText = entry1
  const localText = `${entry1}\n\n${addedLocal}\n`

  const hunks = buildLiveThreeWayHunks({
    file: 'source/sn-bibliography.bib',
    baseText,
    cloudText,
    localText
  })
  assert.equal(hunks.length, 1)
  assert.equal(hunks[0].liveDirection, 'local-to-cloud')
  assert.equal(hunks[0].rawHunk.oldLines, 0)
  assert.equal(hunks[0].rawHunk.oldText, '')
  assert.ok(hunks[0].rawHunk.newText.includes('@article{tulin2018dark,'))
})

test('surgical ShareJS push handles EOF pure-insertion BibTeX blocks with repeated closing contextBefore', async () => {
  const { execFileSync: runPy } = await import('node:child_process')
  const pyCode = [
    'import sys, os',
    'sys.path.insert(0, os.path.abspath("src/lib"))',
    'import overleaf_live_daemon as d',
    'cloud = "\\n\\n".join([f"@article{{ref{i},\\n  archiveprefix = {{arXiv}}\\n}}" for i in range(1, 6)])',
    'ctx_b = "  archiveprefix = {arXiv}\\n}"',
    'new_txt = "\\n@article{tulin2018dark,\\n  year = {2018}\\n}"',
    'span = d.locate_unique_hunk_span(cloud, "", ctx_b, "", 20)',
    'assert span == (len(cloud), len(cloud)), f"unexpected span: {span} vs {len(cloud)}"',
    's, e = span',
    'patched = cloud[:s] + ("\\n" if (s > 0 and not cloud[:s].endswith("\\n")) else "") + new_txt + cloud[e:]',
    'assert patched.endswith("}\\n\\n@article{tulin2018dark,\\n  year = {2018}\\n}"), repr(patched[-80:])',
    'print("PY_EOF_PUSH_OK")'
  ].join('\n')
  const out = runPy('python3', ['-c', pyCode], { encoding: 'utf8' }).trim()
  assert.equal(out, 'PY_EOF_PUSH_OK')
})
