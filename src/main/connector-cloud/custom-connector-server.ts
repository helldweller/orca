// The owner's own connector server instead of Orca Cloud's, encrypted in ~/.orca on the host that runs
// the bots. Read once before the connector is installed, so a change applies after a restart.
import { z } from 'zod'
import { cleanCloudServiceOrigin } from '../../shared/network/cloud-service-url'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { createEncryptedApiKeyFileStore } from '../credentials/encrypted-api-key-file-store'
import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import { mainSessionFetch } from '../network/main-session-fetch'
import { InvalidArgumentError } from '../runtime/rpc/rpc-argument-errors'
import type { ConnectorCloudOptions } from './connector-cloud-options'

// One id whatever the address or token, so changing them keeps threads tied to their chats.
const CUSTOM_CONNECTOR_ACCOUNT = 'custom-connector-server'
const TOKEN_LIFETIME_MS = 60 * 60_000

const BAD_ADDRESS =
  'The custom connector server needs an https:// address with no path. http:// works only for localhost, 127.0.0.1 and [::1].'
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

function problemWith({ enabled, url, token }: Settings): string | null {
  if (!enabled) {
    return null
  }
  if (!cleanCloudServiceOrigin(url, true)) {
    return BAD_ADDRESS
  }
  return /^[\x21-\x7e]+$/.test(token) ? null : BAD_TOKEN
}

async function readSettings(): Promise<Settings & { error: string | null }> {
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
  const { enabled, url, token, error } = await readSettings()
  return { enabled, url, hasToken: token !== '', ...(error ? { error } : {}) }
}

export async function saveCustomConnectorServer(
  next: Omit<Settings, 'token'> & { token?: string | undefined }
): Promise<void> {
  const settings = {
    enabled: next.enabled,
    url: cleanCloudServiceOrigin(next.url, true) ?? next.url,
    token: next.token ?? (await readSettings()).token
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
  link: Pick<ConnectorCloudOptions, 'origin' | 'account' | 'mintFor' | 'fetchImpl'>
  error: string | null
}

let loaded: CustomConnectorServer | null = null

/** Never rejects: settings that can't be used stay on and say why. */
export async function loadCustomConnectorServer(): Promise<void> {
  const { enabled, url, token, error } = await readSettings()
  loaded = enabled
    ? {
        error,
        link: {
          origin: cleanCloudServiceOrigin(url, true) ?? 'https://custom-connector.invalid',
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
