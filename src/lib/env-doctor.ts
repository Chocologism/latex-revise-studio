import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { ConcreteRunnerMode, EnvCheckItem, EnvDoctorReport, LatexEngineSetting } from '../types'
import { resolvePythonBin } from './pdf-bridge'
import { listAvailableOrcaBots, resolveOrcaBin } from './refinement-runner'

const execFileAsync = promisify(execFile)

const EXTRA_PATHS = [
  '/opt/homebrew/bin',
  '/Library/TeX/texbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin'
]

export function augmentedPathEnv(): NodeJS.ProcessEnv {
  const cur = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  return { ...process.env, PATH: [...new Set([...EXTRA_PATHS, ...cur])].join(path.delimiter) }
}

async function probeBinary(
  cmd: string,
  args: string[],
  extraCandidates: string[] = []
): Promise<{ ok: boolean; detail?: string }> {
  const env = augmentedPathEnv()
  const candidates = [cmd, ...extraCandidates.filter((p) => fs.existsSync(p))]
  for (const bin of candidates) {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        env,
        timeout: 4_000,
        maxBuffer: 512 * 1024
      })
      const firstLine = `${stdout}\n${stderr}`
        .split('\n')
        .map((s) => s.trim())
        .find(Boolean)
      return { ok: true, detail: firstLine ? firstLine.slice(0, 80) : bin }
    } catch {
      // try next candidate
    }
  }
  return { ok: false }
}

function findLatexdiffCandidates(): string[] {
  const out = [
    '/opt/homebrew/opt/texlive/share/texmf-dist/scripts/latexdiff/latexdiff.pl',
    '/Library/TeX/texbin/latexdiff'
  ]
  const cellar = '/opt/homebrew/Cellar/texlive'
  if (fs.existsSync(cellar)) {
    try {
      for (const ver of fs.readdirSync(cellar).sort().reverse()) {
        out.push(path.join(cellar, ver, 'share/texmf-dist/scripts/latexdiff/latexdiff.pl'))
      }
    } catch {
      // ignore
    }
  }
  return out
}

export async function detectAvailableAiEngine(
  preferredMode: 'auto' | 'orca-bot' | 'claude' | 'codex' | 'none' = 'auto'
): Promise<{
  engine: ConcreteRunnerMode | 'none'
  availableBotsCount: number
  hasClaude: boolean
  hasCodex: boolean
}> {
  const [botsRes, claudeRes, codexRes] = await Promise.all([
    listAvailableOrcaBots(resolveOrcaBin(), 5_000).catch(() => []),
    probeBinary('claude', ['--version'], ['/opt/homebrew/bin/claude', '/usr/local/bin/claude']),
    probeBinary('codex', ['--version'], ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'])
  ])

  const availableBotsCount = botsRes.length
  const hasClaude = claudeRes.ok
  const hasCodex = codexRes.ok

  if (preferredMode === 'none') {
    return { engine: 'none', availableBotsCount, hasClaude, hasCodex }
  }
  if (preferredMode === 'orca-bot') {
    return { engine: availableBotsCount > 0 ? 'orca-bot' : 'none', availableBotsCount, hasClaude, hasCodex }
  }
  if (preferredMode === 'claude') {
    return { engine: hasClaude ? 'claude' : 'none', availableBotsCount, hasClaude, hasCodex }
  }
  if (preferredMode === 'codex') {
    return { engine: hasCodex ? 'codex' : 'none', availableBotsCount, hasClaude, hasCodex }
  }

  // auto priority: Orca Bot -> Claude CLI -> Codex CLI -> pure-diff mode ('none')
  const engine: ConcreteRunnerMode | 'none' =
    availableBotsCount > 0 ? 'orca-bot' : hasClaude ? 'claude' : hasCodex ? 'codex' : 'none'
  return { engine, availableBotsCount, hasClaude, hasCodex }
}

export async function runEnvDoctor(
  preferredMode: 'auto' | 'orca-bot' | 'claude' | 'codex' | 'none' = 'auto'
): Promise<EnvDoctorReport> {
  const pythonBin = resolvePythonBin()
  const [gitRes, latexmkRes, latexdiffRes, pyRes, pymupdfRes, aiRes] = await Promise.all([
    probeBinary('git', ['--version']),
    probeBinary('latexmk', ['--version'], ['/Library/TeX/texbin/latexmk', '/opt/homebrew/bin/latexmk']),
    probeBinary('latexdiff', ['--version'], findLatexdiffCandidates()),
    probeBinary(pythonBin, ['--version']),
    probeBinary(pythonBin, ['-c', 'import pymupdf; print(pymupdf.__doc__ or pymupdf.version[0])']),
    detectAvailableAiEngine(preferredMode)
  ])

  const items: EnvCheckItem[] = [
    {
      id: 'git',
      label: 'Git',
      ok: gitRes.ok,
      detail: gitRes.detail,
      installHint: 'brew install git  # or https://git-scm.com'
    },
    {
      id: 'latexmk',
      label: 'latexmk (TeX Live / MacTeX)',
      ok: latexmkRes.ok,
      optional: true,
      detail: latexmkRes.detail,
      installHint: 'brew install --cask mactex-no-gui  # or apt install texlive-full'
    },
    {
      id: 'latexdiff',
      label: 'latexdiff',
      ok: latexdiffRes.ok,
      optional: true,
      detail: latexdiffRes.detail,
      installHint: 'tlmgr install latexdiff  # included in TeX Live / MacTeX'
    },
    {
      id: 'ai',
      label: 'AI Refinement Engine',
      ok: aiRes.engine !== 'none',
      optional: true,
      detail:
        aiRes.engine === 'orca-bot'
          ? `Orca Bot (${aiRes.availableBotsCount})`
          : aiRes.engine === 'claude'
            ? 'Claude Code CLI'
            : aiRes.engine === 'codex'
              ? 'Codex CLI'
              : 'Pure Diff/PDF mode',
      installHint: 'Create an Orca Bot, or install Claude Code / Codex CLI'
    },
    {
      id: 'python3',
      label: 'Python 3 (Cloud Sync)',
      ok: pyRes.ok,
      optional: true,
      detail: pyRes.detail,
      installHint: 'brew install python3'
    },
    {
      id: 'pymupdf',
      label: 'PyMuPDF (SyncTeX Accelerator)',
      ok: pymupdfRes.ok,
      optional: true,
      detail: pymupdfRes.ok ? pymupdfRes.detail : 'Optional (PDF.js fallback active)',
      installHint: 'python3 -m pip install pymupdf'
    }
  ]

  return {
    checkedAt: Date.now(),
    resolvedAiEngine: aiRes.engine,
    availableBotsCount: aiRes.availableBotsCount,
    hasPymupdf: pymupdfRes.ok,
    items
  }
}

/**
 * Determine which LaTeX engine (`pdflatex` / `xelatex` / `lualatex`) to use for a manuscript.
 * In `auto` mode, inspects magic `% !TEX program = ...` comments and CJK/Unicode packages.
 */
export function detectLatexEngineForFile(
  mainTexAbsPath: string,
  configured: LatexEngineSetting = 'auto'
): 'pdflatex' | 'xelatex' | 'lualatex' {
  if (configured === 'pdflatex' || configured === 'xelatex' || configured === 'lualatex') {
    return configured
  }
  if (!mainTexAbsPath || !fs.existsSync(mainTexAbsPath)) return 'pdflatex'
  try {
    const head = fs.readFileSync(mainTexAbsPath, 'utf8').slice(0, 8192)
    // Respect explicit TeX magic comment first
    const magic = /^%\s*!TEX\s+(?:TS-)?program\s*=\s*([a-zA-Z]+)/im.exec(head)
    if (magic) {
      const prog = magic[1].toLowerCase()
      if (prog.includes('xelatex')) return 'xelatex'
      if (prog.includes('lualatex')) return 'lualatex'
      if (prog.includes('pdflatex')) return 'pdflatex'
    }
    const uncommented = head.replace(/(?<!\\)%.*$/gm, '')
    if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(luatexja|luacode)\b[^}]*\}/.test(uncommented)) {
      return 'lualatex'
    }
    if (
      /\\documentclass(?:\[[^\]]*\])?\{ctex(?:art|rep|book|beamer)\}/.test(uncommented) ||
      /\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(ctex|xeCJK|fontspec|polyglossia)\b[^}]*\}/.test(uncommented)
    ) {
      return 'xelatex'
    }
  } catch {
    // fallback
  }
  return 'pdflatex'
}
