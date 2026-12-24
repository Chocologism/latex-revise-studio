import { assert, test } from 'orca/testing'
import type { WordDiffSegment } from '../types'
import {
  computeBlockCursorOffsets,
  renderDiffInlineHtml,
  renderDiffSideHtml,
  renderNoteWithMath,
  renderProseWithMath,
  renderThreeWayInlineHtml,
  renderThreeWaySideHtml
} from './math'
import { computeThreeWayDiff } from '../lib/diff-engine'

test('compiles astrophysics inline and display LaTeX formulas cleanly via offline KaTeX', () => {
  const inline = renderProseWithMath(
    'Einstein radius $0\\farcs13^{+0.02}_{-0.03}$, mass $M_\\star < 10^8 M_\\odot$, and $\\Delta\\ln\\mathcal{Z}$.',
    'prose'
  )
  assert.ok(inline.includes('class="katex"'), 'expected rendered KaTeX markup')
  assert.ok(!inline.includes('katex-error'), 'expected zero KaTeX parse errors on astrophysics macros')

  const display = renderProseWithMath(
    '\\begin{equation}\\label{eq:einstein}\n\\theta_{\\rm E} = \\sqrt{\\frac{4GM}{c^2} \\frac{D_{\\rm ls}}{D_{\\rm l} D_{\\rm s}}}\n\\end{equation}',
    'prose'
  )
  assert.ok(display.includes('lrs-math-display'), 'expected display math wrapper')
  assert.ok(display.includes('class="katex-display"'), 'expected KaTeX display rendering')
  assert.ok(!display.includes('katex-error'), 'expected zero KaTeX errors on equation env with label')
})

test('handles inline math split across word-diff del/add boundaries atomically', () => {
  const segs: WordDiffSegment[] = [
    { kind: 'equal', text: 'Radius is $\\theta_{\\rm E} = ' },
    { kind: 'del', text: '0\\farcs13' },
    { kind: 'add', text: '0\\farcs14' },
    { kind: 'equal', text: '$ in Keck AO.' }
  ]

  const inlineHtml = renderDiffInlineHtml(segs, {
    hunkId: 'H01',
    mode: 'prose',
    allowFold: false,
    expanded: true
  })
  assert.ok(inlineHtml.includes('math-diff-pair'), 'expected atomic math-diff-pair for split inline math')
  assert.ok(inlineHtml.includes('tok-del math-tok'), 'expected compiled deleted formula')
  assert.ok(inlineHtml.includes('tok-add math-tok'), 'expected compiled added formula')
  assert.ok(!inlineHtml.includes('$'), 'expected zero dangling raw $ markers')

  const leftSide = renderDiffSideHtml(segs, 'old', 'prose')
  const rightSide = renderDiffSideHtml(segs, 'new', 'prose')
  assert.ok(leftSide.includes('tok-del math-tok') && !leftSide.includes('tok-add'))
  assert.ok(rightSide.includes('tok-add math-tok') && !rightSide.includes('tok-del'))
})

test('renders KaTeX formulas in editorial rationale notes and preserves raw text in code mode', () => {
  const note = renderNoteWithMath('补充 $\\kappa_{\\rm PJ}(R)$ 与 **EPL** 说明，见 `Table 1`。')
  assert.ok(note.includes('class="katex"'))
  assert.ok(note.includes('<strong>EPL</strong>'))
  assert.ok(note.includes('<code>Table 1</code>'))

  const code = renderProseWithMath('$\\theta_{\\rm E} = 0\\farcs13$', 'code')
  assert.equal(code, '$\\theta_{\\rm E} = 0\\farcs13$')
})

test('marks collaborator comments on the original side without breaking formulas', () => {
  const oldText = 'Radius is $\\theta = 0.13$ in AO.'
  const segs: WordDiffSegment[] = [
    { kind: 'equal', text: 'Radius is $\\theta = ' },
    { kind: 'del', text: '0.13' },
    { kind: 'add', text: '0.14' },
    { kind: 'equal', text: '$ in AO.' }
  ]
  const at = oldText.indexOf('0.13')
  const html = renderDiffSideHtml(segs, 'old', 'prose', {
    oldText,
    marks: [
      { id: 'c1', start: 0, end: 6 },
      { id: 'c2', start: at, end: at + 4 }
    ]
  })
  assert.ok(/<mark class="cmt-mark" data-cmt="c1"[^>]*>.*Radius/.test(html), 'plain-text comment wraps its words')
  assert.ok(html.includes('data-cmt="c2"'), 'formula comment present')
  assert.ok(html.includes('class="katex"'), 'formula still compiles inside the mark')
  assert.ok(!html.replace(/<[^>]+>/g, '').includes('$'), 'no half formulas leak as raw $')
  const right = renderDiffSideHtml(segs, 'new', 'prose', { oldText, marks: [{ id: 'c1', start: 0, end: 6 }] })
  assert.ok(!right.includes('cmt-mark'), 'revised side never shows original-text comments')
})

test('renders citations as readable keys and hides bare grouping braces in prose mode', () => {
  const html = renderProseWithMath('see \\citep[e.g.][]{he2023testing} and the sentence.}', 'prose')
  assert.ok(html.includes('[he2023testing]'))
  assert.ok(!html.replace(/<[^>]+>/g, '').includes('}'))
  const unclosed = renderProseWithMath('ring \\citep{evans2003fitting,paugnat2025elliptical', 'prose')
  assert.ok(unclosed.includes('[evans2003fitting, paugnat2025elliptical]'))

  const secStar = renderProseWithMath('\\section*{Main}', 'prose')
  assert.ok(secStar.includes('tex-sec-heading'))
  assert.ok(secStar.includes('Main'))
  assert.equal(renderProseWithMath('\\section*{Main}', 'code'), '\\section*{Main}')
})

test('injects character-exact live collaborator cursors into split & inline word diffs and renders whitespace-only diffs visibly', () => {
  const filler = 'Unchanged context sentence repeated cleanly across the long paragraph. '.repeat(8)
  const oldText = `Slope is $-2.94$ in model. ${filler}Collaborator stands right here watching dark matter.`
  const col = oldText.indexOf('watching dark matter')
  const cursors = computeBlockCursorOffsets(oldText, 161, [
    {
      clientId: 'cid_collab_live',
      name: 'Prof. Collab',
      color: '#ec4899',
      row: 161,
      column: col
    }
  ])
  assert.equal(cursors.length, 1)

  const segs: WordDiffSegment[] = [
    { kind: 'equal', text: 'Slope is $-' },
    { kind: 'del', text: '2.94' },
    { kind: 'add', text: '1.94' },
    { kind: 'equal', text: `$ in model. ${filler}Collaborator stands right here watching dark matter.` }
  ]

  const splitLeft = renderDiffSideHtml(segs, 'old', 'prose', {
    oldText,
    marks: [],
    cursors
  })
  assert.ok(splitLeft.includes('data-collab-id="cid_collab_live"'), 'expected live cursor in split diff')
  assert.ok(splitLeft.includes('Prof. Collab'))
  assert.ok(splitLeft.includes('class="katex"'), 'KaTeX math still compiles alongside cursor')
  assert.ok(!splitLeft.includes('katex-error'))

  const inlineFolded = renderDiffInlineHtml(segs, {
    hunkId: 'H01',
    mode: 'prose',
    allowFold: true,
    expanded: false,
    cursors: { refText: oldText, side: 'old', list: cursors }
  })
  assert.ok(
    inlineFolded.includes('data-collab-id="cid_collab_live"'),
    'expected live cursor never folded away in inline diff'
  )

  const wsOnly = renderDiffSideHtml(
    [
      { kind: 'equal', text: 'wordA' },
      { kind: 'del', text: ' ' },
      { kind: 'equal', text: 'wordB' }
    ],
    'old',
    'prose'
  )
  assert.ok(wsOnly.includes('ws-diff-glyph') && wsOnly.includes('␣'), 'whitespace-only diff renders visible ␣ glyph')
})

test('renders 4-color 3-way paragraph diffs without misclassifying online additions as local deletions', () => {
  const base =
    'In order to explain the data, slopes are $-2.94$. Shared anchor sentence. Old short ending.'
  const local =
    'In order to explain the data, slopes are $-1.94$. Shared anchor sentence. Old short ending.'
  const cloud =
    'In order to explain the Einstein ring, slopes are $-2.94$. Shared anchor sentence. Newly written online sentence 1. Newly written online sentence 2.'

  const { segments, stats } = computeThreeWayDiff(base, cloud, local)
  assert.ok(stats.cloudOnlyCount >= 2)
  assert.equal(stats.localOnlyCount, 1)
  assert.equal(stats.trueConflictCount, 0)

  const cursors = computeBlockCursorOffsets(cloud, 10, [
    {
      clientId: 'cid_3w',
      name: 'Prof. Coauthor',
      color: '#ec4899',
      row: 10,
      column: cloud.indexOf('Newly written online sentence 2')
    }
  ])

  const leftHtml = renderThreeWaySideHtml(segments, 'cloud', 'prose', { cursors })
  const rightHtml = renderThreeWaySideHtml(segments, 'local', 'prose')
  assert.ok(leftHtml.includes('tw-cloud-new'), 'cloud additions wrapped in purple tw-cloud-new')
  assert.ok(leftHtml.includes('Newly written online sentence 1'))
  assert.ok(leftHtml.includes('data-collab-id="cid_3w"'), 'cursor anchored accurately inside 3-way cloud side')
  assert.ok(rightHtml.includes('tw-base-stale'), 'untouched baseline text styled as muted stale, never green')

  const inlineHtml = renderThreeWayInlineHtml(segments, {
    hunkId: 'H01',
    mode: 'prose',
    allowFold: true,
    expanded: false,
    cursors
  })
  assert.ok(inlineHtml.includes('tw-cloud-new'))
  assert.ok(inlineHtml.includes('data-collab-id="cid_3w"'))
})
