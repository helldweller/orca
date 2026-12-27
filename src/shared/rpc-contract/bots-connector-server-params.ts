// `bots.connectorServer.*`: the owner's own connector server, used instead of Orca Cloud's.
import * as z from 'zod'
import type { ConnectorCloudStatus } from '../bots/connectors/connector-cloud-status'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

/** `token` left out uses the saved one, for the saved address only. */
export const ConnectorServerCheck = lazyZodSchema(() =>
  z.object({
    url: z.string().trim().max(2048),
    token: z.string().trim().max(8192).optional()
  })
)
export const ConnectorServerSave = lazyZodSchema(() =>
  ConnectorServerCheck.extend({ enabled: z.boolean() })
)
export const ConnectorServerGet = lazyZodSchema(() =>
  z.object({ checkSaved: z.literal(true).optional() })
)

export type ConnectorServerCheckResult =
  | 'ok'
  | 'bad-address'
  | 'no-token'
  | 'unreachable'
  | 'token-refused'
  /** Something answered there, though not as a connector server. */
  | 'not-a-connector'

/** The saved settings, never the token, and how the server this Orca started with is doing. */
export type ConnectorServerState = {
  enabled: boolean
  url: string
  hasToken: boolean
  /** Why the saved settings can't be used. */
  error?: string
  /** Orca still runs on the settings it started with. */
  restartNeeded: boolean
  /** Present when the caller asked to check the saved settings or saved enabled settings. */
  checkResult?: ConnectorServerCheckResult
  /** Absent while Orca runs on Orca Cloud. `connected`: the server has this host's hello. */
  running?: { status: ConnectorCloudStatus; message?: string; connected: boolean }
}
