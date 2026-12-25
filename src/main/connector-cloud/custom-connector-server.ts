// The owner's own connector server instead of Orca Cloud's, encrypted in ~/.orca on the host that runs
// the bots. Read once before the connector is installed, so a change applies after a restart.
import { z } from 'zod'
import { CONNECTOR_PATHS } from '../../shared/connectors/connector-cloud-paths'
import { cleanCloudServiceOrigin } from '../../shared/network/cloud-service-url'
import type { ConnectorServerCheckResult } from '../../shared/rpc-contract/bots-connector-server-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { createEncryptedApiKeyFileStore } from '../credentials/encrypted-api-key-file-store'
import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import { mainSessionFetch } from '../network/main-session-fetch'
import { setCloudAuthCustomConnectorEnabled } from '../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { InvalidArgumentError } from '../runtime/rpc/rpc-argument-errors'
import type { ConnectorCloudOptions } from './connector-cloud-options'
import { requestConnector } from './connector-cloud-request'

// One id whatever the address or token, so changing them keeps threads tied to their chats.
const CUSTOM_CONNECTOR_ACCOUNT = 'custom-connector-server'
const TOKEN_LIFETIME_MS = 60 * 60_000
const CHECK_TIMEOUT_MS = 10_000

const BAD_ADDRESS =
  'Use your own https:// address with no path. http:// works only for localhost, 127.0.0.1 and [::1].'
const BAD_TOKEN = 'The custom connector server needs a token without spaces or special characters.'
const REFUSED_TOKEN =
  'The custom connector server doesn’t accept this computer’s token. Save a new token and restart Orca.'
const UNREADABLE =
  'The custom connector server settings on this computer can’t be read. Save them again or turn the server off.'

const Settings = lazyZodSchema(() =>
  z.object({ enabled: z.boolean(), url: z.string(), token: z.string() })
)
type Settings = z.infer<typeof Settings>

const store = createEncryptedApiKeyFileStore({
  fileName: 'custom-connector-server.enc',
  envelopePrefix: 'orca-custom-connector-server:v1:',
  providerLabel: 'Custom connector server',
  logScope: 'custom-connector'
})

function originOf(url: string): string | null {
  const origin = cleanCloudServiceOrigin(url, true)
  if (!origin) {
    return null
  }
  const hostname = new URL(origin).hostname.replace(/\.+$/, '')
  return ['orca.dev', 'onorca.dev'].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
  )
    ? null
    : origin
}
const usableToken = (token: string): boolean => /^[\x21-\x7e]+$/.test(token)

function problemWith({ enabled, url, token }: Settings): string | null {
  if (!enabled) {
    return null
  }
  if (!originOf(url)) {
    return BAD_ADDRESS
  }
  return usableToken(token) ? null : BAD_TOKEN
}

type ReadSettings = Settings & { error: string | null }

async function readSettings(): Promise<ReadSettings> {
  try {
    const raw = await store.read()
    const settings =
      raw === null ? { enabled: false, url: '', token: '' } : Settings.parse(JSON.parse(raw))
    return { ...settings, error: problemWith(settings) }
  } catch {
    // It may have been on, so it counts as on: never Orca Cloud unasked. The error can quote the token.
    return { enabled: true, url: '', token: '', error: UNREADABLE }
  }
}

/** The saved settings, never the token itself. */
export async function customConnectorServerState() {
  const saved = await readSettings()
  const { enabled, url, token, error } = saved
  // Not started yet: the connector will read what is saved now.
  const restartNeeded =
    started !== null &&
    (enabled || started.enabled) &&
    JSON.stringify(saved) !== JSON.stringify(started)
  return { enabled, url, hasToken: token !== '', restartNeeded, ...(error ? { error } : {}) }
}

/** The typed token, else the saved one, which never goes to another address than its own. */
async function tokenFor(url: string, typed: string | undefined): Promise<string> {
  if (typed) {
    return typed
  }
  const saved = await readSettings()
  return originOf(saved.url) === originOf(url) ? saved.token : ''
}

/** Asks the server for its access requests: a read every connector answers, which changes nothing. */
export async function checkCustomConnectorServer(asked: {
  url: string
  token?: string | undefined
}): Promise<ConnectorServerCheckResult> {
  const origin = originOf(asked.url)
  if (!origin) {
    return 'bad-address'
  }
  const token = await tokenFor(asked.url, asked.token)
  if (!usableToken(token)) {
    return 'no-token'
  }
  let answered = false
  const result = await requestConnector(
    {
      fetchImpl: async (input, init) => {
        const response = await mainSessionFetch(input, init)
        answered = true
        return response
      },
      url: `${origin}${CONNECTOR_PATHS.accessRequests}`,
      method: 'GET',
      token,
      timeoutMs: CHECK_TIMEOUT_MS
    },
    z.object({ requests: z.array(z.unknown()) })
  )
  if (result.ok) {
    return 'ok'
  }
  if (result.status === 401) {
    return 'token-refused'
  }
  return !answered || (result.status ?? 0) >= 500 ? 'unreachable' : 'not-a-connector'
}

export async function saveCustomConnectorServer(
  next: Omit<Settings, 'token'> & { token?: string | undefined }
): Promise<void> {
  const settings = {
    enabled: next.enabled,
    url: originOf(next.url) ?? next.url,
    token: await tokenFor(next.url, next.token)
  }
  const problem = problemWith(settings)
  if (problem) {
    throw new InvalidArgumentError(problem)
  }
  await store.save(JSON.stringify(settings))
}

// A 401 without words would read as a working connection (connector-reach.ts), and no sign-in lifts it.
const fetchSayingRefusedToken: typeof globalThis.fetch = async (input, init) => {
  const response = await mainSessionFetch(input, init)
  if (response.status !== 401) {
    return response
  }
  await cancelUnreadResponseBody(response)
  return Response.json({ error: 'invalid_token', message: REFUSED_TOKEN }, { status: 401 })
}

type CustomConnectorServer = {
  /** No `signIn`: the Orca sign-in's own token must never reach this server. */
  link: Pick<ConnectorCloudOptions, 'origin' | 'account' | 'mintFor' | 'fetchImpl' | 'customServer'>
  error: string | null
}

let started: ReadSettings | null = null
let loaded: CustomConnectorServer | null = null
let initialLoad: Promise<void> | null = null

export function ensureCustomConnectorServerLoaded(): Promise<void> {
  return (initialLoad ??= loadCustomConnectorServer())
}

/** Never rejects: settings that can't be used stay on and say why. */
export async function loadCustomConnectorServer(): Promise<void> {
  started = await readSettings()
  const { enabled, url, token, error } = started
  setCloudAuthCustomConnectorEnabled(enabled)
  loaded = enabled
    ? {
        error,
        link: {
          customServer: true,
          origin: originOf(url) ?? 'https://custom-connector.invalid',
          account: () => CUSTOM_CONNECTOR_ACCOUNT,
          fetchImpl: fetchSayingRefusedToken,
          mintFor: () => async () =>
            error
              ? {
                  ok: false,
                  status: 403,
                  error: 'custom_connector_unusable',
                  retryAfterMs: null,
                  message: error
                }
              : {
                  ok: true,
                  value: { connectorToken: token, expiresAt: Date.now() + TOKEN_LIFETIME_MS }
                }
        }
      }
    : null
}

/** The server this process started with, or null for Orca Cloud. */
export const customConnectorServer = (): CustomConnectorServer | null => loaded

/** What `bots.list` adds to the connector's own facts. */
export function customConnectorListFacts() {
  return {
    ...(loaded ? { connectorCustomServer: true as const } : {}),
    ...(loaded?.error
      ? { connectorStatus: 'refused' as const, connectorMessage: loaded.error }
      : {})
  }
}
