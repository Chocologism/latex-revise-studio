import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveOrcaBin } from './refinement-runner'

const execFileAsync = promisify(execFile)
const MANIFEST_ID = 'latex-revise-studio'

let cachedPluginKey: string | null = null

/**
 * Derive plugin key from install directory layout when loaded as an installed plugin, e.g.:
 *   .../Orca/plugins/Chocologism.latex-revise-studio/0.3.0/... -> "Chocologism.latex-revise-studio"
 */
export function inferPluginKeyFromPath(moduleFilePath: string): string | null {
  const norm = moduleFilePath.replace(/\\/g, '/')
  const m = /\/plugins\/([A-Za-z0-9_-]+\.latex-revise-studio)(?:\/|$)/.exec(norm)
  return m ? m[1] : null
}

/**
 * Dynamically resolve the active Orca plugin key (`Chocologism.latex-revise-studio` when installed
 * from GitHub, `local.latex-revise-studio` during local dev, or any custom publisher).
 */
export async function resolvePluginKey(forceRefresh = false): Promise<string> {
  if (cachedPluginKey && !forceRefresh) return cachedPluginKey

  // 1. Fast path: infer directly from Orca's installed plugin directory layout
  try {
    const selfPath = fileURLToPath(import.meta.url)
    const fromPath = inferPluginKeyFromPath(selfPath)
    if (fromPath) {
      cachedPluginKey = fromPath
      return fromPath
    }
  } catch {
    // ignore
  }

  // 2. Ask `orca plugin list --json` for the live registered plugin matching this manifest ID
  try {
    const orcaBin = resolveOrcaBin()
    const { stdout } = await execFileAsync(orcaBin, ['plugin', 'list', '--json'], {
      timeout: 8_000,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: {
        plugins?: {
          pluginKey?: string
          status?: string
          isDev?: boolean
          repository?: string
        }[]
      }
    }
    const matches = (parsed.result?.plugins ?? []).filter((p) => {
      const k = p.pluginKey ?? ''
      return k === MANIFEST_ID || k.endsWith(`.${MANIFEST_ID}`)
    })
    // Prefer running plugin, then dev match if running from source tree, else first enabled match
    const selfDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
    const hasLocalGit = fs.existsSync(path.join(selfDir, '.git'))
    const preferred =
      matches.find((p) => p.status === 'running' && (hasLocalGit ? p.isDev : !p.isDev)) ??
      matches.find((p) => p.status === 'running') ??
      matches.find((p) => (hasLocalGit ? p.isDev : !p.isDev)) ??
      matches[0]
    if (preferred?.pluginKey) {
      cachedPluginKey = preferred.pluginKey
      return preferred.pluginKey
    }
  } catch {
    // Fallback below
  }

  cachedPluginKey = `local.${MANIFEST_ID}`
  return cachedPluginKey
}

export function resetCachedPluginKey(): void {
  cachedPluginKey = null
}
