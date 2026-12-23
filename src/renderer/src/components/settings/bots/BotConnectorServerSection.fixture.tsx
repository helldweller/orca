import { defineFixture } from '../../../component-fixtures/component-fixture'
import { stubBots } from '../../../component-fixtures/fixture-bots'
import type {
  ConnectorServerCheckResult,
  ConnectorServerState
} from '../../../../../shared/rpc-contract/bots-connector-server-params'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { BotConnectorServerSection } from './BotConnectorServerSection'

const URL = 'https://connector.example.com'
const off: ConnectorServerState = {
  enabled: false,
  url: '',
  hasToken: false,
  restartNeeded: false
}
const on: ConnectorServerState = { enabled: true, url: URL, hasToken: true, restartNeeded: false }

function section(
  state: ConnectorServerState,
  check: ConnectorServerCheckResult = 'ok',
  interact?: (frame: HTMLElement) => void
) {
  return defineFixture({
    width: 680,
    setup: () =>
      stubBots([], undefined, {
        results: {
          'bots.connectorServer.get': state,
          'bots.connectorServer.check': { result: check }
        }
      }),
    interact,
    render: () => (
      <div className="settings-view-shell p-4">
        <SettingsGroup>
          <BotConnectorServerSection
            computer={{ hostId: 'local', name: 'This computer', local: true, state: 'live' }}
          />
        </SettingsGroup>
      </div>
    )
  })
}

const press = (label: string) => (frame: HTMLElement) =>
  [...frame.querySelectorAll('button')].find((button) => button.textContent === label)?.click()

export const turnedOff = section(off)
export const turningOn = section(off, 'ok', (frame) =>
  frame.querySelector<HTMLButtonElement>('[role="switch"]')?.click()
)
export const connected = section({ ...on, running: { status: 'ok', connected: true } })
export const waitingForSlack = section({ ...on, running: { status: 'ok', connected: false } })
export const tokenRefused = section(
  {
    ...on,
    running: {
      status: 'refused',
      connected: false,
      message:
        'The custom connector server doesn’t accept this computer’s token. Save a new token and restart Orca.'
    }
  },
  'token-refused',
  press('Check')
)
export const unreachable = section({ ...on, running: { status: 'unreachable', connected: false } })
export const restartNeeded = section({ ...on, restartNeeded: true })
export const checked = section(
  { ...on, running: { status: 'ok', connected: true } },
  'ok',
  press('Check')
)
