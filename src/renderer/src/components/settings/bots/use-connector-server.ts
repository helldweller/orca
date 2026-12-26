import { useCallback, useEffect, useRef, useState } from 'react'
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
  const [checkedOnSave, setCheckedOnSave] = useState(false)
  const [checkingSaved, setCheckingSaved] = useState(true)
  const saveRevision = useRef(0)
  useEffect(() => {
    let live = true
    const read = (checkSaved: boolean): Promise<ConnectorServerState | undefined> => {
      const revision = saveRevision.current
      return callRuntimeRpc<ConnectorServerState>(
        botHostTarget(hostId),
        'bots.connectorServer.get',
        checkSaved ? { checkSaved: true } : null
      ).then(
        (answer) => {
          if (!live || revision !== saveRevision.current) {
            return
          }
          setState((previous) =>
            !checkSaved &&
            answer.enabled &&
            previous &&
            previous !== 'unsupported' &&
            previous.url === answer.url &&
            previous.restartNeeded === answer.restartNeeded &&
            previous.checkResult
              ? { ...answer, checkResult: previous.checkResult }
              : answer
          )
          return answer
        },
        (error: unknown) => {
          if (live && error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
            setState('unsupported')
          }
          return undefined
        }
      )
    }
    void read(false)
      .then(async (saved) => {
        if (live && saved?.enabled && saved.hasToken && !saved.error) {
          await read(true)
        }
      })
      .finally(() => {
        if (live) {
          setCheckingSaved(false)
        }
      })
    const stop = onBotsChanged(() => void read(false), hostId, { kinds: ['settings'] })
    return () => {
      live = false
      stop()
    }
  }, [hostId])
  const save = useCallback(
    async (next: ConnectorServerDraft & { enabled: boolean }): Promise<void> => {
      const revision = ++saveRevision.current
      const answer = await callRuntimeRpc<ConnectorServerState>(
        botHostTarget(hostId),
        'bots.connectorServer.save',
        next
      )
      if (revision === saveRevision.current) {
        setState(answer)
        setCheckedOnSave(true)
      }
    },
    [hostId]
  )
  return { state, save, checkedOnSave, checkingSaved }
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
