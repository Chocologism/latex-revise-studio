export interface KatexOptions {
  displayMode?: boolean
  throwOnError?: boolean
  errorColor?: string
  macros?: Record<string, string>
  strict?: boolean | 'ignore' | 'warn' | 'error'
  trust?: boolean
  output?: 'html' | 'mathml' | 'htmlAndMathml'
}

declare const katex: {
  renderToString(tex: string, options?: KatexOptions): string
}

export default katex
