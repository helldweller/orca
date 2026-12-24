import type { OrcaProfileSummary } from '../../../shared/orca-profiles/orca-profiles'
import { ensureCustomConnectorServerLoaded } from '../../connector-cloud/custom-connector-server'
import { readStoredTeamPolicySession } from '../cloud-session/profile-cloud-session-store'
import { initializeManagedPolicy } from '../managed-policy/managed-policy-state'
import { initializeActiveTeamProfile } from './active-team-capabilities'

export async function initializeTeamCapabilities(
  userDataPath: string,
  profile: OrcaProfileSummary
): Promise<void> {
  await Promise.all([initializeManagedPolicy(), ensureCustomConnectorServerLoaded()])
  const finish = initializeActiveTeamProfile(userDataPath, profile)
  if (profile.cloud) {
    finish(await readStoredTeamPolicySession(profile.id, userDataPath))
  }
}
