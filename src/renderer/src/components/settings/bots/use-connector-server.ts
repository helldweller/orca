import { useCallback, useEffect, useState } from 'react'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import { botHostTarget } from '@/lib/bot-hosts'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  ConnectorServerCheckResult,
  ConnectorServerState
} from '../../../../../shared/rpc-contract/bots-connector-server-params'

export type ConnectorServerDraft = { url: string; token?: string }

/** `null` until the host answers; `unsupported` from an Orca without this setting. */
export function useConnectorServer(hostId: ExecutionHostId) {
  const [state, setState] = useState<ConnectorServerState | 'unsupported' | null>(null)
  useEffect(() => {
    let live = true
    const read = (): void =>
      void callRuntimeRpc<ConnectorServerState>(
        botHostTarget(hostId),
        'bots.connectorServer.get',
        null
      ).then(
        (answer) => live && setState(answer),
        (error: unknown) => {
          if (live && error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
            setState('unsupported')
          }
        }
      )
    read()
    // The link going up or down is a bots change.
    const stop = onBotsChanged(read, hostId, { kinds: ['settings'] })
    return () => {
      live = false
      stop()
    }
  }, [hostId])
  const save = useCallback(
    async (next: ConnectorServerDraft & { enabled: boolean }): Promise<void> => {
      setState(
        await callRuntimeRpc<ConnectorServerState>(
          botHostTarget(hostId),
          'bots.connectorServer.save',
          next
        )
      )
    },
    [hostId]
  )
  return { state, save }
}

/** Runs on the bots' own computer, whose network the connector uses. */
export async function checkConnectorServer(
  hostId: ExecutionHostId,
  draft: ConnectorServerDraft
): Promise<ConnectorServerCheckResult> {
  const { result } = await callRuntimeRpc<{ result: ConnectorServerCheckResult }>(
    botHostTarget(hostId),
    'bots.connectorServer.check',
    draft
  )
  return result
}
