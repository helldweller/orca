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
  const checkSaved = useCallback(
    async (saved: ConnectorServerState | undefined, revision: number): Promise<void> => {
      try {
        if (!saved?.enabled || !saved.hasToken || saved.error) {
          return
        }
        setCheckingSaved(true)
        const { checkResult } = await callRuntimeRpc<ConnectorServerState>(
          botHostTarget(hostId),
          'bots.connectorServer.get',
          { checkSaved: true }
        )
        if (revision === saveRevision.current && checkResult) {
          setState((previous) =>
            previous &&
            previous !== 'unsupported' &&
            previous.enabled &&
            previous.url === saved.url &&
            previous.restartNeeded === saved.restartNeeded &&
            (previous.restartNeeded || !previous.running?.connected)
              ? { ...previous, checkResult }
              : previous
          )
        }
      } catch {
        // The running status is still available if the optional check fails.
      } finally {
        if (revision === saveRevision.current) {
          setCheckingSaved(false)
        }
      }
    },
    [hostId]
  )
  useEffect(() => {
    let live = true
    const read = (): Promise<ConnectorServerState | undefined> => {
      const revision = saveRevision.current
      return callRuntimeRpc<ConnectorServerState>(
        botHostTarget(hostId),
        'bots.connectorServer.get',
        null
      ).then(
        (answer) => {
          if (!live || revision !== saveRevision.current) {
            return
          }
          setState((previous) =>
            answer.enabled &&
            (answer.restartNeeded || !answer.running?.connected) &&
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
          if (
            live &&
            revision === saveRevision.current &&
            error instanceof RuntimeRpcCallError &&
            error.code === 'method_not_found'
          ) {
            setState('unsupported')
          }
          return undefined
        }
      )
    }
    const revision = saveRevision.current
    void read().then((saved) => {
      if (revision === saveRevision.current) {
        void checkSaved(saved, revision)
      }
    })
    const stop = onBotsChanged(() => void read(), hostId, { kinds: ['settings'] })
    return () => {
      live = false
      ++saveRevision.current
      stop()
    }
  }, [checkSaved, hostId])
  const save = useCallback(
    async (next: ConnectorServerDraft & { enabled: boolean }): Promise<void> => {
      const revision = ++saveRevision.current
      setCheckingSaved(false)
      const answer = await callRuntimeRpc<ConnectorServerState>(
        botHostTarget(hostId),
        'bots.connectorServer.save',
        next
      )
      if (revision === saveRevision.current) {
        setState(answer)
        setCheckedOnSave(true)
        void checkSaved(answer, revision)
      }
    },
    [checkSaved, hostId]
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
