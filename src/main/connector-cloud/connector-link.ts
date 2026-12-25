import { getAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { getOrcaCloudAuthConfig } from '../orca-profiles/cloud-auth/profile-cloud-auth-config'
import type { ConnectorCloudOptions } from './connector-cloud-options'
import { resolveConnectorOrigin } from './connector-origin'
import { connectorAccount, desktopConnectorCredentials } from './connector-token-mint'
import { customConnectorServer } from './custom-connector-server'

/** Where this host's connector is and who it acts as: the owner's own server when one is on, else Orca
 *  Cloud as this host's signed-in account; null without Orca Cloud auth config. */
export function connectorLink(
  userDataPath: string
): Pick<
  ConnectorCloudOptions,
  'origin' | 'account' | 'mintFor' | 'fetchImpl' | 'signIn' | 'customServer'
> | null {
  const custom = customConnectorServer()
  if (custom) {
    return custom.link
  }
  const auth = getOrcaCloudAuthConfig()
  return auth.configured
    ? {
        origin: resolveConnectorOrigin(process.env, getAppEnvironment().isPackaged()),
        account: () => connectorAccount(userDataPath),
        ...desktopConnectorCredentials(auth.config, userDataPath)
      }
    : null
}
