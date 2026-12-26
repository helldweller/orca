import { expect, it } from 'vitest'
import { emptyOrcadActivationRecord } from '../activation/orcad-activation-record'
import { planOrcadUpdateForIntent } from './orcad-managed-update-decision'

it('keeps a different managed build on connect and lets the user replace it with Update', () => {
  const input = {
    record: { ...emptyOrcadActivationRecord(), active: 'fork-build', activeAppVersion: '1.4.322' },
    candidateVersion: 'other-build',
    appVersion: '1.4.322',
    failedBefore: false
  }
  expect(planOrcadUpdateForIntent('connect', input)).toEqual({
    action: 'skip',
    reason: 'other-build'
  })
  expect(planOrcadUpdateForIntent('update', input)).toEqual({ action: 'update' })
})
