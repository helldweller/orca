import { getAppEnvironment } from '#shared/app-lifecycle/app-environment'
import type { ManagedServerUpdateDeps } from './managed-server-update-check'
import { requireManagedOrcadTargetStore } from '../../managed-server/lifecycle/orcad-managed-runtime-context'
import {
  orcadUpdateFailedThisLaunch,
  recordOrcadUpdateFailedThisLaunch
} from '../../managed-server/lifecycle/orcad-managed-update-failure-memory'

export function managedServerUpdateDeps(userDataPath: string): ManagedServerUpdateDeps {
  const registry = requireManagedOrcadTargetStore()
  const appVersion = getAppEnvironment().getVersion()
  const finishInterruptedUpdate = async (environmentId: string): Promise<void> => {
    const { finishAnsweringManagedOrcadUpdate } =
      await import('../../managed-server/lifecycle/orcad-managed-update-finish')
    await finishAnsweringManagedOrcadUpdate(userDataPath, environmentId)
  }
  return {
    // Fork: connecting never replaces a server that runs stock Orca; Update in its settings still does.
    // It only records an earlier update whose new server already answers, or Update stays refused.
    autoUpdate: async (environmentId) => {
      await finishInterruptedUpdate(environmentId)
      return { outcome: 'skipped', reason: 'other-build' }
    },
    finishInterruptedUpdate,
    // Re-read the store: caller snapshots may predate an overlapping check's failure.
    recordedUpdateFailure: (target) => {
      const failure = (registry.getTarget(target.id) ?? target).managedServerUpdateFailure
      return failure?.appVersion === appVersion ? failure.reason : null
    },
    // Only attempted failures suppress retry; keep launch-only state out of peer-published SshTarget.
    failedThisLaunch: (target) => orcadUpdateFailedThisLaunch({ kind: 'ssh', id: target.id }),
    recordUpdateFailure: (target, reason) => {
      recordOrcadUpdateFailedThisLaunch(
        { kind: 'ssh', id: target.id },
        { code: 'orcad_update_failed', reason }
      )
      registry.updateTarget(target.id, { managedServerUpdateFailure: { reason, appVersion } })
    },
    clearUpdateFailure: (target) => {
      registry.updateTarget(target.id, { managedServerUpdateFailure: undefined })
    }
  }
}
