// `bots.connectorServer.*`: the owner's own connector server, used instead of Orca Cloud's.
import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

/** `token` left out keeps the saved one. */
export const ConnectorServerSave = lazyZodSchema(() =>
  z.object({
    enabled: z.boolean(),
    url: z.string().trim().max(2048),
    token: z.string().trim().max(8192).optional()
  })
)
