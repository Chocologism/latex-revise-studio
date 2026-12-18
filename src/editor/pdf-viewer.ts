import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from './vendor/pdfjs/pdf.min.mjs'
import type { PdfNormalizedRect } from '../types'

// Point PDF.js to the local offline ESM worker bundled beside pdf.min.mjs.
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  './vendor/pdfjs/pdf.worker.min.mjs',
  import.meta.url
).href

export interface PdfViewerCallbacks {
  onStateChange: (state: {
    currentPage: number
    pageCount: number
    zoom: number
    loading: boolean
    statusText: string
  }) => void
}

interface PageSlotRecord {
  pageNum: number
  el: HTMLDivElement
  canvas: HTMLCanvasElement
  textLayerEl: HTMLDivElement
  highlightLayerEl: HTMLDivElement
  renderedScale: number
  rendering: boolean
  renderTask: RenderTask | null
  textLayerTask: { cancel: () => void } | null
  lastTouched: number
  rawWidth: number
  rawHeight: number
}

interface PendingJump {
  page: number
  rects: PdfNormalizedRect[]
}

const CHUNK_BYTES = 524_288
const MAX_RENDERED_PAGES = 14

function decodeBase64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64)
  const len = bin.length
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

export class ContinuousPdfViewer {
  private scrollEl: HTMLElement
  private stackEl: HTMLDivElement
  private statusEl: HTMLDivElement
  private callbacks: PdfViewerCallbacks

  private pdfDoc: PDFDocumentProxy | null = null
  private loadedKey = ''
  private loadSeq = 0

  private slots: PageSlotRecord[] = []
  private basePageWidth = 595.28
  private basePageHeight = 841.89
  private userZoom = 1.0
  private warmTint = true
  private currentPage = 1
  private pageCount = 0
  private loading = false
  private statusText = '正在读取 PDF…'

  private io: IntersectionObserver | null = null
  private ro: ResizeObserver | null = null
  private resizeTimer: number | null = null
  private scrollRaf: number | null = null
  private lastContainerWidth = 0
  private pendingJump: PendingJump | null = null
  private activeHighlight: { page: number; rects: PdfNormalizedRect[] } | null = null
  private commentMarks: { id: string; page: number; rects: PdfNormalizedRect[] }[] = []
  private onCommentClick: ((ids: string[], el: HTMLElement) => void) | null = null

  constructor(scrollEl: HTMLElement, callbacks: PdfViewerCallbacks) {
    this.scrollEl = scrollEl
    this.callbacks = callbacks

    this.scrollEl.innerHTML = ''
    this.statusEl = document.createElement('div')
    this.statusEl.className = 'pdf-hint'
    this.statusEl.textContent = this.statusText

    this.stackEl = document.createElement('div')
    this.stackEl.className = 'pdf-pages-stack warm-tint'

    this.scrollEl.appendChild(this.statusEl)
    this.scrollEl.appendChild(this.stackEl)

    this.scrollEl.addEventListener('scroll', () => this.onScroll(), { passive: true })

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        const w = this.scrollEl.clientWidth
        if (w < 120 || Math.abs(w - this.lastContainerWidth) < 12) return
        if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer)
        this.resizeTimer = window.setTimeout(() => {
          this.resizeTimer = null
          this.lastContainerWidth = this.scrollEl.clientWidth
          if (this.pdfDoc && this.slots.length > 0) {
            this.relayoutAllSlots()
          }
        }, 160)
      })
      this.ro.observe(this.scrollEl)
    }
  }

  getPageCount(): number {
    return this.pageCount
  }

  getCurrentPage(): number {
    return this.currentPage
  }

  getZoom(): number {
    return this.userZoom
  }

  setWarmTint(enabled: boolean): void {
    this.warmTint = enabled
    this.stackEl.classList.toggle('warm-tint', enabled)
  }

  setZoom(nextZoom: number): void {
    const clamped = Math.max(0.65, Math.min(2.25, Math.round(nextZoom * 100) / 100))
    if (Math.abs(clamped - this.userZoom) < 0.01) return
    const anchorPage = this.currentPage
    this.userZoom = clamped
    this.emitState()
    if (this.pdfDoc && this.slots.length > 0) {
      this.relayoutAllSlots()
      this.scrollToPage(anchorPage, 'auto')
    }
  }

  zoomIn(): void {
    this.setZoom(this.userZoom + 0.15)
  }

  zoomOut(): void {
    this.setZoom(this.userZoom - 0.15)
  }

  resetZoom(): void {
    this.setZoom(1.0)
  }

  /**
   * Ensure `pdfPath` is loaded in full into PDF.js. Skips reload if file path,
   * byteLength, and mtimeMs match the currently loaded document.
   */
  async loadDocument(pdfPath: string | null, forceReload = false): Promise<void> {
    if (!pdfPath) {
      await this.clearDocument('还没有 PDF。点顶栏的「编译 PDF」生成。')
      return
    }

    const seq = ++this.loadSeq
    this.loading = true
    this.setStatus('正在读取 PDF…')

    try {
      const info = await orca.plugin.request('studio.pdfInfo', { pdfPath }, { timeoutMs: 60_000 })
      if (seq !== this.loadSeq) return

      if (!info.exists || info.pageCount <= 0 || info.byteLength <= 0) {
        await this.clearDocument(info.error || '无法读取 PDF 文件')
        return
      }

      const key = `${info.path}|${info.byteLength}|${info.mtimeMs}`
      if (!forceReload && key === this.loadedKey && this.pdfDoc) {
        this.loading = false
        this.setStatus('')
        if (this.pendingJump) {
          const pj = this.pendingJump
          this.pendingJump = null
          this.scrollToAndHighlight(pj.page, pj.rects)
        }
        return
      }

      // Stream binary PDF chunks cleanly under Orca's 1 MiB JSON IPC cap.
      const totalBytes = info.byteLength
      const merged = new Uint8Array(totalBytes)
      let offset = 0

      while (offset < totalBytes) {
        if (seq !== this.loadSeq) return
        const pct = Math.min(99, Math.round((offset / totalBytes) * 100))
        this.setStatus(`正在读取 PDF  ${pct}%`)
        const chunk = await orca.plugin.request('studio.pdfReadChunk', {
          pdfPath,
          offset,
          length: CHUNK_BYTES
        })
        if (seq !== this.loadSeq) return
        if (!chunk.ok) {
          throw new Error(chunk.error || '文件读取中断')
        }
        if (chunk.byteLength === 0) break
        const bytes = decodeBase64ToUint8Array(chunk.dataBase64)
        merged.set(bytes, offset)
        offset += bytes.byteLength
        if (chunk.done) break
      }

      this.setStatus('正在排版页面…')
      const nextDoc = await this.openPdfJsDocument(merged)
      if (seq !== this.loadSeq) {
        await nextDoc.destroy().catch(() => {})
        return
      }

      await this.teardownCurrentDoc()
      this.pdfDoc = nextDoc
      this.loadedKey = key
      this.pageCount = nextDoc.numPages
      this.currentPage = Math.max(1, Math.min(this.pageCount, this.currentPage))

      // Inspect page 1 dimensions to size all page shells accurately immediately.
      const firstPage = await nextDoc.getPage(1)
      if (seq !== this.loadSeq) return
      const baseVp = firstPage.getViewport({ scale: 1 })
      this.basePageWidth = baseVp.width || 595.28
      this.basePageHeight = baseVp.height || 841.89

      this.buildPageShells()
      this.loading = false
      this.setStatus('')

      if (this.pendingJump) {
        const pj = this.pendingJump
        this.pendingJump = null
        this.scrollToAndHighlight(pj.page, pj.rects)
      } else {
        this.renderVisiblePagesNow()
      }
    } catch (err) {
      if (seq !== this.loadSeq) return
      this.loading = false
      const msg = err instanceof Error ? err.message : String(err)
      this.setStatus(`无法打开 PDF：${msg}`)
    }
  }

  private async openPdfJsDocument(data: Uint8Array): Promise<PDFDocumentProxy> {
    // Keep a copy in case the worker transfers the buffer and fails mid-init.
    const backup = data.slice()
    try {
      const task = pdfjsLib.getDocument({
        data,
        isEvalSupported: false,
        useSystemFonts: true
      })
      return await task.promise
    } catch {
      // Fallback: load worker module directly into main-thread globalThis.pdfjsWorker
      // if isolated-frame CSP blocks `new Worker(...)`.
      await import('./vendor/pdfjs/pdf.worker.min.mjs')
      const retryTask = pdfjsLib.getDocument({
        data: backup,
        isEvalSupported: false,
        useSystemFonts: true
      })
      return await retryTask.promise
    }
  }

  private async teardownCurrentDoc(): Promise<void> {
    if (this.io) {
      this.io.disconnect()
      this.io = null
    }
    for (const slot of this.slots) {
      slot.renderTask?.cancel()
      slot.textLayerTask?.cancel()
    }
    this.slots = []
    this.stackEl.innerHTML = ''
    if (this.pdfDoc) {
      try {
        await this.pdfDoc.destroy()
      } catch {
        // Ignore cleanup error
      }
      this.pdfDoc = null
    }
  }

  private async clearDocument(msg: string): Promise<void> {
    await this.teardownCurrentDoc()
    this.loadedKey = ''
    this.pageCount = 0
    this.currentPage = 1
    this.loading = false
    this.setStatus(msg)
  }

  /** Drop the current document and show a message (e.g. while another PDF is being built). */
  async showMessage(msg: string): Promise<void> {
    this.loadSeq++
    this.activeHighlight = null
    await this.clearDocument(msg)
  }

  /**
   * Persistent, clickable highlighter marks (collaborator comments). Pass an empty
   * list to clear. The layer sits above the text layer, but only the marks take clicks.
   */
  setCommentMarks(
    marks: { id: string; page: number; rects: PdfNormalizedRect[] }[],
    onClick: ((ids: string[], el: HTMLElement) => void) | null
  ): void {
    this.commentMarks = marks
    this.onCommentClick = onClick
    this.paintCommentMarks()
  }

  /** Jump to a comment mark and pulse it. Returns false if it is not on this document. */
  revealCommentMark(id: string): boolean {
    const m = this.commentMarks.find((x) => x.id === id)
    if (!m) return false
    this.scrollToAndHighlight(m.page, m.rects)
    return true
  }

  private paintCommentMarks(): void {
    for (const slot of this.slots) {
      let layer = slot.el.querySelector('.pdf-comment-layer') as HTMLDivElement | null
      const onPage = this.commentMarks.filter((m) => m.page === slot.pageNum)
      if (onPage.length === 0) {
        layer?.remove()
        continue
      }
      if (!layer) {
        layer = document.createElement('div')
        layer.className = 'pdf-comment-layer'
        slot.el.appendChild(layer)
      }
      layer.innerHTML = ''
      for (const m of onPage) {
        for (const r of m.rects) {
          const box = document.createElement('button')
          box.type = 'button'
          box.className = 'pdf-comment-mark'
          box.dataset.cmt = m.id
          box.setAttribute('aria-label', '查看批注')
          box.style.left = `${(r.x0 * 100).toFixed(3)}%`
          box.style.top = `${(r.y0 * 100).toFixed(3)}%`
          box.style.width = `${(Math.max(0.006, r.x1 - r.x0) * 100).toFixed(3)}%`
          box.style.height = `${(Math.max(0.006, r.y1 - r.y0) * 100).toFixed(3)}%`
          box.addEventListener('click', (ev) => {
            ev.stopPropagation()
            // Overlapping comments share the click
            const rect = box.getBoundingClientRect()
            const hits = new Set<string>()
            layer!.querySelectorAll('.pdf-comment-mark').forEach((other) => {
              const o = (other as HTMLElement).getBoundingClientRect()
              if (o.left < rect.right && o.right > rect.left && o.top < rect.bottom && o.bottom > rect.top) {
                hits.add((other as HTMLElement).dataset.cmt || '')
              }
            })
            hits.delete('')
            this.onCommentClick?.([...hits], box)
          })
          layer.appendChild(box)
        }
      }
    }
  }

  private computeDisplayScale(rawWidth: number): number {
    const availW = Math.max(260, (this.scrollEl.clientWidth || 560) - 44)
    const fitScale = availW / Math.max(200, rawWidth)
    return Math.max(0.45, Math.min(3.0, fitScale * this.userZoom))
  }

  private buildPageShells(): void {
    this.stackEl.innerHTML = ''
    this.slots = []
    this.lastContainerWidth = this.scrollEl.clientWidth

    const frag = document.createDocumentFragment()
    const scale = this.computeDisplayScale(this.basePageWidth)
    const wPx = Math.floor(this.basePageWidth * scale)
    const hPx = Math.floor(this.basePageHeight * scale)

    for (let p = 1; p <= this.pageCount; p++) {
      const slotEl = document.createElement('div')
      slotEl.className = 'pdf-page-slot'
      slotEl.dataset.pdfPageSlot = String(p)
      slotEl.style.width = `${wPx}px`
      slotEl.style.height = `${hPx}px`
      slotEl.style.setProperty('--scale-factor', String(scale))
      slotEl.style.setProperty('--total-scale-factor', String(scale))
      slotEl.style.setProperty('--scale-round-x', '1px')
      slotEl.style.setProperty('--scale-round-y', '1px')

      const canvas = document.createElement('canvas')
      canvas.className = 'pdf-page-canvas'

      const textLayerEl = document.createElement('div')
      textLayerEl.className = 'textLayer'

      const highlightLayerEl = document.createElement('div')
      highlightLayerEl.className = 'pdf-highlight-layer'

      const badge = document.createElement('span')
      badge.className = 'pdf-page-badge'
      badge.textContent = `${p}`

      slotEl.appendChild(canvas)
      slotEl.appendChild(textLayerEl)
      slotEl.appendChild(highlightLayerEl)
      slotEl.appendChild(badge)

      frag.appendChild(slotEl)
      this.slots.push({
        pageNum: p,
        el: slotEl,
        canvas,
        textLayerEl,
        highlightLayerEl,
        renderedScale: 0,
        rendering: false,
        renderTask: null,
        textLayerTask: null,
        lastTouched: 0,
        rawWidth: this.basePageWidth,
        rawHeight: this.basePageHeight
      })
    }

    this.stackEl.appendChild(frag)
    this.attachIntersectionObserver()

    if (this.activeHighlight) {
      this.paintHighlights(this.activeHighlight.page, this.activeHighlight.rects, false)
    }
    this.paintCommentMarks()
  }

  private attachIntersectionObserver(): void {
    if (this.io) this.io.disconnect()
    if (typeof IntersectionObserver === 'undefined') return

    this.io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const pageNum = Number((entry.target as HTMLElement).dataset.pdfPageSlot || '0')
          if (pageNum >= 1) {
            void this.ensurePageRendered(pageNum)
          }
        }
      },
      {
        root: this.scrollEl,
        rootMargin: '550px 0px 550px 0px',
        threshold: 0.01
      }
    )

    for (const slot of this.slots) {
      this.io.observe(slot.el)
    }
  }

  private relayoutAllSlots(): void {
    for (const slot of this.slots) {
      const scale = this.computeDisplayScale(slot.rawWidth)
      const wPx = Math.floor(slot.rawWidth * scale)
      const hPx = Math.floor(slot.rawHeight * scale)
      slot.el.style.width = `${wPx}px`
      slot.el.style.height = `${hPx}px`
      slot.el.style.setProperty('--scale-factor', String(scale))
      slot.el.style.setProperty('--total-scale-factor', String(scale))
      // Invalidate previous scale so visible slots re-render crisply
      slot.renderedScale = 0
    }
    this.renderVisiblePagesNow()
  }

  private renderVisiblePagesNow(): void {
    const start = Math.max(1, this.currentPage - 1)
    const end = Math.min(this.pageCount, this.currentPage + 2)
    for (let p = start; p <= end; p++) {
      void this.ensurePageRendered(p)
    }
  }

  private async ensurePageRendered(pageNum: number): Promise<void> {
    if (!this.pdfDoc) return
    const slot = this.slots[pageNum - 1]
    if (!slot) return

    const targetScale = this.computeDisplayScale(slot.rawWidth)
    slot.lastTouched = Date.now()

    if (slot.renderedScale > 0 && Math.abs(slot.renderedScale - targetScale) < 0.015) {
      return
    }
    if (slot.rendering) return

    slot.rendering = true
    let page: PDFPageProxy | null = null
    try {
      page = await this.pdfDoc.getPage(pageNum)
      if (!this.pdfDoc || this.slots[pageNum - 1] !== slot) return

      const rawVp = page.getViewport({ scale: 1 })
      slot.rawWidth = rawVp.width || this.basePageWidth
      slot.rawHeight = rawVp.height || this.basePageHeight

      const scale = this.computeDisplayScale(slot.rawWidth)
      const viewport = page.getViewport({ scale })
      const cssW = Math.floor(viewport.width)
      const cssH = Math.floor(viewport.height)

      slot.el.style.width = `${cssW}px`
      slot.el.style.height = `${cssH}px`
      slot.el.style.setProperty('--scale-factor', String(scale))
      slot.el.style.setProperty('--total-scale-factor', String(scale))

      const dpr = Math.min(window.devicePixelRatio || 1, 2.2)
      const canvas = slot.canvas
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr))
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr))
      canvas.style.width = `${cssW}px`
      canvas.style.height = `${cssH}px`

      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return

      slot.renderTask?.cancel()
      const renderTask = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
      })
      slot.renderTask = renderTask
      await renderTask.promise
      slot.renderTask = null

      if (!this.pdfDoc || this.slots[pageNum - 1] !== slot) return

      // Render real selectable TextLayer cleanly on top of the canvas
      slot.textLayerTask?.cancel()
      slot.textLayerEl.innerHTML = ''
      const textContent = await page.getTextContent()
      if (!this.pdfDoc || this.slots[pageNum - 1] !== slot) return

      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: textContent,
        container: slot.textLayerEl,
        viewport
      })
      slot.textLayerTask = textLayer
      await textLayer.render()
      slot.textLayerTask = null

      slot.renderedScale = scale
      this.evictDistantPages()
    } catch (err) {
      const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : ''
      if (name !== 'RenderingCancelledException' && name !== 'AbortException') {
        // Keep slot usable even if one page hits an unexpected font glitch
      }
    } finally {
      slot.rendering = false
      if (page) {
        try {
          page.cleanup()
        } catch {
          // Ignore
        }
      }
    }
  }

  private evictDistantPages(): void {
    const rendered = this.slots.filter((s) => s.renderedScale > 0 && !s.rendering)
    if (rendered.length <= MAX_RENDERED_PAGES) return

    rendered.sort(
      (a, b) =>
        Math.abs(b.pageNum - this.currentPage) - Math.abs(a.pageNum - this.currentPage) ||
        a.lastTouched - b.lastTouched
    )
    const toEvict = rendered.slice(0, rendered.length - MAX_RENDERED_PAGES)
    for (const slot of toEvict) {
      if (Math.abs(slot.pageNum - this.currentPage) <= 3) continue
      slot.canvas.width = 1
      slot.canvas.height = 1
      slot.textLayerEl.innerHTML = ''
      slot.renderedScale = 0
    }
  }

  scrollToPage(pageNum: number, behavior: ScrollBehavior = 'smooth'): void {
    if (this.pageCount <= 0) return
    const target = Math.max(1, Math.min(this.pageCount, pageNum))
    const slot = this.slots[target - 1]
    if (!slot) return

    this.currentPage = target
    this.emitState()

    const top = Math.max(0, slot.el.offsetTop - 16)
    this.scrollEl.scrollTo({ top, behavior })
    void this.ensurePageRendered(target)
    if (target > 1) void this.ensurePageRendered(target - 1)
    if (target < this.pageCount) void this.ensurePageRendered(target + 1)
  }

  /**
   * Jump smoothly to the exact page & vertical location of matched bounding
   * boxes and render luminous Overleaf-style sync highlights over them.
   */
  scrollToAndHighlight(pageNum: number, rects: PdfNormalizedRect[] = []): void {
    if (!this.pdfDoc || this.slots.length === 0) {
      this.pendingJump = { page: pageNum, rects }
      return
    }
    const target = Math.max(1, Math.min(this.pageCount, pageNum))
    const slot = this.slots[target - 1]
    if (!slot) return

    this.currentPage = target
    this.activeHighlight = { page: target, rects }
    this.emitState()

    // Compute exact Y position inside the page slot
    let focusFractionY = 0.08
    if (rects.length > 0) {
      const minY = Math.min(...rects.map((r) => r.y0))
      focusFractionY = Math.max(0, Math.min(0.95, minY))
    }

    const slotHeight = slot.el.offsetHeight || Math.floor(slot.rawHeight * this.computeDisplayScale(slot.rawWidth))
    const targetDocY = slot.el.offsetTop + slotHeight * focusFractionY
    const desiredScrollTop = Math.max(0, targetDocY - this.scrollEl.clientHeight * 0.28)

    this.scrollEl.scrollTo({ top: desiredScrollTop, behavior: 'smooth' })
    this.paintHighlights(target, rects, true)

    void this.ensurePageRendered(target)
    if (target > 1) void this.ensurePageRendered(target - 1)
    if (target < this.pageCount) void this.ensurePageRendered(target + 1)
  }

  private paintHighlights(pageNum: number, rects: PdfNormalizedRect[], animate: boolean): void {
    for (const slot of this.slots) {
      slot.highlightLayerEl.innerHTML = ''
    }
    const slot = this.slots[pageNum - 1]
    if (!slot) return

    if (rects.length === 0) {
      // Subtle top-border flash on the page when only page number was resolved
      slot.el.classList.remove('pdf-page-flash')
      void slot.el.offsetWidth
      slot.el.classList.add('pdf-page-flash')
      return
    }

    const frag = document.createDocumentFragment()
    for (const r of rects) {
      const box = document.createElement('div')
      box.className = animate ? 'pdf-sync-highlight pulse' : 'pdf-sync-highlight'
      const x0 = Math.max(0, Math.min(1, r.x0))
      const y0 = Math.max(0, Math.min(1, r.y0))
      const w = Math.max(0.01, Math.min(1 - x0, r.x1 - x0))
      const h = Math.max(0.008, Math.min(1 - y0, r.y1 - y0))
      box.style.left = `${(x0 * 100).toFixed(3)}%`
      box.style.top = `${(y0 * 100).toFixed(3)}%`
      box.style.width = `${(w * 100).toFixed(3)}%`
      box.style.height = `${(h * 100).toFixed(3)}%`
      frag.appendChild(box)
    }
    slot.highlightLayerEl.appendChild(frag)
  }

  private onScroll(): void {
    if (this.scrollRaf !== null) return
    this.scrollRaf = window.requestAnimationFrame(() => {
      this.scrollRaf = null
      this.updateCurrentPageFromScroll()
    })
  }

  private updateCurrentPageFromScroll(): void {
    if (this.slots.length === 0) return
    const viewTop = this.scrollEl.scrollTop
    const focusY = viewTop + this.scrollEl.clientHeight * 0.3

    let bestPage = this.currentPage
    let bestDist = Infinity
    for (const slot of this.slots) {
      const top = slot.el.offsetTop
      const bottom = top + slot.el.offsetHeight
      if (focusY >= top && focusY <= bottom) {
        bestPage = slot.pageNum
        break
      }
      const dist = Math.min(Math.abs(focusY - top), Math.abs(focusY - bottom))
      if (dist < bestDist) {
        bestDist = dist
        bestPage = slot.pageNum
      }
    }

    if (bestPage !== this.currentPage) {
      this.currentPage = bestPage
      this.emitState()
    }
  }

  private setStatus(text: string): void {
    this.statusText = text
    this.statusEl.textContent = text
    this.statusEl.style.display = text ? 'block' : 'none'
    this.emitState()
  }

  private emitState(): void {
    this.callbacks.onStateChange({
      currentPage: this.currentPage,
      pageCount: this.pageCount,
      zoom: this.userZoom,
      loading: this.loading,
      statusText: this.statusText
    })
  }

  /**
   * Call when the PDF pane transitions from hidden -> visible so container width
   * is recalculated cleanly.
   */
  handlePaneRevealed(): void {
    const w = this.scrollEl.clientWidth
    if (w >= 120 && Math.abs(w - this.lastContainerWidth) >= 12 && this.pdfDoc && this.slots.length > 0) {
      this.lastContainerWidth = w
      this.relayoutAllSlots()
    } else if (this.pdfDoc && this.slots.length > 0) {
      this.renderVisiblePagesNow()
    }
  }

  dispose(): void {
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer)
    if (this.scrollRaf !== null) window.cancelAnimationFrame(this.scrollRaf)
    this.ro?.disconnect()
    void this.teardownCurrentDoc()
  }
}
