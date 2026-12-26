import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { createDetachedNativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import type { UpdaterSetupOptions } from './updater-setup'

const loadUpdaterService = vi.fn<() => Promise<unknown>>(() => new Promise<never>(() => {}))
const electronApp = Object.assign(new EventEmitter(), { getVersion: () => '1.0.0' })

vi.mock('electron', () => ({ app: electronApp }))
vi.mock('../../window/app-window-registry', () => ({ mainWindow: () => null }))
vi.mock('../../startup/diagnostics/startup-diagnostics', () => ({ logStartupMilestone: vi.fn() }))
vi.mock('../../orca-profiles/cloud-auth/active-team-capabilities', () => ({
  getActiveTeamCapabilities: () => undefined,
  onTeamCapabilitiesInvalidated: () => () => {}
}))
vi.mock('../../orca-profiles/profile-storage-paths', () => ({}))
vi.mock('../updater-service-slot', () => ({ loadUpdaterService }))
vi.mock('../releases/updater-emergency-policy', () => ({
  getEmergencyUpdateFloor: () => null,
  watchEmergencyUpdateFloor: () => () => {}
}))
vi.mock('../releases/updater-release-policy', () => ({ applyEmergencyUpdateFloor: () => null }))

describe('scheduleMainWindowAutoUpdaterSetup', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    loadUpdaterService.mockReset()
    electronApp.removeAllListeners()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  async function scheduleForShownWindow(): Promise<EventEmitter> {
    const { scheduleMainWindowAutoUpdaterSetup } = await import('./main-window-updater')
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    scheduleMainWindowAutoUpdaterSetup(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: scheduling reads only once() and isDestroyed()
      window as unknown as BrowserWindow,
      createDetachedNativeSettingsProjection(tmpdir())
    )
    window.emit('ready-to-show')
    return window
  }

  it('blocks stock desktop updates even with no Orca account', async () => {
    let policy: ReturnType<NonNullable<UpdaterSetupOptions['getTeamUpdatePolicy']>> = undefined
    loadUpdaterService.mockResolvedValue({
      setupAutoUpdater: (_window: BrowserWindow, options: UpdaterSetupOptions) => {
        policy = options.getTeamUpdatePolicy?.()
      }
    })
    await scheduleForShownWindow()
    const { ensureAutoUpdaterConfigured } = await import('./main-window-updater')
    await ensureAutoUpdaterConfigured()

    expect(policy).toEqual({ orgIds: [], disableUpdates: true })
  })
})
