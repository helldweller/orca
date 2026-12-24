import { useSyncExternalStore } from 'react'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { readBotHostCustomConnector, subscribeToBotChanges } from './bot-catalog-snapshot'

/** Whether the host's bots go through the owner's own connector server, which needs no Orca sign-in. */
export function useBotHostCustomConnector(hostId: ExecutionHostId): boolean {
  const read = (): boolean => readBotHostCustomConnector(hostId)
  return useSyncExternalStore(subscribeToBotChanges, read, read)
}
