// The owner's own connector server through the real settings file, connector and RPC dispatcher; only
// the network, the home folder and the runtime around them are stood in for.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type * as Os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { setAppEnvironment } from '#shared/app-lifecycle/app-environment'
import { setSecretStore } from '#shared/secure-storage/secret-store'
import { botHomeFolder, localBotHomeFilesystem } from '../bots/workspaces/bot-home'
import { setMainHttpClient } from '../network/http-client'
import { initializeTeamCapabilities } from '../orca-profiles/cloud-auth/initialize-team-capabilities'
import { getOrcaCloudAuthConfig } from '../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { linkOrcaProfileToCloud } from '../orca-profiles/cloud-auth/profile-cloud-index'
import { signInCloudSession } from '../orca-profiles/cloud-session/profile-cloud-session-owner'
import { startOrcadDesktopPushService } from '../orcad/host-runtime/orcad-desktop-push'
import { ensureActiveOrcaProfile } from '../orca-profiles/profile-index-store'
import { OrcaRuntimeService } from '../runtime/orca-runtime'
import { RpcDispatcher } from '../runtime/rpc/dispatcher'
import { BOT_CONNECTOR_SERVER_METHODS } from '../runtime/rpc/methods/bots/connectors/connector-server'
import { startDesktopPushService } from '../startup/cloud-startup/main-process-push-startup'
import { mainProcessState } from '../startup/main-process-state'
import { createConnectorCloud } from './connector-cloud-install'
import { ConnectorTurnEvents } from './connector-turn-events'
import { fakeSeam } from './fake-connector-seam.test-fixture'
import {
  checkCustomConnectorServer,
  customConnectorListFacts,
  customConnectorServerState,
  ensureCustomConnectorServerLoaded,
  loadCustomConnectorServer,
  saveCustomConnectorServer
} from './custom-connector-server'

const home = vi.hoisted(() => ({ dir: '' }))
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof Os>()),
  homedir: () => home.dir
}))

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }))

const FAR_FUTURE = 4_000_000_000_000
const AUTH = 'https://auth.test'
const OWN = 'https://connector.example.test'
const ORCA_TOKEN = 'orca-access-token'
const OWN_TOKEN = 'own-server-token'
const settingsFile = () => join(home.dir, '.orca', 'custom-connector-server.enc')

let requests: { url: string; token: string | null }[] = []
let refusesToken = false
let quitting = false
let botsWritten: (() => void)[] = []

function signInToOrca(): void {
  vi.stubEnv('ORCA_CLOUD_API_URL', AUTH)
  vi.stubEnv('ORCA_CLOUD_CLIENT_ID', 'client-1')
  const summary = {
    userId: 'ada',
    cloudProfileId: 'cp-ada',
    email: 'ada@example.test',
    linkedAt: 1
  }
  const profileId = ensureActiveOrcaProfile(home.dir).profile.id
  signInCloudSession(profileId, home.dir, {
    accessToken: ORCA_TOKEN,
    refreshToken: 'orca-refresh-token',
    expiresAt: FAR_FUTURE,
    capabilities: { flags: {}, refreshedAt: 1 },
    cloud: summary,
    wakeToken: { token: 'orca-wake-token', expiresAt: FAR_FUTURE }
  })
  linkOrcaProfileToCloud(profileId, summary, home.dir)
}

/** What a restart of Orca installs from the saved settings. */
async function restartedConnector(bots: { id: string; folder: string }[] = []) {
  await loadCustomConnectorServer()
  const runtime = new OrcaRuntimeService()
  vi.spyOn(runtime, 'getExternalConversationSeam').mockReturnValue(fakeSeam().seam)
  vi.spyOn(runtime, 'onBotsWritten').mockImplementation((listener) => {
    botsWritten.push(listener)
    return () => {}
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: createConnectorCloud reads only these, and the hosts below only once it connects.
  const deps = {
    runtime,
    store: {
      getBots: () => bots,
      listAutomations: () => [],
      listAutomationRuns: () => [],
      getSettings: () => ({})
    },
    userDataPath: home.dir,
    kind: 'desktop',
    isFenced: () => quitting,
    gitHubInstallations: { onChange: () => {} },
    google: {
      refresh: async () => {},
      botsWritten: async (hello: () => void) => hello(),
      works: () => false,
      onChange: () => {}
    },
    webhooks: { pausing: () => false, helloAnswered: () => {}, onConfirmed: () => {} }
  } as unknown as Parameters<typeof createConnectorCloud>[0]
  return createConnectorCloud(deps)
}

beforeEach(() => {
  home.dir = mkdtempSync(join(tmpdir(), 'orca-custom-connector-'))
  requests = []
  refusesToken = false
  quitting = false
  botsWritten = []
  vi.stubEnv('ORCA_CLOUD_API_URL', '')
  vi.stubEnv('ORCA_CLOUD_CLIENT_ID', '')
  vi.stubEnv('ORCA_CONNECTOR_URL', '')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only these are read here.
  setAppEnvironment({
    isPackaged: () => false,
    getVersion: () => '1.0.0',
    getPath: () => home.dir,
    onWillQuit: () => {}
  } as unknown as Parameters<typeof setAppEnvironment>[0])
  setSecretStore({
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(Buffer.from(text, 'utf8').toReversed()),
    decryptString: (cipher) => Buffer.from(Buffer.from(cipher).toReversed()).toString('utf8'),
    describeProtectionGap: () => null
  })
  setMainHttpClient({
    fetch: async (url, init) => {
      requests.push({ url, token: new Headers(init?.headers).get('authorization') })
      if (refusesToken) {
        return Response.json({ error: 'invalid_token' }, { status: 401 })
      }
      return url.startsWith(AUTH)
        ? Response.json({ connectorToken: 'orca-connector-token', expiresAt: FAR_FUTURE })
        : Response.json({})
    },
    proxySession: () => null
  })
})

afterEach(async () => {
  rmSync(settingsFile(), { force: true })
  await loadCustomConnectorServer()
  setMainHttpClient(null)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(home.dir, { recursive: true, force: true })
})

describe('turned off or never set', () => {
  it('keeps Orca Cloud with the Orca account and its minted token', async () => {
    signInToOrca()
    await saveCustomConnectorServer({ enabled: false, url: OWN, token: OWN_TOKEN })
    for (const setUp of [async () => {}, async () => rmSync(settingsFile())]) {
      await setUp()
      requests = []
      const cloud = await restartedConnector()
      expect(cloud?.origin()).toBe('https://connector.orca.dev')
      expect(cloud?.signedInAccount()).toBe('ada')
      await cloud?.call('/v1/connector/poll', {}, z.unknown())
      expect(requests).toEqual([
        { url: `${AUTH}/v1/desktop/auth/connector-token`, token: `Bearer ${ORCA_TOKEN}` },
        {
          url: 'https://connector.orca.dev/v1/connector/poll',
          token: 'Bearer orca-connector-token'
        }
      ])
      expect(customConnectorListFacts()).toEqual({})
    }
  })

  it('has no connector without Orca Cloud auth config', async () => {
    expect(await restartedConnector()).toBeNull()
  })
})

describe('turned on', () => {
  it('loads the saved server during team capability startup before cloud auth can use its packaged defaults', async () => {
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    expect(getOrcaCloudAuthConfig({}, true, false).configured).toBe(true)

    await initializeTeamCapabilities(
      home.dir,
      ensureActiveOrcaProfile(home.dir).profile,
      ensureCustomConnectorServerLoaded
    )

    expect(getOrcaCloudAuthConfig({}, true, false)).toEqual({
      configured: false,
      setupMessage: 'Orca Cloud sign-in is unavailable while a custom connector server is on.'
    })
    expect(customConnectorListFacts()).toEqual({ connectorCustomServer: true })
  })

  it('keeps the custom server and its persisted outbox when signing out of Orca', async () => {
    signInToOrca()
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    const cloud = await restartedConnector()
    const outbox = join(home.dir, 'connector-turn-outbox.json')
    const saved = '{"account":"custom-connector-server","turnEnds":[]}'
    writeFileSync(outbox, saved)

    cloud?.signOutStarted()
    expect(cloud?.signedInAccount()).toBe('custom-connector-server')
    cloud?.signOutFinished()
    await ConnectorTurnEvents.settled()

    expect(readFileSync(outbox, 'utf8')).toBe(saved)
    expect(requests).toEqual([])
  })

  it('works with no Orca account or auth config, and a new token keeps the account', async () => {
    await saveCustomConnectorServer({ enabled: true, url: `${OWN}/`, token: OWN_TOKEN })
    const before = await restartedConnector()
    expect(before?.status()).toBe('ok')
    await before?.call('/v1/connector/poll', {}, z.unknown())

    await saveCustomConnectorServer({ enabled: true, url: OWN, token: 'second-token' })
    const after = await restartedConnector()
    await after?.call('/v1/connector/poll', {}, z.unknown())

    expect(before?.signedInAccount()).toBe('custom-connector-server')
    expect(after?.signedInAccount()).toBe('custom-connector-server')
    expect(requests).toEqual([
      { url: `${OWN}/v1/connector/poll`, token: `Bearer ${OWN_TOKEN}` },
      { url: `${OWN}/v1/connector/poll`, token: 'Bearer second-token' }
    ])
  })

  it('never sends the Orca sign-in to the server, whichever call asks', async () => {
    signInToOrca()
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    const cloud = await restartedConnector()
    await cloud?.call('/v1/connector/poll', {}, z.unknown())
    await cloud?.readShares('/v1/shares/mine', z.unknown())
    await cloud?.invites.callComputers('/v1/computers/this', {}, z.unknown())
    await cloud?.invites.offerComputers('wss://wake.example.test/')
    expect(getOrcaCloudAuthConfig()).toMatchObject({ configured: false })
    expect(requests).toEqual([
      { url: `${OWN}/v1/connector/poll`, token: `Bearer ${OWN_TOKEN}` },
      { url: `${OWN}/v1/shares/mine`, token: `Bearer ${OWN_TOKEN}` }
    ])
  })

  it('lets no phone register for push through Orca’s gateway, on a desktop or a server', async () => {
    const registrars = async (): Promise<string[]> => {
      await loadCustomConnectorServer()
      const started: string[] = []
      const host = (name: string): OrcaRuntimeService => {
        const runtime = new OrcaRuntimeService()
        vi.spyOn(runtime, 'setMobilePushRegistrar').mockImplementation(() => started.push(name))
        return runtime
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: push startup reads only these.
      const rpc = {
        getE2EEKeypair: () => ({ publicKey: new Uint8Array(32) }),
        getDeviceRegistry: () => ({}),
        getPushUnregisterOutbox: () => ({ pending: () => [] }),
        setOnPushUnregisterQueued: () => {}
      } as unknown as Parameters<typeof startDesktopPushService>[0]
      startOrcadDesktopPushService(host('server'), rpc)
      mainProcessState.core.runtime = host('desktop')
      startDesktopPushService(rpc)
      // The desktop loads the service first.
      await import('../runtime/push/desktop-push-service')
      await import('../notifications/execution-host-push-coverage')
      await new Promise(setImmediate)
      mainProcessState.core.runtime = null
      return started
    }
    expect(await registrars()).toEqual(['server', 'desktop'])
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    expect(await registrars()).toEqual([])
  })

  it('says so when the server refuses the token without a word', async () => {
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    const cloud = await restartedConnector()
    refusesToken = true
    expect(await cloud?.call('/v1/connector/poll', {}, z.unknown())).toMatchObject({
      ok: false,
      status: 401,
      message: expect.stringContaining('token')
    })
  })

  it('takes http only for this computer', async () => {
    for (const url of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
      await saveCustomConnectorServer({ enabled: true, url, token: OWN_TOKEN })
      expect((await restartedConnector())?.origin()).toBe(url)
    }
    for (const url of ['http://connector.example.test', 'http://127.0.0.1.example.test', 'x', '']) {
      await expect(
        saveCustomConnectorServer({ enabled: true, url, token: OWN_TOKEN })
      ).rejects.toThrow('https://')
    }
  })

  it.each([
    [
      'an http address',
      JSON.stringify({ enabled: true, url: 'http://connector.example.test', token: OWN_TOKEN }),
      'https://'
    ],
    ['no token', JSON.stringify({ enabled: true, url: OWN, token: '' }), 'token'],
    ['a damaged file', `{"enabled":false,"token":"${OWN_TOKEN}`, 'can’t be read']
  ])('with %s says why and calls nobody, Orca Cloud included', async (_name, saved, reason) => {
    const logged = captureLogs()
    signInToOrca()
    mkdirSync(join(home.dir, '.orca'))
    writeFileSync(
      settingsFile(),
      `orca-custom-connector-server:v1:plaintext:${Buffer.from(saved).toString('base64')}`
    )
    const cloud = await restartedConnector()
    expect(await cloud?.call('/v1/connector/poll', {}, z.unknown())).toMatchObject({
      ok: false,
      message: expect.stringContaining(reason)
    })
    expect(requests).toEqual([])
    expect(customConnectorListFacts()).toEqual({
      connectorCustomServer: true,
      connectorStatus: 'refused',
      connectorMessage: expect.stringContaining(reason)
    })
    expect((await customConnectorServerState()).error).toContain(reason)
    expect(logged()).not.toContain(OWN_TOKEN)
  })
})

describe('what a bot is for', () => {
  const soul = (folder: string) => join(botHomeFolder({ folder }), 'SOUL.md')
  const bot = (folder: string) => ({
    id: folder,
    name: folder,
    folder,
    agent: 'claude',
    members: [],
    slackApps: folder === 'reviewer' ? [{ appId: 'A1', teamId: 'T1' }] : []
  })

  /** Each new pair of purposes the hellos say, for a bot in Slack and one the owner then connects. */
  async function helloPurposes(): Promise<unknown[]> {
    const said: string[] = []
    let polls = 0
    const edited = Promise.withResolvers<void>()
    setMainHttpClient({
      fetch: async (url, init) => {
        if (url.startsWith(AUTH)) {
          return Response.json({ connectorToken: 'orca-connector-token', expiresAt: FAR_FUTURE })
        }
        if (url.endsWith('/hello')) {
          const { bots } = JSON.parse(String(init?.body))
          said.push(bots.map((entry: { botPurpose?: string }) => entry.botPurpose ?? '-').join())
          return Response.json({ helloRev: said.length })
        }
        if (!url.endsWith('/poll')) {
          return new Response(null, { status: 204 })
        }
        if (++polls === 1) {
          await edited.promise
          return Response.json({ v: 1, serverNow: 1, holdMs: 5, deliveries: [] })
        }
        return new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        )
      },
      proxySession: () => null
    })
    for (const folder of ['reviewer', 'diary']) {
      mkdirSync(botHomeFolder({ folder }), { recursive: true })
      writeFileSync(soul(folder), `# ${folder}\n\nThe ${folder}.\n`)
    }
    const read = vi.spyOn(localBotHomeFilesystem, 'readText')
    const bots = [bot('reviewer'), bot('diary')]
    const cloud = await restartedConnector(bots)
    const says = (purposes: string) =>
      vi.waitFor(() => expect(said).toContain(purposes)).catch(() => {})
    try {
      cloud?.connect()
      await cloud?.withConnection(async () => {
        writeFileSync(soul('reviewer'), '# reviewer\n\nA new job.\n')
        edited.resolve()
        await says('A new job.,-')
        expect(read).not.toHaveBeenCalledWith(soul('diary'))
        bots[1]!.slackApps.push({ appId: 'A2', teamId: 'T1' })
        botsWritten.forEach((listener) => listener())
        await says('A new job.,The diary.')
      })
    } finally {
      quitting = true
      cloud?.fence()
    }
    return [...new Set(said)]
  }

  it('goes to the owner’s own server for a bot in Slack, and again once it changes', async () => {
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    expect(await helloPurposes()).toEqual([
      'The reviewer.,-',
      'A new job.,-',
      'A new job.,The diary.'
    ])
  })

  it('stays out of Orca Cloud while sharing is off', async () => {
    signInToOrca()
    expect(await helloPurposes()).toEqual(['-,-'])
  })
})

describe('checking and changing it', () => {
  it('never sends the saved token to another address', async () => {
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    const other = 'https://other.example.test'
    expect(await checkCustomConnectorServer({ url: other })).toBe('no-token')
    await expect(saveCustomConnectorServer({ enabled: true, url: other })).rejects.toThrow('token')
    expect(requests).toEqual([])

    for (const url of [
      'https://orca.dev',
      'https://onorca.dev',
      'https://connector.orca.dev',
      'https://connector.onorca.dev',
      'https://login.onorca.dev.:443',
      'https://nested.service.orca.dev'
    ]) {
      await expect(checkCustomConnectorServer({ url, token: OWN_TOKEN })).resolves.toBe(
        'bad-address'
      )
      await expect(
        saveCustomConnectorServer({ enabled: true, url, token: OWN_TOKEN })
      ).rejects.toThrow('Use your own')
    }
    expect(requests).toEqual([])

    // The stand-in answers {}, as something that isn't a connector would.
    expect(await checkCustomConnectorServer({ url: `${OWN}/` })).toBe('not-a-connector')
    await checkCustomConnectorServer({ url: other, token: 'typed-token' })
    expect(requests).toEqual([
      { url: `${OWN}/v1/connector/access-requests`, token: `Bearer ${OWN_TOKEN}` },
      { url: `${other}/v1/connector/access-requests`, token: 'Bearer typed-token' }
    ])
  })

  it('needs a restart only while what is saved differs from what runs', async () => {
    const needed = async () => (await customConnectorServerState()).restartNeeded
    await restartedConnector()
    await saveCustomConnectorServer({ enabled: false, url: OWN, token: OWN_TOKEN })
    expect(await needed()).toBe(false)
    await saveCustomConnectorServer({ enabled: true, url: OWN })
    expect(await needed()).toBe(true)
    await restartedConnector()
    expect(await needed()).toBe(false)
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: 'second-token' })
    expect(await needed()).toBe(true)
  })
})

describe('bots.connectorServer', () => {
  const dispatcher = () =>
    new RpcDispatcher({
      runtime: new OrcaRuntimeService(),
      methods: BOT_CONNECTOR_SERVER_METHODS
    })

  it('can check saved credentials after restart without a bot or a connector connection', async () => {
    await saveCustomConnectorServer({ enabled: true, url: OWN, token: OWN_TOKEN })
    await loadCustomConnectorServer()
    refusesToken = true
    const rpc = dispatcher()
    const call = (params?: unknown, caller: 'desktop' | 'local-cli' = 'desktop') =>
      rpc.dispatch(
        { id: '1', authToken: 't', method: 'bots.connectorServer.get', params },
        { caller: { kind: caller } }
      )

    await expect(call()).resolves.toMatchObject({
      ok: true,
      result: { enabled: true, restartNeeded: false }
    })
    await expect(call({ checkSaved: true }, 'local-cli')).resolves.toMatchObject({ ok: false })
    expect(requests).toEqual([])

    await expect(call({ checkSaved: true })).resolves.toMatchObject({
      ok: true,
      result: { checkResult: 'token-refused' }
    })
    expect(requests).toEqual([
      { url: `${OWN}/v1/connector/access-requests`, token: `Bearer ${OWN_TOKEN}` }
    ])
  })

  it('saves a token without contacting the server and checks it on request', async () => {
    await loadCustomConnectorServer()
    refusesToken = true
    const rpc = dispatcher()
    const call = (method: string, params: unknown) =>
      rpc.dispatch({ id: '1', authToken: 't', method, params }, { caller: { kind: 'desktop' } })

    await expect(
      call('bots.connectorServer.save', { enabled: true, url: OWN, token: OWN_TOKEN })
    ).resolves.toMatchObject({
      ok: true,
      result: { enabled: true, hasToken: true, restartNeeded: true }
    })
    expect(requests).toEqual([])
    await expect(call('bots.connectorServer.get', { checkSaved: true })).resolves.toMatchObject({
      ok: true,
      result: { checkResult: 'token-refused' }
    })
    expect(requests).toEqual([
      { url: `${OWN}/v1/connector/access-requests`, token: `Bearer ${OWN_TOKEN}` }
    ])
  })

  it('keeps the token out of answers, logs and the file, and refuses an agent', async () => {
    const logged = captureLogs()
    const rpc = dispatcher()
    const call = (method: string, params: unknown, caller: 'desktop' | 'local-cli') =>
      rpc.dispatch({ id: '1', authToken: 't', method, params }, { caller: { kind: caller } })
    const save = { enabled: true, url: OWN, token: OWN_TOKEN }

    expect(await call('bots.connectorServer.save', save, 'local-cli')).toMatchObject({ ok: false })
    expect(await customConnectorServerState()).toMatchObject({ enabled: false, hasToken: false })

    const answers = [
      await call('bots.connectorServer.save', save, 'desktop'),
      // Left out, the saved token stays.
      await call('bots.connectorServer.save', { enabled: true, url: OWN }, 'desktop'),
      await call('bots.connectorServer.get', undefined, 'desktop')
    ]
    for (const answer of answers) {
      expect(answer).toMatchObject({
        ok: true,
        result: { enabled: true, url: OWN, hasToken: true }
      })
    }
    answers.push(
      await call('bots.connectorServer.save', { ...save, url: 'http://example.test' }, 'desktop'),
      await call('bots.connectorServer.save', { ...save, enabled: 'yes' }, 'desktop')
    )
    expect(answers.slice(3)).toMatchObject([{ ok: false }, { ok: false }])
    expect(JSON.stringify(answers)).not.toContain(OWN_TOKEN)
    expect(logged()).not.toContain(OWN_TOKEN)
    expect(readFileSync(settingsFile(), 'utf8')).not.toContain(OWN_TOKEN)
  })
})

function captureLogs(): () => string {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {})
  )
  return () =>
    inspect(
      spies.map((spy) => spy.mock.calls),
      { depth: 8 }
    )
}
