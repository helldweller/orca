import { ConnectorServerSave } from '../../../../shared/rpc-contract/bots-connector-server-params'
import {
  customConnectorServerState,
  saveCustomConnectorServer
} from '../../../connector-cloud/custom-connector-server'
import { defineMethod, notShared } from '../core'
import { ownerOnly } from './bots-caller-gates'

/** The saved settings; the connector takes them up when Orca restarts. */
export const BOT_CONNECTOR_SERVER_METHODS = [
  defineMethod({
    name: 'bots.connectorServer.get',
    ...notShared('workspace'),
    params: null,
    handler: () => customConnectorServerState()
  }),
  defineMethod({
    name: 'bots.connectorServer.save',
    ...notShared('workspace'),
    params: ConnectorServerSave,
    handler: async (params, context) => {
      ownerOnly(context, 'Your owner sets the connector server in Orca.')
      await saveCustomConnectorServer(params)
      return await customConnectorServerState()
    }
  })
]
