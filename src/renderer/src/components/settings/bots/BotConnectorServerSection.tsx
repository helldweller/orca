// The owner's own connector server for one computer's bots, instead of Orca Cloud's: a switch, its
// address and token, a check run from that computer, and what the link is doing.
import React, { useId, useState } from 'react'
import { botErrorMessage } from '@/components/bots/bot-presentation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { restartOrcaFromUi } from '@/lib/app-restart/restart-orca-from-ui'
import { cn } from '@/lib/class-names'
import type {
  ConnectorServerCheckResult,
  ConnectorServerState
} from '../../../../../shared/rpc-contract/bots-connector-server-params'
import { SettingsSubsectionHeader } from '../form-controls/SettingsFormControls'
import { SETTINGS_GROUP_BLOCK_CLASS } from '../section-layout/SettingsGroup'
import type { BotSettingsComputer } from './bot-settings-computers'
import {
  checkConnectorServer,
  useConnectorServer,
  type ConnectorServerDraft
} from './use-connector-server'

type Note = { text: string; failed: boolean }

function checkNote(t: Translate, result: ConnectorServerCheckResult): Note {
  switch (result) {
    case 'ok':
      return {
        text: t(
          'settings.bots.connectorServer.checkResult.ok',
          'The server answered and took the token.'
        ),
        failed: false
      }
    case 'bad-address':
      return {
        text: t(
          'settings.bots.connectorServer.checkResult.badAddress',
          'Use your own https:// address with no path. http:// works only for localhost, 127.0.0.1 and [::1].'
        ),
        failed: true
      }
    case 'no-token':
      return {
        text: t('settings.bots.connectorServer.checkResult.noToken', 'Enter this server’s token.'),
        failed: true
      }
    case 'unreachable':
      return {
        text: t(
          'settings.bots.connectorServer.checkResult.unreachable',
          'No answer from this address.'
        ),
        failed: true
      }
    case 'token-refused':
      return {
        text: t(
          'settings.bots.connectorServer.checkResult.tokenRefused',
          'The server doesn’t accept this token.'
        ),
        failed: true
      }
    case 'not-a-connector':
      return {
        text: t(
          'settings.bots.connectorServer.checkResult.notAConnector',
          'This address answers, but not as a connector server.'
        ),
        failed: true
      }
  }
}

/** What the server Orca runs on now is doing; null while Orca runs on Orca Cloud. */
function runningNote(t: Translate, { running }: ConnectorServerState): Note | null {
  if (!running) {
    return null
  }
  if (running.status === 'unreachable') {
    return {
      text: t('settings.bots.connectorServer.unreachable', 'Can’t reach the connector server.'),
      failed: true
    }
  }
  if (running.message) {
    return { text: running.message, failed: true }
  }
  return {
    text: running.connected
      ? t('settings.bots.connectorServer.connected', 'Connected.')
      : t('settings.bots.connectorServer.on', 'On. Orca connects once a bot has Slack.'),
    failed: false
  }
}

function NoteLine({ note }: { note: Note }): React.JSX.Element {
  return (
    <p
      role={note.failed ? 'alert' : 'status'}
      className={cn('text-xs', note.failed ? 'text-destructive' : 'text-muted-foreground')}
    >
      {note.text}
    </p>
  )
}

function ConnectorServerForm({
  computer,
  saved,
  savedCheckNote,
  onSave,
  onCancel
}: {
  computer: BotSettingsComputer
  saved: ConnectorServerState
  savedCheckNote: Note | null
  onSave: (draft: ConnectorServerDraft) => Promise<void>
  /** Closes an unsaved form; absent while it edits what is on. */
  onCancel?: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const id = useId()
  const [url, setUrl] = useState(saved.url)
  const [token, setToken] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [busy, setBusy] = useState<'check' | 'save' | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  // The saved token goes only to the address it was saved for, so another address asks for its own.
  const keepsToken = saved.hasToken && !replacing && url.trim() === saved.url
  const draft = { url: url.trim(), ...(keepsToken || !token.trim() ? {} : { token: token.trim() }) }
  const run = (kind: 'check' | 'save', work: () => Promise<Note | null>): void => {
    setBusy(kind)
    setNote(null)
    void work()
      .then(setNote, (error: unknown) => setNote({ text: botErrorMessage(error), failed: true }))
      .finally(() => setBusy(null))
  }
  const save = async (): Promise<Note | null> => {
    await onSave(draft)
    setToken('')
    setReplacing(false)
    return null
  }
  const feedback = note ?? (keepsToken && !busy ? savedCheckNote : null)
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) {
          run('save', save)
        }
      }}
    >
      <p className="text-xs text-muted-foreground">
        {computer.local
          ? t(
              'settings.bots.connectorServer.warning',
              'While this is on, Orca Cloud sign-in, phone access through your Orca account, and cloud connectors are unavailable on this computer. Orca notifications from this computer won’t reach your phone.'
            )
          : t(
              'settings.bots.connectorServer.warningOnHost',
              'While this is on, Orca Cloud sign-in, phone access through your Orca account, and cloud connectors are unavailable on {{host}}. Orca notifications from this host won’t reach your phone.',
              { host: computer.name }
            )}
      </p>
      <div className="space-y-1">
        <Label htmlFor={`${id}-url`}>{t('settings.bots.connectorServer.address', 'Address')}</Label>
        <Input
          id={`${id}-url`}
          type="url"
          autoComplete="off"
          spellCheck={false}
          placeholder={t(
            'settings.bots.connectorServer.addressPlaceholder',
            'https://connector.example.com'
          )}
          value={url}
          onChange={(event) => {
            setNote(null)
            setUrl(event.target.value)
          }}
          className="h-7"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={keepsToken ? undefined : `${id}-token`}>
          {t('settings.bots.connectorServer.token', 'Token')}
        </Label>
        {keepsToken ? (
          <div className="flex h-7 items-center gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1">
              {t('settings.bots.connectorServer.tokenSaved', 'Saved')}
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={() => setReplacing(true)}>
              {t('settings.bots.connectorServer.replaceToken', 'Replace')}
            </Button>
          </div>
        ) : (
          <Input
            id={`${id}-token`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus={replacing}
            value={token}
            onChange={(event) => {
              setNote(null)
              setToken(event.target.value)
            }}
            className="h-7"
          />
        )}
      </div>
      {feedback ? <NoteLine note={feedback} /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="submit" size="xs" disabled={busy !== null}>
          {busy === 'save'
            ? t('settings.bots.connectorServer.saving', 'Saving…')
            : t('settings.bots.connectorServer.save', 'Save')}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy !== null}
          onClick={() =>
            run('check', async () =>
              checkNote(t, await checkConnectorServer(computer.hostId, draft))
            )
          }
        >
          {busy === 'check'
            ? t('settings.bots.connectorServer.checking', 'Checking…')
            : t('settings.bots.connectorServer.check', 'Check')}
        </Button>
        {onCancel ? (
          <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
            {t('settings.bots.connectorServer.cancel', 'Cancel')}
          </Button>
        ) : null}
      </div>
    </form>
  )
}

export function BotConnectorServerSection({
  computer
}: {
  computer: BotSettingsComputer
}): React.JSX.Element | null {
  const t = useTranslate()
  const { state, save, checkedOnSave, checkingSaved } = useConnectorServer(computer.hostId)
  // Switched on, not saved yet.
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<Note | null>(null)
  if (!state) {
    return null
  }
  const title = t('settings.bots.connectorServer.title', 'Your own connector server')
  if (state === 'unsupported') {
    return (
      <section className={SETTINGS_GROUP_BLOCK_CLASS}>
        <SettingsSubsectionHeader
          title={title}
          description={t(
            'settings.bots.connectorServer.unsupported',
            'Orca on {{host}} doesn’t have this setting.',
            { host: computer.name }
          )}
        />
      </section>
    )
  }
  const on = state.enabled || opening
  const switchTo = (next: boolean): void => {
    setFailure(null)
    if (next || !state.enabled) {
      setOpening(next)
      return
    }
    void save({ enabled: false, url: state.url }).catch((error: unknown) =>
      setFailure({ text: botErrorMessage(error), failed: true })
    )
  }
  const problem = state.error ? { text: state.error, failed: true } : null
  const checked = state.checkResult ? checkNote(t, state.checkResult) : null
  const running = !state.restartNeeded && !checked?.failed ? runningNote(t, state) : null
  const note =
    failure ??
    problem ??
    (running?.failed || !checkingSaved || state.running?.connected ? running : null)
  return (
    <section className={SETTINGS_GROUP_BLOCK_CLASS}>
      <SettingsSubsectionHeader
        title={title}
        description={
          computer.local
            ? t(
                'settings.bots.connectorServer.description',
                'Bots on this computer get Slack messages through a server you run instead of Orca Cloud. No Orca account needed.'
              )
            : t(
                'settings.bots.connectorServer.descriptionOnHost',
                'Bots on {{host}} get Slack messages through a server you run instead of Orca Cloud. No Orca account needed.',
                { host: computer.name }
              )
        }
        action={<Switch aria-label={title} checked={on} onCheckedChange={switchTo} />}
      />
      {note ? <NoteLine note={note} /> : null}
      {state.restartNeeded ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
          <span className="min-w-0">
            {computer.local
              ? t('settings.bots.connectorServer.restart', 'Saved. Restart Orca to apply.')
              : t(
                  'settings.bots.connectorServer.restartOnHost',
                  'Saved. Restart Orca on {{host}} to apply.',
                  { host: computer.name }
                )}
          </span>
          {computer.local ? (
            <Button size="xs" variant="outline" onClick={() => restartOrcaFromUi(t)}>
              {t('settings.bots.connectorServer.restartNow', 'Restart Orca')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {on ? (
        <ConnectorServerForm
          // What was saved elsewhere replaces a stale address.
          key={state.url}
          computer={computer}
          saved={state}
          savedCheckNote={checked?.failed || checkedOnSave ? checked : null}
          onSave={async (draft) => {
            await save({ ...draft, enabled: true })
            setOpening(false)
          }}
          onCancel={state.enabled ? undefined : () => setOpening(false)}
        />
      ) : null}
    </section>
  )
}
