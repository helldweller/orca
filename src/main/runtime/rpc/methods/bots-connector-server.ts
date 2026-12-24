import {
  ConnectorServerCheck,
  ConnectorServerSave,
  type ConnectorServerState
} from '../../../../shared/rpc-contract/bots-connector-server-params'
import {
  checkCustomConnectorServer,
  customConnectorListFacts,
  customConnectorServer,
  customConnectorServerState,
  saveCustomConnectorServer
} from '../../../connector-cloud/custom-connector-server'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { defineMethod, notShared } from '../core'
import { ownerOnly } from './bots-caller-gates'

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

/** The saved settings; the connector takes them up when Orca restarts. */
export const BOT_CONNECTOR_SERVER_METHODS = [
  defineMethod({
    name: 'bots.connectorServer.get',
    ...notShared('workspace'),
    params: null,
    handler: (_params, { runtime }) => stateOf(runtime)
  }),
  defineMethod({
    name: 'bots.connectorServer.check',
    ...notShared('workspace'),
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
    params: ConnectorServerSave,
    handler: async (params, context) => {
      ownerOnly(context, OWNER_SETS_IT)
      await saveCustomConnectorServer(params)
      return await stateOf(context.runtime)
    }
  })
]
