import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '#shared/app-lifecycle/app-environment'
import { startLinuxServerSelection } from '../../bun-runtime/linux-server-selection'
import { managedServerUpdateDeps } from '../../ssh/host-server/managed-server-update-deps'
import { setSshTargetRegistryStore } from '../../ssh/targets/ssh-target-registry'
import {
  chooseWslOrcadRuntime,
  deployWslOrcadRuntime
} from '../../wsl/orcad/wsl-orcad-runtime-choice'
import { admitWslOrcadUpdate } from '../../wsl/orcad/wsl-orcad-update-admission'
import {
  emptyOrcadActivationRecord,
  type OrcadActivationRecord
} from '../activation/orcad-activation-record'
import { followLinuxServerSelection } from './orcad-bun-after-connect'
import { deployOrcadForHost } from './orcad-bun-deploy'
import { planOrcadUpdateForIntent } from './orcad-managed-update-decision'

const FORK = '1.4.324+aaaaaaaaaaaa'
const STOCK_BUN = '1.4.324+bbbbbbbbbbbb'
const OLD_FORK = '1.4.323+cccccccccccc'

const sent = vi.hoisted((): string[] => [])
vi.mock('../../bun-runtime/bun-aot-staged-rollout', () => ({
  getActiveStagedHelperPolicy: () => ({
    revision: 4,
    helpers: {
      'linux-server': { rolloutPercent: 100 },
      'linux-server-arm64': { rolloutPercent: 100 }
    }
  })
}))
// The host: stock Orca's Bun server is already installed on it, and what is deployed is recorded.
vi.mock('../install/orcad-remote-deploy', () => ({
  deployOrcad: async ({ localOrcadDir }: { localOrcadDir: string }) => {
    sent.push(localOrcadDir)
    return { outcome: 'activated', fullVersion: 'deployed' }
  }
}))
vi.mock('../install/orcad-remote-install', () => ({ installOrcadBundle: async () => {} }))
vi.mock('../install/orcad-remote-preflight', () => ({ preflightInstalledOrcad: async () => {} }))
vi.mock('../install/orcad-node-runtime-install-options', () => ({
  orcadNodeRuntimeInstallOptions: () => ({})
}))
vi.mock(import('../install/remote-versioned-install'), async (original) => ({
  ...(await original()),
  isRemoteInstallComplete: async () => true
}))
vi.mock(import('../activation/orcad-activation-record-store'), async (original) => ({
  ...(await original()),
  readOrcadActivationRecord: async () => serving(FORK)
}))
vi.mock(import('../activation/orcad-runtime-fallback-store'), async (original) => ({
  ...(await original()),
  readOrcadRuntimeFallbackState: async () => ({
    schemaVersion: 1,
    pairs: [],
    crashes: [],
    failed: null
  }),
  recordOrcadRuntimePair: async () => true
}))
vi.mock('./orcad-managed-wake', () => ({
  withReclaimableOrcadFence: async (_slot: unknown, run: () => unknown) => {
    await run()
    return true
  }
}))
vi.mock('../activation/orcad-running-version-adoption', () => ({
  adoptRunningOrcadVersion: async (_slot: unknown, { active }: OrcadActivationRecord) => ({
    version: active,
    readiness: {}
  })
}))

function serving(active: string, activeAppVersion = active.split('+')[0]): OrcadActivationRecord {
  return { ...emptyOrcadActivationRecord(), active, activeAppVersion }
}

function admitWsl(
  record: OrcadActivationRecord,
  candidateVersion: string,
  intent: 'connect' | 'update' | 'force' = 'connect'
) {
  return admitWslOrcadUpdate({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the faked adoption never reads the slot.
    slot: {} as never,
    record,
    candidateVersion,
    appVersion: '1.4.324',
    host: { kind: 'wsl', id: 'wsl:ubuntu' },
    intent
  })
}

it('keeps a different managed build on connect and lets the user replace it with Update', () => {
  const input = {
    record: { ...emptyOrcadActivationRecord(), active: 'fork-build', activeAppVersion: '1.4.322' },
    candidateVersion: 'other-build',
    appVersion: '1.4.322',
    failedBefore: false
  }
  expect(planOrcadUpdateForIntent('connect', input)).toEqual({
    action: 'skip',
    reason: 'other-build'
  })
  expect(planOrcadUpdateForIntent('update', input)).toEqual({ action: 'update' })
})

it('never replaces the server on an SSH connect', async () => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store is only required to exist here.
  setSshTargetRegistryStore({ getTarget: () => undefined } as never)
  const onUpdating = vi.fn()
  await expect(
    managedServerUpdateDeps('/nowhere').autoUpdate('ssh-host', {
      failedBefore: () => false,
      onUpdating
    })
  ).resolves.toEqual({ outcome: 'skipped', reason: 'other-build' })
  expect(onUpdating).not.toHaveBeenCalled()
  setSshTargetRegistryStore(null)
})

it('offers Update on a WSL host that kept another build, unless a newer Orca runs it', async () => {
  await expect(admitWsl(serving(OLD_FORK), FORK)).resolves.toMatchObject({
    action: 'serve',
    version: OLD_FORK,
    deferredUpdate: {
      candidateVersion: FORK,
      code: 'orcad_activation_policy_refused',
      forceable: true
    }
  })
  await expect(admitWsl(serving(STOCK_BUN, '1.4.325'), FORK)).resolves.toMatchObject({
    action: 'serve',
    deferredUpdate: null
  })
})

describe("while Orca's remote policy turns on its own downloaded Bun server", () => {
  let userData = ''
  let forkDir = ''

  beforeEach(async () => {
    sent.length = 0
    userData = await mkdtemp(join(tmpdir(), 'fork-managed-update-'))
    forkDir = join(userData, 'fork-server')
    // Stock Orca of the same version left its download in the profile both share.
    await mkdir(forkDir)
    await writeFile(join(forkDir, '.version'), FORK)
    for (const dir of ['bun-linux-server', 'bun-linux-server-arm64']) {
      const stock = join(userData, dir, '1.4.324')
      await mkdir(join(stock, 'slot'), { recursive: true })
      await writeFile(join(stock, 'server.tar.zst'), 'x')
      await writeFile(
        join(stock, 'server.json'),
        JSON.stringify({
          version: STOCK_BUN,
          bunVersion: '1.3.0',
          slotPath: 'orca-server/orcad',
          packedBytes: 1,
          unpackedBytes: 1,
          unpackedSha256: 'a'.repeat(64)
        })
      )
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these are the only members the choice reads.
    setAppEnvironment({ getPath: () => userData, getVersion: () => '1.4.324' } as never)
    startLinuxServerSelection({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the selection reads only settings.
      store: { getSettings: () => ({}) } as never,
      userDataPath: userData,
      appVersion: '1.4.324'
    })
  })
  afterEach(() => rm(userData, { recursive: true, force: true }))

  const target = (runtime = 'linux-x64-glibc') =>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the faked installs never use the connection.
    ({
      conn: { getTarget: () => ({ id: 'host', label: 'host' }) },
      host: { os: 'linux', pathSeparator: '/' },
      remoteHome: '/home/qa',
      target: runtime,
      localOrcadDir: forkDir
    }) as never

  it.each(['linux-x64-glibc', 'linux-arm64-glibc'])(
    'sends this build to an SSH %s host on Update',
    async (runtime) => {
      await deployOrcadForHost(target(runtime))
      expect(sent).toEqual([forkDir])
    }
  )

  it.each(['connect', 'update', 'force'] as const)(
    'keeps this build on a WSL host on %s',
    async (intent) => {
      const record = serving(FORK)
      const choice = await chooseWslOrcadRuntime(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the choice reads only the host facts given.
        {
          activationRecord: record,
          serverTarget: 'linux-x64-glibc',
          connection: {},
          host: { os: 'linux', pathSeparator: '/' },
          remoteHome: '/home/qa',
          target: { kind: 'wsl', id: 'wsl:ubuntu', distro: 'Ubuntu', label: 'Ubuntu' }
        } as never,
        FORK
      )
      await expect(admitWsl(record, choice.version, intent)).resolves.toMatchObject({
        action: 'deploy'
      })
      await deployWslOrcadRuntime(target(), choice)
      expect(sent).toEqual([forkDir])
    }
  )

  it('never opens a host to install the download beside its server', async () => {
    const withContext = vi.fn(async () => {})
    await followLinuxServerSelection({ environmentId: 'wsl:ubuntu', withContext })
    expect(withContext).not.toHaveBeenCalled()
  })
})
