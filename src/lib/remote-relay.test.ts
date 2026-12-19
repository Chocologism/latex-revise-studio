import { assert, test } from 'orca/testing'
import { PairedServerRelay, type RelayCommandRunner } from './remote-relay'

test('PairedServerRelay resolves remote host plugin key instead of reusing local client key', async () => {
  const calls: string[][] = []
  const runCmd: RelayCommandRunner = async (_cmd, args) => {
    calls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      assert.ok(args.includes('--environment'))
      assert.ok(args.includes('paired-workstation'))
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            plugins: [
              { pluginKey: 'stablyai.orca-latex', status: 'idle', isDev: false },
              { pluginKey: 'local.latex-revise-studio', status: 'running', isDev: true }
            ]
          }
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'dev' && args[2] === 'request') {
      assert.equal(args[3], 'local.latex-revise-studio')
      assert.equal(args[4], 'studio.pdfInfo')
      return {
        stdout: JSON.stringify({ exists: true, path: '/remote/doc.pdf', pageCount: 12, byteLength: 1024, mtimeMs: 100 })
      }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const relay = new PairedServerRelay({ runCmd, getOrcaBin: () => 'orca' })
  const res = await relay.request<{ exists: boolean; pageCount: number }>('paired-workstation', 'studio.pdfInfo', {
    pdfPath: '/remote/doc.pdf'
  })
  assert.equal(res.exists, true)
  assert.equal(res.pageCount, 12)
  assert.equal(calls.length, 2)

  // Second request hits the 30s per-environment cache without re-listing plugins
  await relay.request('paired-workstation', 'studio.pdfInfo', { pdfPath: '/remote/doc.pdf' })
  assert.equal(calls.length, 3)
})

test('PairedServerRelay prefers a paired environment with reachable plugin service over headless compute hosts', async () => {
  const runCmd: RelayCommandRunner = async (_cmd, args) => {
    if (args[0] === 'host' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            hosts: [
              { kind: 'environment', id: 'env-hpc', name: 'hpc-node' },
              { kind: 'environment', id: 'env-mac', name: 'workstation-mac' }
            ]
          }
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'list') {
      const envIdx = args.indexOf('--environment')
      const env = args[envIdx + 1]
      if (env === 'hpc-node') {
        throw new Error('Plugin service is not available on this runtime')
      }
      if (env === 'workstation-mac') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              plugins: [{ pluginKey: 'local.latex-revise-studio', status: 'running', isDev: true }]
            }
          })
        }
      }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const relay = new PairedServerRelay({ runCmd, getOrcaBin: () => 'orca' })
  const picked = await relay.resolveRemoteEnvForPath('/nonexistent/remote/paper/main.tex')
  assert.equal(picked, 'workstation-mac')
})

test('PairedServerRelay emits clear diagnostic when remote host only has non-dev installed plugin and invalidates cache on dev errors', async () => {
  let remoteIsDev = false
  let listCount = 0
  const runCmd: RelayCommandRunner = async (_cmd, args) => {
    if (args[0] === 'plugin' && args[1] === 'list') {
      listCount += 1
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            plugins: [
              {
                pluginKey: remoteIsDev ? 'local.latex-revise-studio' : 'chocologism.latex-revise-studio',
                status: 'running',
                isDev: remoteIsDev
              }
            ]
          }
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'dev' && args[2] === 'request') {
      throw new Error('That is not a loaded development plugin.')
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const relay = new PairedServerRelay({ runCmd, getOrcaBin: () => 'orca' })
  await assert.rejects(
    () => relay.request('remote-host', 'studio.discover', {}),
    /orca plugin dev load/
  )
  assert.equal(listCount, 1)

  // Force refresh after dev load, then verify a dev-plugin error invalidates cache
  remoteIsDev = true
  const resolved = await relay.resolveRemotePluginKey('remote-host', true)
  assert.equal(resolved.pluginKey, 'local.latex-revise-studio')
  assert.equal(listCount, 2)

  await assert.rejects(() => relay.request('remote-host', 'studio.discover', {}), /not a loaded development plugin/)
  // Next resolve should re-query because the error invalidated cache
  await relay.resolveRemotePluginKey('remote-host')
  assert.equal(listCount, 3)
})
