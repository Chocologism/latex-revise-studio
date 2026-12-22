import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { Duplex } from 'node:stream'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseLatexProjectUrl } from './latex-platform-sync'
import { resolvePythonBin } from './pdf-bridge'
import * as main from '../worker'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const BRIDGE_SCRIPT_DIR = THIS_DIR

interface MockOtOp {
  p: number
  d?: string
  i?: string
}

interface MockCommentRange {
  id: string
  p: number
  text: string
}

interface MockOverleafServerOpts {
  projectId: string
  cookieToken: string
  dialect: 'classic-joinProjectResponse' | 'modern-connectionAccepted'
  entitiesFormat?: 'rootFolder' | 'flat-no-ids'
  disableSocketIo?: boolean
  injectCollaboratorOpOnUpdate?: boolean
  latin1WireEncoding?: boolean
  omitOtAck?: boolean
  wrapperFolderName?: string
  extraRootFolders?: Array<{
    _id: string
    name: string
    docs?: Array<{ _id: string; name: string }>
    fileRefs?: Array<{ _id: string; name: string }>
    folders?: unknown[]
  }>
  initialBinaryFiles?: Record<string, Buffer>
  initialDocText: string
  initialDocVersion?: number
  initialComments?: MockCommentRange[]
}

function encodeWsFrame(text: string, opcode = 0x1, fin = true): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const b1 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.from([b1, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = b1
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = b1
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

/** Apply ShareJS OT ops in JS UTF-16 code-unit space + update RangesTracker comments identically to Overleaf. */
function applyMockShareJsUpdate(
  docText: string,
  comments: MockCommentRange[],
  ops: MockOtOp[]
): { nextText: string; nextComments: MockCommentRange[] } {
  let text = docText
  const nextComments = comments.map((c) => ({ ...c }))
  for (const op of ops) {
    const p = op.p
    if (typeof op.d === 'string') {
      const slice = text.slice(p, p + op.d.length)
      if (slice !== op.d) {
        throw new Error(`Delete component does not match at ${p}: expected ${JSON.stringify(op.d)}, got ${JSON.stringify(slice)}`)
      }
      text = text.slice(0, p) + text.slice(p + op.d.length)
      const dlen = op.d.length
      for (const c of nextComments) {
        const s = c.p
        const e = c.p + c.text.length
        const ns = s <= p ? s : s >= p + dlen ? s - dlen : p
        const ne = e <= p ? e : e >= p + dlen ? e - dlen : p
        c.p = ns
        c.text = text.slice(ns, ne)
      }
    }
    if (typeof op.i === 'string') {
      text = text.slice(0, p) + op.i + text.slice(p)
      const ilen = op.i.length
      for (const c of nextComments) {
        const s = c.p
        const e = c.p + c.text.length
        const ns = s >= p ? s + ilen : s
        const ne = e >= p ? e + ilen : e
        c.p = ns
        c.text = text.slice(ns, ne)
      }
    }
  }
  return { nextText: text, nextComments }
}

function createMockOverleafServer(opts: MockOverleafServerOpts) {
  let remoteDocText = opts.initialDocText
  let remoteDocVersion = opts.initialDocVersion ?? 10
  let commentRanges: MockCommentRange[] = (opts.initialComments ?? []).map((c) => ({ ...c }))
  const zipPrefix = opts.wrapperFolderName ? `${opts.wrapperFolderName}/` : ''
  const buildZipEntries = (docText: string): Record<string, Buffer | string> => {
    const entries: Record<string, Buffer | string> = {
      [`${zipPrefix}main.tex`]: docText
    }
    for (const [rel, buf] of Object.entries(opts.initialBinaryFiles ?? {})) {
      entries[`${zipPrefix}${rel}`] = buf
    }
    return entries
  }
  let remoteZip = createZipBuffer(buildZipEntries(remoteDocText))

  const createdFolders: string[] = []
  const uploadedFiles: { folderId: string; filename: string; csrf: string; cookie: string; bytes: number }[] = []
  const appliedOtChunks: { v: number; opCount: number }[] = []
  const sockets = new Set<Duplex>()
  let zipDownloadsCount = 0
  const fileDownloads: string[] = []
  const binaryById = new Map<string, Buffer>()
  const binaryByRel: Record<string, Buffer> = { ...(opts.initialBinaryFiles ?? {}) }

  const innerFileRefs: Array<{ _id: string; name: string; rev: number }> = Object.keys(binaryByRel)
    .filter((k) => k.startsWith('figs/'))
    .map((k, idx) => {
      const id = `f_init_${idx}`
      binaryById.set(id, binaryByRel[k])
      return { _id: id, name: k.slice('figs/'.length), rev: 0 }
    })

  const innerFolders = innerFileRefs.length > 0
    ? [
        {
          _id: 'fld_wrapper_figs',
          name: 'figs',
          docs: [],
          fileRefs: innerFileRefs,
          folders: []
        }
      ]
    : []

  const rootFolderObj = opts.wrapperFolderName
    ? {
        _id: 'root00000000000000000001',
        docs: [],
        fileRefs: [],
        folders: [
          {
            _id: 'fld_wrapper_001',
            name: opts.wrapperFolderName,
            docs: [{ _id: 'doc1', name: 'main.tex' }],
            fileRefs: [],
            folders: innerFolders
          },
          ...(opts.extraRootFolders ?? [])
        ]
      }
    : {
        _id: 'root00000000000000000001',
        docs: [{ _id: 'doc1', name: 'main.tex' }],
        fileRefs: [],
        folders: innerFolders
      }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const cookie = String(req.headers.cookie || '')
    if (!cookie.includes(`overleaf.sid=${opts.cookieToken}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden')
      return
    }

    if (req.method === 'GET' && url.pathname === `/project/${opts.projectId}`) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        `<html><head><meta name="ol-csrfToken" content="csrf-secret-xyz"></head><body><script>window.project = {"rootFolder":[{"_id":"root00000000000000000001"}]};</script></body></html>`
      )
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${opts.projectId}/entities`) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (opts.entitiesFormat === 'flat-no-ids') {
        res.end(JSON.stringify({ project_id: opts.projectId, entities: [{ path: '/main.tex', type: 'doc' }] }))
      } else {
        res.end(JSON.stringify({ project_id: opts.projectId, rootFolder: [rootFolderObj] }))
      }
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${opts.projectId}/download/zip`) {
      zipDownloadsCount += 1
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      res.end(remoteZip)
      return
    }
    const fileMatch = new RegExp(`^/project/${opts.projectId}/file/([^/]+)$`).exec(url.pathname)
    if (req.method === 'GET' && fileMatch) {
      const fid = fileMatch[1]
      const buf = binaryById.get(fid)
      if (!buf) {
        res.writeHead(404)
        res.end('File not found')
        return
      }
      fileDownloads.push(fid)
      res.writeHead(200, { 'Content-Type': 'application/pdf' })
      res.end(buf)
      return
    }
    if (req.method === 'GET' && url.pathname === `/project/${opts.projectId}/threads`) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
      return
    }
    if (req.method === 'GET' && url.pathname === '/socket.io/1/') {
      if (opts.disableSocketIo) {
        res.writeHead(503, { 'Content-Type': 'text/plain' })
        res.end('Socket.IO disabled')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('mock-sid-999:60:60:websocket')
      return
    }
    if (req.method === 'POST' && url.pathname === `/project/${opts.projectId}/folder`) {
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
    if (req.method === 'POST' && url.pathname === `/project/${opts.projectId}/upload`) {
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

  server.on('upgrade', (req, socket) => {
    const cookie = String(req.headers.cookie || '')
    const wsKey = String(req.headers['sec-websocket-key'] || '')
    if (opts.disableSocketIo || !cookie.includes(`overleaf.sid=${opts.cookieToken}`) || !wsKey) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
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

    const sendSio = (msg: string, fragment = false) => {
      if (fragment && msg.length > 16) {
        const mid = Math.floor(msg.length / 2)
        socket.write(encodeWsFrame(msg.slice(0, mid), 0x1, false))
        socket.write(encodeWsFrame(msg.slice(mid), 0x0, true))
      } else {
        socket.write(encodeWsFrame(msg))
      }
    }

    // Send Socket.IO connect + heartbeat + dialect-specific handshake
    sendSio('1::')
    sendSio('2::')
    if (opts.dialect === 'classic-joinProjectResponse') {
      sendSio(
        `5:::${JSON.stringify({
          name: 'joinProjectResponse',
          args: [{ publicId: opts.projectId, project: { _id: opts.projectId, rootFolder: [rootFolderObj] } }]
        })}`,
        true
      )
    } else {
      sendSio(`5:::${JSON.stringify({ name: 'connectionAccepted', args: [null, 'client-1'] })}`)
    }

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
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3]
          payload = unmasked
        }
        recvBuf = recvBuf.subarray(need)

        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode !== 0x1) continue
        const msg = payload.toString('utf8')
        if (msg === '0::') {
          socket.end()
          return
        }
        if (msg === '2::') continue

        const m = /^5:(\d+)\+::(.*)$/s.exec(msg)
        if (!m) continue
        const ackId = m[1]
        const ev = JSON.parse(m[2]) as { name: string; args?: unknown[] }
        if (ev.name === 'joinProject') {
          sendSio(`6:::${ackId}+${JSON.stringify([null, { _id: opts.projectId, rootFolder: [rootFolderObj] }, 'owner', 2])}`)
        } else if (ev.name === 'joinDoc') {
          const rawLines = remoteDocText.split('\n')
          const lines = opts.latin1WireEncoding
            ? rawLines.map((ln) => Buffer.from(ln, 'utf8').toString('latin1'))
            : rawLines
          const ranges = {
            comments: commentRanges.map((c) => ({ id: c.id, op: { p: c.p, c: c.text, t: c.id } })),
            changes: []
          }
          sendSio(`6:::${ackId}+${JSON.stringify([null, lines, remoteDocVersion, [], ranges])}`, true)
        } else if (ev.name === 'applyOtUpdate') {
          const docId = String(ev.args?.[0] ?? '')
          const upd = ev.args?.[1] as { doc: string; v: number; op: MockOtOp[] }
          if (opts.injectCollaboratorOpOnUpdate) {
            if (!opts.omitOtAck) sendSio(`6:::${ackId}+[null]`)
            sendSio(
              `5:::${JSON.stringify({
                name: 'otUpdateApplied',
                args: [{ doc: docId, v: remoteDocVersion, op: [{ p: 0, i: '% collaborator edit\n' }] }]
              })}`
            )
            continue
          }
          if (upd.v !== remoteDocVersion) {
            if (!opts.omitOtAck) sendSio(`6:::${ackId}+${JSON.stringify(['version mismatch'])}`)
            sendSio(`5:::${JSON.stringify({ name: 'otUpdateError', args: ['version mismatch'] })}`)
            continue
          }
          try {
            // Real Overleaf 0.9 sends latin1-wrapped UTF-8 on inbound joinDoc lines,
            // but expects standard UTF-8 Unicode directly on outbound applyOtUpdate ops.
            const res = applyMockShareJsUpdate(remoteDocText, commentRanges, upd.op)
            const appliedBaseV = remoteDocVersion
            remoteDocText = res.nextText
            commentRanges = res.nextComments
            remoteDocVersion += 1
            remoteZip = createZipBuffer(buildZipEntries(remoteDocText))
            appliedOtChunks.push({ v: appliedBaseV, opCount: upd.op.length })
            if (!opts.omitOtAck) sendSio(`6:::${ackId}+[null]`)
            sendSio(`5:::${JSON.stringify({ name: 'otUpdateApplied', args: [{ v: appliedBaseV, doc: docId }] })}`)
          } catch (err) {
            if (!opts.omitOtAck) sendSio(`6:::${ackId}+${JSON.stringify([String(err)])}`)
            sendSio(`5:::${JSON.stringify({ name: 'otUpdateError', args: [String(err)] })}`)
          }
        }
      }
    })
  })

  return {
    server,
    setRemoteZip: (z: Buffer, nextMainTex?: string) => {
      remoteZip = z
      if (typeof nextMainTex === 'string') {
        remoteDocText = nextMainTex
        remoteDocVersion += 1
      }
    },
    setRemoteDoc: (nextText: string) => {
      remoteDocText = nextText
      remoteDocVersion += 1
      remoteZip = createZipBuffer(buildZipEntries(remoteDocText))
    },
    setRemoteBinary: (rel: string, buf: Buffer, nextId?: string) => {
      binaryByRel[rel] = buf
      if (rel.startsWith('figs/')) {
        const name = rel.slice('figs/'.length)
        const id = nextId || `f_upd_${Date.now()}`
        binaryById.set(id, buf)
        const existingRef = innerFileRefs.find((f) => f.name === name)
        if (existingRef) {
          existingRef._id = id
          existingRef.rev += 1
        } else {
          innerFileRefs.push({ _id: id, name, rev: 0 })
        }
      }
      const entries: Record<string, Buffer | string> = { [`${zipPrefix}main.tex`]: remoteDocText }
      for (const [k, v] of Object.entries(binaryByRel)) entries[`${zipPrefix}${k}`] = v
      remoteZip = createZipBuffer(entries)
    },
    getState: () => ({
      remoteDocText,
      remoteDocVersion,
      commentRanges,
      createdFolders,
      uploadedFiles,
      appliedOtChunks,
      zipDownloadsCount,
      fileDownloads
    }),
    closeAll: () => {
      for (const s of sockets) s.destroy()
      server.close()
    }
  }
}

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

test('surgical OT engine handles UTF-16 surrogate pairs, CJK, multi-chunk splits, and preserves comment anchors', () => {
  const py = resolvePythonBin()
  const out = execFileSync(
    py,
    [
      '-c',
      `import json, sys
sys.path.insert(0, sys.argv[1])
import overleaf_sync_bridge as b

# Include ASCII, CJK, and supplementary-plane UTF-16 surrogate pairs (emoji + math bold)
old_lines = [
    r"\\documentclass{article}",
    r"% 🔭 批注基准行（UTF-16 surrogate 𝕏）",
    r"\\begin{document}",
    r"Intro paragraph with untouched anchor alpha-span here.",
]
new_lines = list(old_lines)
# Add 80 lines with localized edits to force multi-chunk splitting
for i in range(80):
    old_lines.append(f"Line {i}: original parameter value_old_{i} in \\\\mathbb{{R}} with 🔭.")
    new_lines.append(f"Line {i}: updated parameter value_new_{i} in \\\\mathbb{{R}} with 🔭." if i % 2 == 0 else old_lines[-1])
old_lines.append("Closing untouched sentence with anchor omega-span and 中文.")
new_lines.append("Closing untouched sentence with anchor omega-span and 中文.")
old_lines.append(r"\\end{document}")
new_lines.append(r"\\end{document}")

old_text = "\\n".join(old_lines) + "\\n"
new_text_crlf = "\\r\\n".join(new_lines) + "\\r\\n"
new_text = "\\n".join(new_lines) + "\\n"

ops = b.compute_surgical_ot_ops(old_text, new_text_crlf)
chunks = b.chunk_ot_ops(ops, max_ops=15, max_bytes=1200)
assert len(chunks) >= 3, f"expected >=3 chunks, got {len(chunks)}"

# Verify chunk-by-chunk sequential replay
cur = old_text
for ch in chunks:
    cur = b.apply_ot_ops_locally(cur, ch)
assert cur == new_text, "chunked replay mismatch"

# Track two comment anchors (before and after all edits) across UTF-16 code units
u16_old = old_text.encode("utf-16-le")
u16_new = new_text.encode("utf-16-le")
def u16_index(haystack, needle):
    idx = haystack.index(needle)
    return b._utf16_len(haystack[:idx])

def xform(pos, comp):
    p = comp["p"]
    if "d" in comp:
        dlen = b._utf16_len(comp["d"])
        return pos if pos <= p else (pos - dlen if pos >= p + dlen else p)
    if "i" in comp:
        ilen = b._utf16_len(comp["i"])
        return pos + ilen if pos >= p else pos
    return pos

anchors = [("alpha-span", "alpha-span"), ("omega-span", "omega-span")]
results = {}
for name, needle in anchors:
    s = u16_index(old_text, needle)
    e = s + b._utf16_len(needle)
    for ch in chunks:
        for comp in ch:
            s = xform(s, comp)
            e = xform(e, comp)
    sliced = u16_new[s*2:e*2].decode("utf-16-le")
    assert sliced == needle, f"anchor {name} drifted: got {sliced!r}"
    results[name] = [s, e]

print(json.dumps({"ops": len(ops), "chunks": len(chunks), "anchors": results}))`,
      BRIDGE_SCRIPT_DIR
    ],
    { encoding: 'utf8' }
  )
  const parsed = JSON.parse(out.trim()) as { ops: number; chunks: number; anchors: Record<string, [number, number]> }
  assert.ok(parsed.ops > 40)
  assert.ok(parsed.chunks >= 3)
  assert.ok(parsed.anchors['alpha-span'][0] > 0)
  assert.ok(parsed.anchors['omega-span'][0] > parsed.anchors['alpha-span'][1])
})

test('multi-platform sync preflight blocks on upstream edits and uses lossless Socket.IO OT for text + HTTP upload for new images', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-sync-e2e-'))
  const repo = path.join(root, 'sync_paper')
  const wt = path.join(root, 'sync_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
  const baseTex =
    '\\documentclass{article}\n' +
    '\\begin{document}\n' +
    '% 🔭 Leading comment anchor untouched.\n' +
    'Base sentence to revise carefully.\n' +
    'Trailing paragraph with 中文 anchor intact.\n' +
    '\\end{document}\n'
  const revisedTex =
    '\\documentclass{article}\n' +
    '\\begin{document}\n' +
    '% 🔭 Leading comment anchor untouched.\n' +
    'Local revised sentence with extra precision and clarity.\n' +
    'Trailing paragraph with 中文 anchor intact.\n' +
    '\\end{document}\n'
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  // Local worktree modifies main.tex and adds an untracked new figure under source/figs/new.png
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), revisedTex, 'utf8')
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
  const anchor1Text = 'Leading comment anchor'
  const anchor2Text = '中文 anchor intact'
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'test-session-token-123',
    dialect: 'classic-joinProjectResponse',
    initialDocText: baseTex,
    initialDocVersion: 42,
    initialComments: [
      { id: 'c1', p: baseTex.indexOf(anchor1Text), text: anchor1Text },
      { id: 'c2', p: baseTex.indexOf(anchor2Text), text: anchor2Text }
    ]
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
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

    // Push selected files -> existing main.tex MUST use lossless OT (NOT /upload), while new.png uses /upload
    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex', 'source/figs/new.png'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.pushedCount, 2)
    assert.equal(pushRes.otDocsCount, 1)
    assert.ok((pushRes.otOpsCount ?? 0) > 0)
    assert.equal(pushRes.preservedCommentsCount, 2)
    assert.equal(pushRes.uploadedCount, 1)

    const st = mockSrv.getState()
    assert.equal(st.remoteDocText, revisedTex)
    assert.equal(st.remoteDocVersion, 43)
    assert.equal(st.appliedOtChunks.length, 1)
    assert.deepEqual(st.createdFolders, ['figs'])
    // Only figs/new.png was uploaded via HTTP /upload; main.tex NEVER touched /upload!
    assert.equal(st.uploadedFiles.length, 1)
    assert.equal(st.uploadedFiles[0].filename, 'new.png')
    assert.equal(st.uploadedFiles[0].folderId, 'fld_figs')
    assert.equal(st.uploadedFiles[0].csrf, 'csrf-secret-xyz')

    // Both online comment anchors survived at their exact shifted UTF-16 offsets!
    const c1 = st.commentRanges.find((c) => c.id === 'c1')!
    const c2 = st.commentRanges.find((c) => c.id === 'c2')!
    assert.equal(c1.text, anchor1Text)
    assert.equal(st.remoteDocText.slice(c1.p, c1.p + c1.text.length), anchor1Text)
    assert.equal(c2.text, anchor2Text)
    assert.equal(st.remoteDocText.slice(c2.p, c2.p + c2.text.length), anchor2Text)
    assert.equal(c2.p, revisedTex.indexOf(anchor2Text))

    // Case 2: Collaborator edits online -> preflight MUST block to prevent silent overwrite!
    const advisorOnlineTex = '\\documentclass{article}\n\\begin{document}\nAdvisor edited online!\n\\end{document}\n'
    mockSrv.setRemoteZip(
      createZipBuffer({
        'main.tex': advisorOnlineTex
      }),
      advisorOnlineTex
    )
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
    mockSrv.closeAll()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('modern Overleaf Dialect B (connectionAccepted -> joinProject) handles multi-chunk OT when /entities omits folder IDs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-sync-dialectb-'))
  const repo = path.join(root, 'modern_paper')
  const wt = path.join(root, 'modern_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })

  const baseLines = ['\\documentclass{article}', '\\begin{document}']
  const revLines = ['\\documentclass{article}', '\\begin{document}']
  for (let i = 0; i < 160; i++) {
    baseLines.push(`Paragraph ${i}: oldval_${i} stays distinct.`)
    revLines.push(i % 2 === 0 ? `Paragraph ${i}: newval_${i} stays distinct.` : `Paragraph ${i}: oldval_${i} stays distinct.`)
  }
  baseLines.push('Final anchor sentence.')
  revLines.push('Final anchor sentence.')
  baseLines.push('\\end{document}')
  revLines.push('\\end{document}')
  const baseTex = baseLines.join('\n') + '\n'
  const revTex = revLines.join('\n') + '\n'

  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), revTex, 'utf8')

  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=dialect-b-token\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '65f1234567890abcdef00002'
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'dialect-b-token',
    dialect: 'modern-connectionAccepted',
    entitiesFormat: 'flat-no-ids',
    initialDocText: baseTex,
    initialDocVersion: 100,
    initialComments: [{ id: 'tail-c', p: baseTex.indexOf('Final anchor sentence.'), text: 'Final anchor sentence.' }]
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-ol-b',
        kind: 'custom',
        label: 'Mock Modern Overleaf',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })
    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.otDocsCount, 1)
    assert.equal(pushRes.uploadedCount, 0)
    assert.equal(pushRes.preservedCommentsCount, 1)

    const st = mockSrv.getState()
    assert.equal(st.remoteDocText, revTex)
    assert.ok(st.appliedOtChunks.length >= 2, `expected multi-chunk OT, got ${st.appliedOtChunks.length}`)
    assert.equal(st.remoteDocVersion, 100 + st.appliedOtChunks.length)
    assert.equal(st.uploadedFiles.length, 0)
    assert.equal(st.commentRanges[0].text, 'Final anchor sentence.')
    assert.equal(st.commentRanges[0].p, revTex.indexOf('Final anchor sentence.'))
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('lossless OT push fails closed without destructive /upload fallback on Socket.IO failure or concurrent collaborator edit', async () => {
  for (const mode of ['ws-disabled', 'concurrent-collab'] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `lrs-sync-failclosed-${mode}-`))
    const repo = path.join(root, 'safe_paper')
    const wt = path.join(root, 'safe_paper-wt-R1')
    fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
    const baseTex = '\\documentclass{article}\n\\begin{document}\nOriginal text.\n\\end{document}\n'
    const revTex = '\\documentclass{article}\n\\begin{document}\nEdited text.\n\\end{document}\n'
    fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')

    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
    fs.writeFileSync(path.join(wt, 'source', 'main.tex'), revTex, 'utf8')

    const cookiePath = path.join(root, 'mock.cookie')
    fs.writeFileSync(cookiePath, 'overleaf.sid=fail-closed-token\n', { mode: 0o600 })
    fs.chmodSync(cookiePath, 0o600)

    const projectId = '65f1234567890abcdef00003'
    const mockSrv = createMockOverleafServer({
      projectId,
      cookieToken: 'fail-closed-token',
      dialect: 'classic-joinProjectResponse',
      disableSocketIo: mode === 'ws-disabled',
      injectCollaboratorOpOnUpdate: mode === 'concurrent-collab',
      initialDocText: baseTex,
      initialDocVersion: 7
    })

    await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockSrv.server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.open': { opened: true },
        'editor.open': { opened: true }
      },
      settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('studio.openReview', { worktreePath: wt })
      await worker.request('studio.saveSyncConfig', {
        worktreePath: wt,
        projectUrl: `${baseUrl}/project/${projectId}`,
        platformUpdate: {
          id: `mock-ol-${mode}`,
          kind: 'custom',
          label: 'Mock Fail-Closed',
          baseUrl,
          cookieMode: 'file',
          cookieFilePath: cookiePath
        }
      })

      const pushRes = await worker.request('studio.remoteSyncPush', {
        worktreePath: wt,
        selectedFiles: ['source/main.tex'],
        mergeToMainAfter: false
      })
      assert.equal(pushRes.ok, false)
      assert.equal(pushRes.pushedCount, 0)
      assert.equal(mockSrv.getState().uploadedFiles.length, 0)
      assert.equal(mockSrv.getState().remoteDocText, baseTex)
      if (mode === 'ws-disabled') {
        assert.ok((pushRes.error || '').includes('拒绝整文件覆盖上传'))
      } else {
        assert.ok((pushRes.error || '').includes('合作者'))
      }
    } finally {
      await worker.deactivate()
      mockSrv.closeAll()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('online sync preflight & push stay anchored to merge-base/main even when UI is viewing last-pass checkpoint', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latex-revise-lastpass-sync-'))
  const repo = path.join(root, 'paper')
  const wt = path.join(root, 'paper-wt-R1')
  const cookiePath = path.join(root, 'mock.cookie')
  const projectId = '68f1234567890abcdef12349'
  const baseTex = '\\documentclass{article}\n\\begin{document}\nPass 0 original text.\n\\end{document}\n'
  const pass1Tex = '\\documentclass{article}\n\\begin{document}\nPass 1 accepted text.\n\\end{document}\n'

  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), pass1Tex, 'utf8')

  fs.writeFileSync(cookiePath, 'overleaf.sid=lastpass-token-123\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'lastpass-token-123',
    dialect: 'classic-joinProjectResponse',
    initialDocText: baseTex,
    initialDocVersion: 5
  })
  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    // Accept Pass #1 text change, then checkpoint Pass #1 and switch UI baseline to `last-pass`
    const acc = await worker.request('studio.setHunkStatus', {
      worktreePath: wt,
      hunkId: 'H01',
      status: 'accepted'
    })
    assert.equal(acc.ok, true)

    const cp = await worker.request('studio.checkpointPass', {
      worktreePath: wt,
      label: 'Pass 1 done',
      switchBaseToCheckpoint: true
    })
    assert.equal(cp.ok, true)
    assert.equal(cp.document?.baseMode, 'last-pass')

    // In Pass #2, add a new figure (leave it pending!)
    fs.mkdirSync(path.join(wt, 'source', 'figs'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'source', 'figs', 'pass2.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const ref2 = await worker.request('studio.refreshSession', { worktreePath: wt, preserveDecisions: true })
    assert.equal(ref2.document.baseMode, 'last-pass')
    assert.equal(ref2.document.hunks.length, 0)
    assert.equal(ref2.document.imageChanges?.length, 1)

    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-lastpass',
        kind: 'custom',
        label: 'Mock LastPass',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })

    // Preflight MUST NOT falsely block on Pass #1 commit, MUST include BOTH Pass #1 main.tex
    // and Pass #2 pass2.png, and MUST accurately report 0 pending hunks + 1 pending image!
    const pre = await worker.request('studio.remoteSyncPreflight', { worktreePath: wt })
    assert.equal(pre.ok, true)
    assert.equal(pre.blocked, false)
    assert.deepEqual(pre.upstreamChangedFiles, [])
    assert.deepEqual(
      pre.actions.map((a) => `${a.action}:${a.remotePath}`).sort(),
      ['add:figs/pass2.png', 'update:main.tex']
    )
    assert.equal(pre.pendingHunksCount, 0)
    assert.equal(pre.pendingImagesCount, 1)

    // Pushing BOTH files while still in `last-pass` view succeeds cleanly via OT + upload
    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex', 'source/figs/pass2.png'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.pushedCount, 2)
    assert.equal(pushRes.otDocsCount, 1)
    assert.equal(pushRes.uploadedCount, 1)
    assert.equal(mockSrv.getState().remoteDocText, pass1Tex)
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Overleaf 0.9 latin1-wrapped UTF-8 OT wire, no-ACK otUpdateApplied, and wrapped top-level folder sync losslessly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-sync-ol09-'))
  const repo = path.join(root, 'wrapped_paper')
  const wt = path.join(root, 'wrapped_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })

  const baseTex =
    '\\documentclass{article}\n' +
    '\\begin{document}\n' +
    '% 批注保留测试：中文注释与符号 — α ≤ β\n' +
    '% 待删旧中文注释：～100 像素\n' +
    'Initial sentence before the wrapped figure.\n' +
    'Untouched tail anchor with 中文批注 intact.\n' +
    '\\end{document}\n'
  const revisedTex =
    '\\documentclass{article}\n' +
    '\\begin{document}\n' +
    '% 批注保留测试：中文注释与符号 — α ≤ β\n' +
    'Updated sentence — adding 中文术语 & σ ≤ 0.1 precision.\n' +
    'Untouched tail anchor with 中文批注 intact.\n' +
    '\\end{document}\n'

  const basePdf = Buffer.from('%PDF-1.4\n% old figure\n', 'utf8')
  const newPdf = Buffer.from('%PDF-1.4\n% revised figure with new curves\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'plot.pdf'), basePdf)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), revisedTex, 'utf8')
  fs.writeFileSync(path.join(wt, 'source', 'figs', 'plot.pdf'), newPdf)

  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=ol09-token-789\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '6af1234567890abcdef77777'
  const anchor1 = '中文注释与符号'
  const anchor2 = '中文批注 intact'
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'ol09-token-789',
    dialect: 'classic-joinProjectResponse',
    latin1WireEncoding: true,
    omitOtAck: true,
    wrapperFolderName: 'Wrapped_Paper_Root',
    extraRootFolders: [
      {
        _id: 'fld_stray_root_figs',
        name: 'figs',
        docs: [],
        fileRefs: [{ _id: 'f_stray', name: 'old_stray.pdf' }],
        folders: []
      }
    ],
    initialBinaryFiles: { 'figs/plot.pdf': basePdf },
    initialDocText: baseTex,
    initialDocVersion: 19,
    initialComments: [
      { id: 'c_head', p: baseTex.indexOf(anchor1), text: anchor1 },
      { id: 'c_tail', p: baseTex.indexOf(anchor2), text: anchor2 }
    ]
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: { botNameOrId: 'Revision Bot', runnerMode: 'orca-bot', maxConcurrency: 3 }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-ol09',
        kind: 'custom',
        label: 'Mock Overleaf CE 0.9',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })

    const pre = await worker.request('studio.remoteSyncPreflight', { worktreePath: wt })
    assert.equal(pre.ok, true)
    assert.equal(pre.blocked, false)
    assert.equal(pre.pulledFresh, true)
    assert.deepEqual(
      pre.actions.map((a) => `${a.action}:${a.remotePath}`).sort(),
      ['update:figs/plot.pdf', 'update:main.tex']
    )

    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex', 'source/figs/plot.pdf'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    assert.equal(pushRes.pushedCount, 2)
    assert.equal(pushRes.otDocsCount, 1)
    assert.equal(pushRes.preservedCommentsCount, 2)
    assert.equal(pushRes.uploadedCount, 1)

    const st = mockSrv.getState()
    assert.equal(st.remoteDocText, revisedTex)
    assert.equal(st.remoteDocVersion, 20)
    // Binary upload MUST land inside the wrapped project's real figs folder, NOT the stray root folder!
    assert.deepEqual(st.createdFolders, [])
    assert.equal(st.uploadedFiles.length, 1)
    assert.equal(st.uploadedFiles[0].folderId, 'fld_wrapper_figs')
    assert.equal(st.uploadedFiles[0].filename, 'plot.pdf')

    // Both Unicode comment anchors must survive at exact shifted UTF-16 offsets
    const cHead = st.commentRanges.find((c) => c.id === 'c_head')!
    const cTail = st.commentRanges.find((c) => c.id === 'c_tail')!
    assert.equal(cHead.text, anchor1)
    assert.equal(cHead.p, revisedTex.indexOf(anchor1))
    assert.equal(cTail.text, anchor2)
    assert.equal(cTail.p, revisedTex.indexOf(anchor2))
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Python bridge latin1 wire detector and entity unwrapper guard against false positives', () => {
  const py = resolvePythonBin()
  const out = execFileSync(
    py,
    [
      '-c',
      `import json, sys
sys.path.insert(0, sys.argv[1])
import overleaf_sync_bridge as b

# 1. Wire detection edge cases
assert b._detect_overleaf_latin1_wire(["plain ascii", "line 2"]) is False
assert b._detect_overleaf_latin1_wire(["Real Unicode 中文 — 🔭"]) is False
assert b._detect_overleaf_latin1_wire(["Müller et al. ± 0.5°"]) is False
wrapped = [b._encode_overleaf_str("% 中文注释 — α ≤ β"), "ascii line"]
assert b._detect_overleaf_latin1_wire(wrapped) is True
assert b._decode_overleaf_str(wrapped[0]) == "% 中文注释 — α ≤ β"

# 2. Split non-wrapper project (src/main.tex + figs/plot.pdf) MUST NOT unwrap src/
split_tree = {
    "rootFolder": [{
        "_id": "root_id",
        "docs": [],
        "fileRefs": [],
        "folders": [
            {"_id": "fld_src", "name": "src", "docs": [{"_id": "d1", "name": "main.tex"}], "fileRefs": [], "folders": []},
            {"_id": "fld_figs", "name": "figs", "docs": [], "fileRefs": [{"_id": "f1", "name": "plot.pdf"}], "folders": []},
        ],
    }]
}
f_split, files_split, rid_split = b._index_entities(split_tree, expected_paths=["src/main.tex", "figs/plot.pdf"])
assert rid_split == "root_id", f"wrongly unwrapped split project: {rid_split}"
assert files_split["src/main.tex"] == ("doc", "d1")
assert f_split["figs"] == "fld_figs"

# Binary-only push on split project MUST ALSO stay at root
f_split2, _, rid_split2 = b._index_entities(split_tree, expected_paths=["figs/plot.pdf"])
assert rid_split2 == "root_id"
assert f_split2["figs"] == "fld_figs"

# 3. Single wrapper folder + __MACOSX + empty folder unwraps when local paths are unwrapped,
#    but stays at root if local paths explicitly include the wrapper folder prefix.
wrapped_tree = {
    "rootFolder": [{
        "_id": "root_id",
        "docs": [],
        "fileRefs": [],
        "folders": [
            {
                "id": "wrapper_id",
                "name": "PaperZip",
                "docs": [{"id": "d_main", "name": "main.tex"}],
                "fileRefs": [],
                "folders": [{"id": "inner_figs", "name": "figs", "docs": [], "fileRefs": [], "folders": []}],
            },
            {"_id": "mac_id", "name": "__MACOSX", "docs": [], "fileRefs": [{"_id": "m1", "name": "._main.tex"}], "folders": []},
            {"_id": "empty_id", "name": "empty", "docs": [], "fileRefs": [], "folders": []},
        ],
    }]
}
fw, filesw, ridw = b._index_entities(wrapped_tree, expected_paths=["main.tex", "figs/new.pdf"])
assert ridw == "wrapper_id"
assert filesw["main.tex"] == ("doc", "d_main")
assert fw["figs"] == "inner_figs"

_, files_prefixed, rid_prefixed = b._index_entities(wrapped_tree, expected_paths=["PaperZip/main.tex"])
assert rid_prefixed == "root_id"
assert files_prefixed["PaperZip/main.tex"] == ("doc", "d_main")

print(json.dumps({"ok": True}))`,
      BRIDGE_SCRIPT_DIR
    ],
    { encoding: 'utf8' }
  )
  assert.equal(JSON.parse(out.trim()).ok, true)
})

test('read-only online mirror pulls without mutating main, previews delta, and safely 3-way merges preserving uncommitted edits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-online-mirror-'))
  const repo = path.join(root, 'mirror_paper')
  const wt = path.join(root, 'mirror_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })

  const makeTex = (s1: string, s2: string, s3: string) =>
    [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{Intro}',
      s1,
      'Bridge A1.',
      'Bridge A2.',
      'Bridge A3.',
      'Bridge A4.',
      'Bridge A5.',
      '\\section{Method}',
      s2,
      'Bridge B1.',
      'Bridge B2.',
      'Bridge B3.',
      'Bridge B4.',
      'Bridge B5.',
      '\\section{Discussion}',
      s3,
      '\\end{document}',
      ''
    ].join('\n')

  const baseTex = makeTex('Base intro sentence.', 'Base method sentence.', 'Base discussion sentence.')
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  const mainHeadBefore = execFileSync('git', ['-C', repo, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()

  // Even if main worktree has a dirty untracked note, plumbing pull MUST succeed and NEVER touch main!
  fs.writeFileSync(path.join(repo, 'local_main_scratch.txt'), 'untouched', 'utf8')

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])
  // Local committed edit in Intro + uncommitted edit in Discussion
  fs.writeFileSync(
    path.join(wt, 'source', 'main.tex'),
    makeTex('Local committed intro polish.', 'Base method sentence.', 'Base discussion sentence.'),
    'utf8'
  )
  execFileSync('git', ['-C', wt, 'add', 'source/main.tex'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'Local pass 1'])
  fs.writeFileSync(
    path.join(wt, 'source', 'main.tex'),
    makeTex('Local committed intro polish.', 'Base method sentence.', 'Local uncommitted discussion note.'),
    'utf8'
  )

  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=mirror-tok-1\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '6af1234567890abcdef88881'
  const onlineUpdatedTex = makeTex(
    'Base intro sentence.',
    'Online revised method paragraph.',
    'Base discussion sentence.'
  )
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'mirror-tok-1',
    dialect: 'classic-joinProjectResponse',
    initialDocText: onlineUpdatedTex
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-mirror',
        kind: 'custom',
        label: 'Mock Online',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })

    // 1. Check online updates -> writes ONLY to refs/revise-studio/remote-sync, NEVER touches main
    const chk = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(chk.ok, true)
    assert.equal(chk.pulledFresh, true)
    assert.ok(chk.remoteMirror)
    assert.equal(chk.remoteMirror!.hasUpdates, true)
    assert.deepEqual(chk.remoteMirror!.changedFiles, ['source/main.tex'])
    assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), mainHeadBefore)
    assert.equal(fs.readFileSync(path.join(repo, 'source', 'main.tex'), 'utf8'), baseTex)

    // 2. Preview online changes read-only via baseCommit -> remoteMirror.ref
    const preview = await worker.request('studio.switchComparison', {
      worktreePath: wt,
      targetBranch: 'revise/R1',
      targetWorktreePath: wt,
      baseMode: 'custom',
      customBaseRef: chk.remoteMirror!.baseCommit,
      customTargetRef: chk.remoteMirror!.ref
    })
    assert.equal(preview.ok, true)
    assert.equal(preview.document!.isReadOnly, true)
    assert.equal(preview.document!.hunks.length, 1)
    assert.ok(preview.document!.hunks[0].newText.includes('Online revised method paragraph.'))

    // 3. Safe 3-way merge into current branch WITHOUT touching main, preserving dirty uncommitted edits!
    const merged = await worker.request('studio.mergeOnlineUpdates', {
      worktreePath: wt,
      allowConflictMarkers: false,
      switchBaseToCheckpoint: true
    })
    assert.equal(merged.ok, true)
    assert.ok(merged.mergedCommit)
    assert.ok(merged.snapshotId)
    assert.ok(merged.checkpoint && merged.checkpoint.label.includes('线上同步'))
    assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), mainHeadBefore)

    const mergedDisk = fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8')
    assert.ok(mergedDisk.includes('Local committed intro polish.'))
    assert.ok(mergedDisk.includes('Online revised method paragraph.'))
    assert.ok(mergedDisk.includes('Local uncommitted discussion note.'))

    assert.ok(merged.document)
    assert.equal(merged.document!.isReadOnly, false)
    assert.equal(merged.document!.baseMode, 'last-pass')
    assert.equal(merged.document!.remoteMirror?.hasUpdates, false)
    // Only the uncommitted Discussion note remains pending on last-pass!
    assert.equal(merged.document!.hunks.length, 1)
    assert.ok(merged.document!.hunks[0].newText.includes('Local uncommitted discussion note.'))
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('online merge auto-rolls back overlapping conflicts, supports explicit conflict markers, and suppresses self-push echoes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-online-conflict-'))
  const repo = path.join(root, 'conflict_paper')
  const wt = path.join(root, 'conflict_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source'), { recursive: true })

  const baseTex = ['\\documentclass{article}', '\\begin{document}', 'Shared original sentence.', '\\end{document}', ''].join('\n')
  const localTex = ['\\documentclass{article}', '\\begin{document}', 'Local branch wording.', '\\end{document}', ''].join('\n')
  const onlineConflictTex = ['\\documentclass{article}', '\\begin{document}', 'Online conflicting wording.', '\\end{document}', ''].join('\n')

  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  fs.writeFileSync(path.join(wt, 'source', 'main.tex'), localTex, 'utf8')
  execFileSync('git', ['-C', wt, 'add', 'source/main.tex'])
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'Local edit'])

  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=conflict-tok-2\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '6af1234567890abcdef88882'
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'conflict-tok-2',
    dialect: 'classic-joinProjectResponse',
    initialDocText: baseTex
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-conflict',
        kind: 'custom',
        label: 'Mock Online',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })

    // Part A: Push local edit -> then pull mirror matching our push -> MUST suppress self-echo!
    const pre = await worker.request('studio.remoteSyncPreflight', { worktreePath: wt })
    assert.equal(pre.ok, true)
    assert.equal(pre.blocked, false)
    const pushRes = await worker.request('studio.remoteSyncPush', {
      worktreePath: wt,
      selectedFiles: ['source/main.tex'],
      mergeToMainAfter: false
    })
    assert.equal(pushRes.ok, true)
    const echoCheck = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(echoCheck.ok, true)
    assert.equal(echoCheck.remoteMirror?.hasUpdates, false)

    // Part B: Now introduce a genuine online conflict on the same sentence
    mockSrv.setRemoteZip(createZipBuffer({ 'main.tex': onlineConflictTex }), onlineConflictTex)
    const conflictCheck = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(conflictCheck.ok, true)
    assert.equal(conflictCheck.remoteMirror?.hasUpdates, true)

    // Safe merge (allowConflictMarkers=false) MUST auto-rollback with zero markers
    const blockedMerge = await worker.request('studio.mergeOnlineUpdates', {
      worktreePath: wt,
      allowConflictMarkers: false
    })
    assert.equal(blockedMerge.ok, false)
    assert.equal(blockedMerge.hasConflicts, true)
    assert.deepEqual(blockedMerge.conflictedFiles, ['source/main.tex'])
    assert.ok(blockedMerge.snapshotId)
    assert.equal(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8'), localTex)

    // Explicit allowConflictMarkers=true writes markers & snapshot restores cleanly
    const markedMerge = await worker.request('studio.mergeOnlineUpdates', {
      worktreePath: wt,
      allowConflictMarkers: true
    })
    assert.equal(markedMerge.ok, true)
    assert.equal(markedMerge.hasConflicts, true)
    assert.ok(markedMerge.snapshotId)
    const markedDisk = fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8')
    assert.ok(markedDisk.includes('<<<<<<<') && markedDisk.includes('Online conflicting wording.'))

    // Rollback snapshot restores clean local state
    const restored = await worker.request('studio.restoreSnapshot', {
      worktreePath: wt,
      snapshotId: markedMerge.snapshotId!
    })
    assert.equal(restored.ok, true)
    assert.equal(fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8'), localTex)
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('fast incremental online pull skips full ZIP when manifest matches and merge auto-clears stale conflict-free UU index', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-fast-pull-uu-'))
  const repo = path.join(root, 'fast_paper')
  const wt = path.join(root, 'fast_paper-wt-R1')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })

  const makeTex = (a: string, b: string) =>
    [
      '\\documentclass{article}',
      '\\begin{document}',
      a,
      'Line 1.',
      'Line 2.',
      'Line 3.',
      'Line 4.',
      'Line 5.',
      b,
      '\\end{document}',
      ''
    ].join('\n')

  const baseTex = makeTex('Base A.', 'Base B.')
  const pdf1 = Buffer.from('%PDF-1.4\n% heavy unchanged figure\n', 'utf8')
  const pdf2 = Buffer.from('%PDF-1.4\n% updated single figure\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'main.tex'), baseTex, 'utf8')
  fs.writeFileSync(path.join(repo, 'source', 'figs', 'plot.pdf'), pdf1)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'revise/R1', 'HEAD'])

  const cookiePath = path.join(root, 'mock.cookie')
  fs.writeFileSync(cookiePath, 'overleaf.sid=fast-tok-3\n', { mode: 0o600 })
  fs.chmodSync(cookiePath, 0o600)

  const projectId = '6af1234567890abcdef88883'
  const mockSrv = createMockOverleafServer({
    projectId,
    cookieToken: 'fast-tok-3',
    dialect: 'classic-joinProjectResponse',
    initialDocText: baseTex,
    initialBinaryFiles: { 'figs/plot.pdf': pdf1 }
  })

  await new Promise<void>((resolve) => mockSrv.server.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockSrv.server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const prevCache = process.env.LATEX_REVISE_STUDIO_CACHE_DIR
  const prevSkip = process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
  process.env.LATEX_REVISE_STUDIO_CACHE_DIR = path.join(root, '__cache__')
  process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = '1'

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    await worker.request('studio.openReview', { worktreePath: wt })
    await worker.request('studio.saveSyncConfig', {
      worktreePath: wt,
      projectUrl: `${baseUrl}/project/${projectId}`,
      platformUpdate: {
        id: 'mock-fast',
        kind: 'custom',
        label: 'Mock Fast',
        baseUrl,
        cookieMode: 'file',
        cookieFilePath: cookiePath
      }
    })

    // 1. First pull downloads full ZIP once and seeds incremental manifest
    const c1 = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(c1.ok, true)
    assert.equal(mockSrv.getState().zipDownloadsCount, 1)

    // 2. Second pull with NO changes MUST use fast path (0 additional ZIP downloads!)
    const c2 = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(c2.ok, true)
    assert.equal(c2.remoteMirror?.hasUpdates, false)
    assert.equal(mockSrv.getState().zipDownloadsCount, 1)

    // 3. Online edits 1 doc + 1 binary -> fast path downloads ONLY that 1 file via /file/<id> (still 1 ZIP total!)
    const onlineTex = makeTex('Online updated A.', 'Base B.')
    mockSrv.setRemoteDoc(onlineTex)
    mockSrv.setRemoteBinary('figs/plot.pdf', pdf2, 'f_updated_plot_2')
    const c3 = await worker.request('studio.checkOnlineUpdates', { worktreePath: wt })
    assert.equal(c3.ok, true)
    assert.equal(c3.remoteMirror?.hasUpdates, true)
    assert.deepEqual(c3.remoteMirror?.changedFiles.sort(), ['source/figs/plot.pdf', 'source/main.tex'])
    assert.equal(mockSrv.getState().zipDownloadsCount, 1)
    assert.deepEqual(mockSrv.getState().fileDownloads, ['f_updated_plot_2'])

    // 4. Simulate a stale conflict-free UU index entry in wt (resolved text on disk, forgot `git add`)
    const b1 = execFileSync('git', ['-C', wt, 'hash-object', '-w', '--stdin'], { input: baseTex, encoding: 'utf8' }).trim()
    const localResolvedTex = makeTex('Base A.', 'Local resolved B.')
    const b2 = execFileSync('git', ['-C', wt, 'hash-object', '-w', '--stdin'], { input: localResolvedTex, encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(wt, 'source', 'main.tex'), localResolvedTex, 'utf8')
    execFileSync('git', ['-C', wt, 'update-index', '--index-info'], {
      input: `0 0000000000000000000000000000000000000000\tsource/main.tex\n100644 ${b1} 1\tsource/main.tex\n100644 ${b2} 2\tsource/main.tex\n100644 ${b1} 3\tsource/main.tex\n`,
      encoding: 'utf8'
    })
    assert.ok(execFileSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' }).includes('UU source/main.tex'))

    // Safe merge MUST auto-clear the conflict-free UU index, merge online A + updated PDF, and preserve local B!
    const merged = await worker.request('studio.mergeOnlineUpdates', {
      worktreePath: wt,
      allowConflictMarkers: false,
      switchBaseToCheckpoint: true
    })
    assert.equal(merged.ok, true)
    const finalTex = fs.readFileSync(path.join(wt, 'source', 'main.tex'), 'utf8')
    assert.ok(finalTex.includes('Online updated A.'))
    assert.ok(finalTex.includes('Local resolved B.'))
    assert.deepEqual(fs.readFileSync(path.join(wt, 'source', 'figs', 'plot.pdf')), pdf2)
  } finally {
    await worker.deactivate()
    mockSrv.closeAll()
    if (prevCache === undefined) delete process.env.LATEX_REVISE_STUDIO_CACHE_DIR
    else process.env.LATEX_REVISE_STUDIO_CACHE_DIR = prevCache
    if (prevSkip === undefined) delete process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN
    else process.env.LATEX_REVISE_STUDIO_SKIP_CLI_OPEN = prevSkip
    fs.rmSync(root, { recursive: true, force: true })
  }
})
