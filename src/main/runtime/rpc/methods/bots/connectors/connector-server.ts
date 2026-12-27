import {
  ConnectorServerCheck,
  ConnectorServerGet,
  ConnectorServerSave,
  type ConnectorServerState
} from '#shared/rpc-contract/bots-connector-server-params'
import {
  checkCustomConnectorServer,
  customConnectorListFacts,
  customConnectorServer,
  customConnectorServerState,
  saveCustomConnectorServer
} from '../../../../../connector-cloud/custom-connector-server'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { defineMethod, notShared } from '../../../core'
import { ownerOnly } from '../access/caller-gates'

const OWNER_SETS_IT = 'Your owner sets the connector server in Orca.'

async function stateOf(runtime: OrcaRuntimeService): Promise<ConnectorServerState> {
  const state = await customConnectorServerState()
  const cloud = customConnectorServer() && runtime.getConnectorCloud()
  if (!cloud) {
    return state
  }
  const facts = { ...cloud.botListFacts(), ...customConnectorListFacts() }
  return {
    ...state,
    running: {
      status: facts.connectorStatus,
      connected: cloud.hasActiveHello(),
      ...(facts.connectorMessage ? { message: facts.connectorMessage } : {})
    }
  }
}

async function checkSaved(state: ConnectorServerState): Promise<ConnectorServerState> {
  if (!state.enabled || !state.hasToken || state.error) {
    return state
  }
  return { ...state, checkResult: await checkCustomConnectorServer({ url: state.url }) }
}

/** The saved settings; the connector takes them up when Orca restarts. */
export const BOT_CONNECTOR_SERVER_METHODS = [
  defineMethod({
    name: 'bots.connectorServer.get',
    ...notShared('workspace'),
    callers: { phone: 'refused', teammate: 'refused' },
    params: ConnectorServerGet,
    handler: async (params, context) => {
      if (params?.checkSaved) {
        ownerOnly(context, OWNER_SETS_IT)
      }
      const state = await stateOf(context.runtime)
      return params?.checkSaved ? checkSaved(state) : state
    }
  }),
  defineMethod({
    name: 'bots.connectorServer.check',
    ...notShared('workspace'),
    callers: { phone: 'refused', teammate: 'refused' },
    params: ConnectorServerCheck,
    handler: async (params, context) => {
      // It calls an address of the caller's choice from this host.
      ownerOnly(context, OWNER_SETS_IT)
      return { result: await checkCustomConnectorServer(params) }
    }
  }),
  defineMethod({
    name: 'bots.connectorServer.save',
    ...notShared('workspace'),
    callers: { phone: 'refused', teammate: 'refused' },
    params: ConnectorServerSave,
    handler: async (params, context) => {
      ownerOnly(context, OWNER_SETS_IT)
      await saveCustomConnectorServer(params)
      return stateOf(context.runtime)
    }
  })
]
