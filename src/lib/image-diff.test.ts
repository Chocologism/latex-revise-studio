import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildImageCompareAssets } from './image-diff'
import { resolvePythonBin } from './pdf-bridge'
import * as main from '../worker'

function makeTestPdf(outPath: string, label: string, colorRgb: [number, number, number]): void {
  const py = resolvePythonBin()
  execFileSync(py, [
    '-c',
    `import pymupdf as fitz, sys
doc = fitz.open()
page = doc.new_page(width=240, height=160)
page.draw_rect(fitz.Rect(20, 20, 220, 140), fill=(${colorRgb[0]}, ${colorRgb[1]}, ${colorRgb[2]}))
page.insert_text((40, 88), ${JSON.stringify(label)}, fontsize=20, color=(1, 1, 1))
doc.save(${JSON.stringify(outPath)})
doc.close()`
  ])
}

test('renders PDF vector figure comparison with pixel-diff overlay and reverts/restores binary image losslessly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrs-img-diff-test-'))
  const repo = path.join(root, 'fig_paper')
  const wt = path.join(root, 'fig_paper-wt-figs')
  fs.mkdirSync(path.join(repo, 'source', 'figs'), { recursive: true })

  fs.writeFileSync(
    path.join(repo, 'source', 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\includegraphics{figs/spectrum.pdf}\n\\end{document}\n',
    'utf8'
  )
  const baseFigPath = path.join(repo, 'source', 'figs', 'spectrum.pdf')
  makeTestPdf(baseFigPath, 'Baseline v1', [0.1, 0.3, 0.7])
  const origBytes = fs.readFileSync(baseFigPath)

  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'])
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, '-b', 'figs/update', 'HEAD'])
  const newFigPath = path.join(wt, 'source', 'figs', 'spectrum.pdf')
  makeTestPdf(newFigPath, 'Revised v2', [0.8, 0.2, 0.2])
  const newBytes = fs.readFileSync(newFigPath)

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    },
    settings: {
      botNameOrId: 'Revision Bot',
      runnerMode: 'orca-bot',
      maxConcurrency: 3,
      manuscriptsRoot: root
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const opened = await worker.request('studio.openReview', { worktreePath: wt })
    assert.equal(opened.document.imageChanges?.length, 1)
    const img = opened.document.imageChanges![0]
    assert.equal(img.file, 'source/figs/spectrum.pdf')
    assert.equal(img.format, 'pdf')
    assert.equal(img.texRefs.length, 1)

    const assets = await buildImageCompareAssets({
      worktreePath: wt,
      imageId: img.imageId,
      file: img.file,
      changeKind: img.changeKind,
      baseCommit: baseSha
    })
    assert.equal(assets.ok, true)
    assert.ok(assets.oldDataUrl?.startsWith('data:image/'))
    assert.ok(assets.newDataUrl?.startsWith('data:image/'))
    assert.ok(assets.diffDataUrl?.startsWith('data:image/'))
    assert.ok((assets.diffPercent ?? 0) > 10)

    // Revert image to baseline original bytes
    const rev = await worker.request('studio.setImageStatus', {
      worktreePath: wt,
      imageId: img.imageId,
      status: 'reverted'
    })
    assert.equal(rev.ok, true)
    assert.deepEqual(fs.readFileSync(newFigPath), origBytes)

    // Un-revert restores revised figure bytes losslessly
    const unrev = await worker.request('studio.setImageStatus', {
      worktreePath: wt,
      imageId: img.imageId,
      status: 'accepted'
    })
    assert.equal(unrev.ok, true)
    assert.deepEqual(fs.readFileSync(newFigPath), newBytes)
  } finally {
    await worker.deactivate()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
