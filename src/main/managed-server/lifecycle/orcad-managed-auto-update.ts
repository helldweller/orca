import type { ManagedOrcadAutoUpdateSkip } from './orcad-managed-update-decision'
import { materializeOrcadArtifact } from '../../orcad/artifact-slots/orcad-artifact-materializer'
import {
  OrcadArtifactsUnavailableError,
  OrcadHostUnsupportedError
} from '../../orcad/diagnostics/orcad-host-unavailable'
import { ORCAD_ACTIVATION_FENCE_BUSY_CODE } from '../activation/orcad-activation-fence-hold'
import { withReclaimableOrcadFence } from './orcad-managed-wake'
import type { OrcadSlotOptions } from '../activation/orcad-recovery-slot'
import { noteOrcadLeavesBun } from '../activation/orcad-runtime-fallback-store'
import type { OrcadUpdateDeferCode } from '../activation/orcad-update-plan'
import { readLocalFullVersion } from '../install/remote-versioned-install'

export type ManagedOrcadAutoUpdateOutcome =
  | { outcome: 'skipped'; reason: ManagedOrcadAutoUpdateSkip }
  /** This build never became ready on this host, twice. */
  | { outcome: 'skipped'; reason: 'start-failed'; detail: string }
  | { outcome: 'updated'; activeVersion: string }
  | { outcome: 'deferred'; code: string; reason: string }
  /** Candidate rejection or update failure; consult host state before assuming the incumbent serves. */
  | {
      outcome: 'failed'
      reason: string
      /** An earlier update never finished, so this one did not start. */
      interrupted?: true
      /** The host stays locked until recovery settles this update. */
      hostLocked?: true
    }

const WAITING_CODES: ReadonlySet<string> = new Set<
  OrcadUpdateDeferCode | typeof ORCAD_ACTIVATION_FENCE_BUSY_CODE
>([
  ORCAD_ACTIVATION_FENCE_BUSY_CODE,
  'orcad_update_terminals_running',
  'orcad_update_terminal_census_unavailable',
  'orcad_update_strands_live_terminals',
  'orcad_update_daemon_protocol_unverifiable',
  'orcad_update_ends_in_process_terminals',
  'orcad_update_chats_running',
  'orcad_update_legacy_chats',
  'orcad_update_chats_uncounted'
])

/** Temporary deferrals retry on later connects; interrupted activations require recovery. */
export function isWaitingOrcadUpdateDeferral(code: string): boolean {
  return WAITING_CODES.has(code)
}

/** Best effort: a host that cannot save the mark must still get off Bun. */
export async function noteLeavesBun(slot: OrcadSlotOptions, bun: string): Promise<void> {
  await withReclaimableOrcadFence(
    slot,
    () => noteOrcadLeavesBun(slot, bun),
    async () => {}
  ).catch((error: unknown) => console.warn('[orcad] Could not save the move to Node:', error))
}

type OrcadTarget = Parameters<typeof materializeOrcadArtifact>[0]

// Packaged templates cannot change during this session; avoid repeated hashing.
const bundledVersions = new Map<OrcadTarget, Promise<string | null>>()

/** This build's orcad version for `target`; null when the build bundles none for it. */
export function bundledManagedOrcadVersion(target: OrcadTarget): Promise<string | null> {
  let version = bundledVersions.get(target)
  if (!version) {
    version = materializeOrcadArtifact(target).then(readLocalFullVersion, (error: unknown) => {
      if (
        error instanceof OrcadHostUnsupportedError ||
        error instanceof OrcadArtifactsUnavailableError
      ) {
        return null
      }
      throw error
    })
    // A transient local failure must not stick for the session.
    version.catch(() => bundledVersions.delete(target))
    bundledVersions.set(target, version)
  }
  return version
}
