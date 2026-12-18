export const GlobalWorkerOptions: {
  workerSrc: string
}

export interface PageViewport {
  width: number
  height: number
  scale: number
  rotation: number
  rawDims: { pageWidth: number; pageHeight: number }
}

export interface RenderTask {
  promise: Promise<void>
  cancel(): void
}

export interface PDFPageProxy {
  pageNumber: number
  getViewport(params: { scale: number; rotation?: number }): PageViewport
  render(params: {
    canvasContext: CanvasRenderingContext2D
    viewport: PageViewport
    transform?: number[]
  }): RenderTask
  getTextContent(): Promise<unknown>
  cleanup(): void
}

export interface PDFDocumentProxy {
  numPages: number
  getPage(pageNumber: number): Promise<PDFPageProxy>
  destroy(): Promise<void>
}

export interface PDFDocumentLoadingTask {
  promise: Promise<PDFDocumentProxy>
  destroy(): Promise<void>
}

export function getDocument(src: {
  data: Uint8Array
  isEvalSupported?: boolean
  useSystemFonts?: boolean
}): PDFDocumentLoadingTask

export class TextLayer {
  constructor(params: {
    textContentSource: unknown
    container: HTMLElement
    viewport: PageViewport
  })
  render(): Promise<void>
  cancel(): void
}
