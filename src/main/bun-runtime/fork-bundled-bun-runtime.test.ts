// Fork: this build runs only the orca-runtime packaged with it, whatever stock Orca published or cached.
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '#shared/app-lifecycle/app-environment'
import {
  resolveDaemonJitRuntimePath,
  resolveDesktopBunAotRuntimePath,
  resolveStagedHelperBunAotRuntimePath,
  setInstalledBunAotRuntimePath,
  setStagedBunAotHelperResolver
} from '#shared/runtime/desktop-bun-aot-runtime'
import type { Store } from '../persistence/loading-store/store'

const VERSION = '1.4.326'
const app = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => app.dir, getVersion: () => VERSION, once: () => {} },
  ipcMain: { handle: () => {} }
}))
vi.mock('../telemetry/client', () => ({ track: () => {} }))
vi.mock('../daemon/executable-host/macos/macos-daemon-jit-usability', () => ({
  isMacDaemonJitUsable: () => true,
  onMacDaemonJitUsable: () => {}
}))

const platform = process.platform
const downloaded = () => join(app.dir, 'runtime', 'bun-aot', VERSION, 'orca-runtime')
const cliMarker = () => join(dirname(downloaded()), '.cli-enabled')
const bundled = () => join(app.dir, 'resources', 'runtime', 'bun-aot', 'orca-runtime')
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )
let asked: string[] = []
let served: Record<string, string> = {}

async function putRuntime(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '#!/bin/sh\n', { mode: 0o755 })
  await writeFile(`${path}.libsqlite3.dylib`, '')
}

/** Stock Orca's policies, cached in the profile it shares with the fork and served again by GitHub. */
async function stockPolicies(shared: object): Promise<void> {
  const all = { rolloutPercent: 100 }
  const helpers = {
    'terminal-daemon': all,
    'macos-computer-sidecar': all,
    'linux-daemon-v4': all,
    'macos-daemon-v4': all
  }
  served = {
    'bun-aot-policy-v2': JSON.stringify({ revision: 99, ...shared }),
    'bun-aot-staged-helpers-policy': JSON.stringify({ revision: 99, helpers })
  }
  for (const [name, text] of Object.entries(served)) {
    await writeFile(join(app.dir, `${name}-stable.json`), text)
  }
}

/** Boots what the app boots, then lets its live updates and background downloads run. */
async function boot(settings: Record<string, unknown> = {}) {
  vi.resetModules()
  const { setMainHttpClient } = await import('../network/http-client')
  setMainHttpClient({
    fetch: async (url) => {
      asked.push(url)
      const policy = url.includes('/staged-helpers/')
        ? served['bun-aot-staged-helpers-policy']
        : served['bun-aot-policy-v2']
      return url.includes('/bun-aot-policy/')
        ? new Response(policy)
        : new Response('', { status: 404 })
    },
    proxySession: () => null
  })
  const { startBunAotRuntimeLifecycle } = await import('../ipc/bun-aot-runtime')
  const { scheduleBunAotPolicyLiveUpdates } = await import('./bun-aot-runtime-early-safety')
  const { prestageBunAotRuntimeForUpdate } = await import('./bun-aot-runtime-lifecycle')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the Bun runtime reads only these members.
  const store = {
    getSettings: () => settings,
    updateSettings: () => {},
    onSettingsChanged: () => () => {}
  } as unknown as Store
  const manager = await startBunAotRuntimeLifecycle(store)
  scheduleBunAotPolicyLiveUpdates({
    store,
    appVersion: VERSION,
    isPackaged: true,
    onWillQuit: () => {}
  })
  await prestageBunAotRuntimeForUpdate('1.4.327')
  await vi.dynamicImportSettled()
  // Quiet downloads wait up to a minute.
  for (let second = 0; second < 80; second += 1) {
    vi.advanceTimersByTime(1000)
    await new Promise(setImmediate)
  }
  return manager
}

beforeEach(async () => {
  app.dir = await mkdtemp(join(tmpdir(), 'orca-bundled-runtime-'))
  asked = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  Object.defineProperty(process, 'resourcesPath', {
    value: join(app.dir, 'resources'),
    configurable: true
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the Bun runtime reads only these members.
  setAppEnvironment({
    isPackaged: () => true,
    getPath: () => app.dir,
    getVersion: () => VERSION,
    onWillQuit: () => {}
  } as never)
})

afterEach(async () => {
  vi.useRealTimers()
  Object.defineProperty(process, 'platform', { value: platform })
  Reflect.deleteProperty(process, 'resourcesPath')
  setInstalledBunAotRuntimePath(null)
  setStagedBunAotHelperResolver(null)
  await rm(app.dir, { recursive: true, force: true })
})

it.each(['linux', 'darwin'] as const)(
  'on %s downloads no stock runtime, and neither runs nor keeps one downloaded before',
  async (os) => {
    Object.defineProperty(process, 'platform', { value: os })
    await stockPolicies({ rolloutPercent: 100 })
    await putRuntime(downloaded())
    await writeFile(cliMarker(), '1\n')

    const manager = await boot({ experimentalBunAotRuntime: true })
    await manager.install()

    expect(resolveDesktopBunAotRuntimePath()).toBeNull()
    expect(await exists(downloaded())).toBe(false)
    expect(await exists(cliMarker())).toBe(false)
    expect(asked.filter((url) => url.includes('/releases/download/'))).toEqual([])
  }
)

it.each([{ killSwitch: true }, { rolloutPercent: 0 }])(
  'runs the packaged runtime whatever stock Orca’s policy says: %o',
  async (policy) => {
    await stockPolicies(policy)
    await putRuntime(bundled())

    const manager = await boot()

    expect(asked.filter((url) => url.includes('/bun-aot-policy/v2/'))).toEqual([])
    expect(resolveDesktopBunAotRuntimePath()).toBe(bundled())
    expect(await manager.getStatus()).toMatchObject({
      state: 'ready',
      bundled: true,
      killSwitched: false
    })
    expect(await exists(cliMarker())).toBe(true)
    // Those helpers are off without a policy, so no policy starts them on it.
    expect(resolveStagedHelperBunAotRuntimePath('terminal-daemon')).toBeNull()
    expect(resolveStagedHelperBunAotRuntimePath('macos-computer-sidecar')).toBeNull()
    expect(resolveDaemonJitRuntimePath()).toBeNull()
  }
)

it('leaves the packaged runtime off for someone who turned it off', async () => {
  await stockPolicies({ rolloutPercent: 100 })
  await putRuntime(bundled())
  await mkdir(dirname(cliMarker()), { recursive: true })
  await writeFile(cliMarker(), '1\n')

  await boot({ experimentalBunAotRuntimeOptOut: true })

  expect(resolveDesktopBunAotRuntimePath()).toBeNull()
  expect(await exists(cliMarker())).toBe(false)
})
